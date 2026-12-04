import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { weekSaturday, etWeekday } = await import('../src/services/weekDates.js');
const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');

describe('ET day of a kickoff', () => {
  // ET is UTC-4 in EDT (until the first Sunday of November) and UTC-5 in EST.
  const cases = [
    // [label, kickoff (UTC), expected ET weekday (0=Sun..6=Sat), expected week Saturday]
    ['EDT: Sat 11:30 PM (8:30 PM PT)', '2026-10-04T03:30:00Z', 6, '2026-10-03'],
    ['EST: Sat 11 PM (8 PM PT) — was read as Sunday', '2026-11-15T04:00:00Z', 6, '2026-11-14'],
    ['EST: Fri 11 PM — was read as Saturday', '2026-11-14T04:00:00Z', 5, '2026-11-14'],
    ['EST: Sat noon', '2026-11-14T17:00:00Z', 6, '2026-11-14'],
    ['EST: Sun 1 AM', '2026-11-15T06:00:00Z', 0, '2026-11-14'],
    ['EDT: Mon afternoon maps back to Saturday', '2026-10-05T19:00:00Z', 1, '2026-10-03'],
    ['DST ends Nov 1: Sat night still Saturday', '2026-11-01T03:30:00Z', 6, '2026-10-31'],
  ];
  for (const [label, kickoff, weekday, sat] of cases) {
    test(label, () => {
      assert.equal(etWeekday(kickoff), weekday);
      assert.equal(weekSaturday(kickoff), sat);
    });
  }
});

describe('POST /api/picks Saturday check around the DST change', () => {
  let server;
  const cookie = `token=${signToken({ id: 1, username: 'ann', is_admin: 0 })}`;

  // Future dates (so the pick deadline is still open): Saturday Nov 9 2030 / Friday Nov 8 2030, ET.
  const lateSaturdayEst = '2030-11-10T04:00:00Z'; // Sat Nov 9, 11:00 PM EST
  const lateFridayEst = '2030-11-09T04:00:00Z';   // Fri Nov 8, 11:00 PM EST

  const addGame = (id, kickoff) => {
    query(
      `INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
       VALUES ($1, 'Hawaii Rainbow Warriors', 'Fresno State Bulldogs', -3, 50, $2, 11, 2030, 'scheduled')`,
      [id, kickoff]
    );
    return query('SELECT id FROM games WHERE espn_id = $1', [id]).rows[0].id;
  };
  const pick = async (gameId) => {
    const res = await fetch(`${server.baseUrl}/api/picks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ gameId, pickedTeam: 'home' }),
    });
    return { status: res.status, body: await res.json() };
  };

  before(async () => {
    await initDb();
    query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'ann', 'x')`);
    server = await startServer(app);
  });
  after(async () => { await server.close(); cleanupDb(); });

  test('a late Saturday-night kickoff in November can be picked', async () => {
    assert.equal(etWeekday(lateSaturdayEst), 6);
    assert.equal((await pick(addGame('sat', lateSaturdayEst))).status, 201);
  });

  test('a late Friday-night kickoff in November cannot', async () => {
    assert.equal(etWeekday(lateFridayEst), 5);
    const res = await pick(addGame('fri', lateFridayEst));
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Only Saturday/);
  });
});

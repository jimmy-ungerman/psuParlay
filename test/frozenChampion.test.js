import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');
const { backfillClosedChampions } = await import('../src/services/seasonRecap.js');

const SEASON = 2031; // >= 2027: wins-then-spread ranking
let server;
const admin = { id: 1, username: 'ann', is_admin: 1 };

async function call(method, path, body) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: `token=${signToken(admin)}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const status = async () => (await call('GET', `/api/seasons/${SEASON}/status`)).body;

let n = 0;
// A finished game where the home team covers; one win for `userId` in `week`.
function addWin(userId, week) {
  n++;
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
         VALUES ($1, 'H', 'A', -3, 50, '2031-10-04T16:00:00Z', $2, $3, 'complete', 30, 20)`, [`w${n}`, week, SEASON]);
  const { rows } = query('SELECT id FROM games WHERE espn_id = $1', [`w${n}`]);
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1,$2,$3,$4,'home','win')`, [userId, rows[0].id, week, SEASON]);
}

before(async () => {
  await initDb();
  for (const [id, name, isAdmin] of [[1, 'ann', 1], [2, 'bob', 0]]) {
    query('INSERT INTO users (id, username, password_hash, is_admin) VALUES ($1,$2,$3,$4)', [id, name, 'x', isAdmin]);
  }
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => { query('DELETE FROM season_closures'); query('DELETE FROM picks'); query('DELETE FROM games'); });

describe('the champion is frozen when the season closes', () => {
  test('later changes to the picks do not change a closed season\'s champion', async () => {
    for (const w of [1, 2, 3]) addWin(1, w);          // ann 3-0
    for (const w of [1, 2]) addWin(2, w);             // bob 2-0
    assert.equal((await call('POST', `/api/seasons/${SEASON}/close`)).body.champion.display_name, 'ann');

    for (const w of [3, 4, 5, 6]) addWin(2, w);       // bob now 6-0 — would lead if standings were re-read
    const s = await status();
    assert.equal(s.champion.display_name, 'ann');
    assert.equal(s.champion.wins, 3);
    const recap = (await call('GET', `/api/seasons/${SEASON}/recap`)).body;
    assert.equal(recap.champion.display_name, 'ann');
    assert.equal(recap.standings[0].display_name, 'bob', 'the live standings list still reflects the picks');
  });

  test('reopening and closing again takes a fresh snapshot', async () => {
    addWin(1, 1); addWin(1, 2); addWin(2, 1);
    await call('POST', `/api/seasons/${SEASON}/close`);
    for (const w of [2, 3, 4]) addWin(2, w);          // bob 4-0 vs ann 2-0
    await call('DELETE', `/api/seasons/${SEASON}/close`);
    assert.equal((await call('POST', `/api/seasons/${SEASON}/close`)).body.champion.display_name, 'bob');
  });
});

describe('a season closed before champions were stored', () => {
  test('is frozen as-is at startup, and stays that way', async () => {
    addWin(1, 1); addWin(1, 2); addWin(2, 1);
    // what prod has today: a closure row with no stored champion
    query(`INSERT INTO season_closures (season, closed_by) VALUES ($1, 1)`, [SEASON]);
    assert.equal(query('SELECT champion FROM season_closures').rows[0].champion, null);

    await backfillClosedChampions();
    const stored = JSON.parse(query('SELECT champion FROM season_closures').rows[0].champion);
    assert.equal(stored.display_name, 'ann');

    for (const w of [2, 3, 4]) addWin(2, w);          // bob would now lead
    assert.equal((await status()).champion.display_name, 'ann');
  });

  test('startup freezing is a no-op for seasons that already have one', async () => {
    addWin(1, 1);
    await call('POST', `/api/seasons/${SEASON}/close`);
    const before = query('SELECT champion FROM season_closures').rows[0].champion;
    for (const w of [1, 2, 3]) addWin(2, w);
    await backfillClosedChampions();
    assert.equal(query('SELECT champion FROM season_closures').rows[0].champion, before);
  });
});

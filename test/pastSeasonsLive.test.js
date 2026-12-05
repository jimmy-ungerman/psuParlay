import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');

// All of these are past seasons (before the current one), so they used to be read
// only from historical_picks.
const LIVE_ONLY = 2021;     // played in this app: rows in `picks`, nothing imported
const IMPORTED_ONLY = 2019; // before the app: rows only in `historical_picks`
const BOTH = 2020;          // played in the app AND later imported: must not count twice

let server;
const cookie = `token=${signToken({ id: 1, username: 'ann', is_admin: 1 })}`;
const get = async (path) => (await fetch(`${server.baseUrl}${path}`, { headers: { Cookie: cookie } })).json();

let n = 0;
// One finished game where the home team wins 30-20 (home margin +10) and `userId` picks `side` at -3.
function addPick(userId, season, week, side, result) {
  n++;
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
         VALUES ($1, 'Home U', 'Away U', -3, 50, '2020-10-03T16:00:00Z', $2, $3, 'complete', 30, 20)`, [`g${n}`, week, season]);
  const gid = query('SELECT id FROM games WHERE espn_id = $1', [`g${n}`]).rows[0].id;
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1,$2,$3,$4,$5,$6)`, [userId, gid, week, season, side, result]);
}
const addHistorical = (season, week, name, userId, result, sv) =>
  query(`INSERT INTO historical_picks (season, week_number, display_name, user_id, result, spread_value, picked_team, canonical_team)
         VALUES ($1,$2,$3,$4,$5,$6,'X -3','X')`, [season, week, name, userId, result, sv]);

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'ann', 'x'), (2, 'bob', 'x')`);
  // LIVE_ONLY: ann covers twice (home -3 wins by 10), bob misses once
  addPick(1, LIVE_ONLY, 1, 'home', 'win'); addPick(1, LIVE_ONLY, 2, 'home', 'win'); addPick(2, LIVE_ONLY, 1, 'away', 'loss');
  // IMPORTED_ONLY: only historical rows
  addHistorical(IMPORTED_ONLY, 1, 'ann', 1, 'win', 4); addHistorical(IMPORTED_ONLY, 1, 'bob', 2, 'loss', -4);
  // BOTH: live rows plus a later import of the same season
  addPick(1, BOTH, 1, 'home', 'win'); addPick(2, BOTH, 1, 'away', 'loss');
  addHistorical(BOTH, 1, 'ann', 1, 'win', 7); addHistorical(BOTH, 1, 'bob', 2, 'loss', -13);
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });

describe('a past season played in the app reads its live picks', () => {
  test('standings', async () => {
    const { leaderboard } = await get(`/api/leaderboard?season=${LIVE_ONLY}`);
    assert.deepEqual(leaderboard.map(e => [e.display_name, e.wins, e.losses]), [['ann', 2, 0], ['bob', 0, 1]]);
    assert.equal(leaderboard[0].spread_total, 14); // two covers by 7 each (won by 10, laid 3)
    assert.ok(leaderboard[0].id, 'tappable rows keep their user id');
  });

  test('history', async () => {
    const { history } = await get(`/api/leaderboard/history?season=${LIVE_ONLY}`);
    assert.deepEqual(history.map(w => [w.week_number, w.is_historical]), [[2, false], [1, false]]);
    assert.equal(history[1].picks.length, 2);
    assert.ok(history[1].picks.every(p => p.margin !== undefined), 'live rows carry the cover margin');
  });

  test("a player's picks", async () => {
    const res = await get(`/api/stats/picks/1?season=${LIVE_ONLY}`);
    assert.equal(res.is_historical, false);
    assert.deepEqual(res.record, { wins: 2, losses: 0, pushes: 0, pending: 0 });
  });
});

describe('a season that only exists as imported rows is unchanged', () => {
  test('standings, history and picks', async () => {
    const { leaderboard } = await get(`/api/leaderboard?season=${IMPORTED_ONLY}`);
    assert.deepEqual(leaderboard.map(e => [e.display_name, e.wins, e.losses, e.spread_total]), [['ann', 1, 0, 4], ['bob', 0, 1, -4]]);
    const { history } = await get(`/api/leaderboard/history?season=${IMPORTED_ONLY}`);
    assert.equal(history[0].is_historical, true);
    assert.equal((await get(`/api/stats/picks/1?season=${IMPORTED_ONLY}`)).is_historical, true);
  });
});

describe('a season in both tables is counted once', () => {
  test('the live picks win for that season', async () => {
    const { leaderboard } = await get(`/api/leaderboard?season=${BOTH}`);
    assert.equal(leaderboard.find(e => e.display_name === 'ann').spread_total, 7, 'live margin, not the imported 7 added on top');
    assert.equal((await get(`/api/leaderboard/history?season=${BOTH}`)).history[0].is_historical, false);
  });

  test('all-time does not double count it', async () => {
    const { leaderboard } = await get('/api/leaderboard?season=all');
    const ann = leaderboard.find(e => e.display_name === 'ann');
    // LIVE_ONLY 2 + BOTH 1 (live) + IMPORTED_ONLY 1 = 4 wins; the BOTH import must not add a 5th
    assert.equal(ann.wins, 4);
    const bob = leaderboard.find(e => e.display_name === 'bob');
    assert.equal(bob.losses, 3); // 2021, 2020 (live) and 2019
  });

  test('head-to-head does not double count it either', async () => {
    const h2h = await (await fetch(`${server.baseUrl}/api/stats/h2h/2`, { headers: { Cookie: cookie } })).json();
    // weeks where both picked: 2021 wk1, 2020 wk1, 2019 wk1 — three, not four
    assert.equal(h2h.wins + h2h.losses + h2h.ties, 3);
  });
});

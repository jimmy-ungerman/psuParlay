import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');

// A past season played in the app, so every route reads live `picks`.
const SEASON = 2021;

let server;
const cookie = `token=${signToken({ id: 1, username: 'ann', is_admin: 1 })}`;
const get = async (path) => (await fetch(`${server.baseUrl}${path}`, { headers: { Cookie: cookie } })).json();

let n = 0;
// One game (home wins 30-20, home laid 3) and `userId`'s pick on it. `canceled` games never finish.
function addPick(userId, week, side, result, { canceled = false, season = SEASON } = {}) {
  n++;
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, status_note, home_score, away_score)
         VALUES ($1, 'Home U', 'Away U', -3, 50, '2021-10-02T16:00:00Z', $2, $3, $4, $5, $6, $7)`,
    [`g${n}`, week, season, canceled ? 'scheduled' : 'complete', canceled ? 'canceled' : null, canceled ? null : 30, canceled ? null : 20]);
  const gid = query('SELECT id FROM games WHERE espn_id = $1', [`g${n}`]).rows[0].id;
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1,$2,$3,$4,$5,$6)`, [userId, gid, week, season, side, result]);
}

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'ann', 'x'), (2, 'bob', 'x')`);
  // wk1: ann covers, bob's game was canceled -> the parlay cashes on ann's leg alone
  addPick(1, 1, 'home', 'win');                       addPick(2, 1, 'home', 'void', { canceled: true });
  // wk2: both games canceled -> nothing left to resolve
  addPick(1, 2, 'home', 'void', { canceled: true });  addPick(2, 2, 'home', 'void', { canceled: true });
  // wk3: ann's game is still to be played, bob's was canceled -> still pending
  addPick(1, 3, 'home', 'pending');                   addPick(2, 3, 'home', 'void', { canceled: true });
  // wk4: ann misses, bob's game was canceled -> busted
  addPick(1, 4, 'away', 'loss');                      addPick(2, 4, 'home', 'void', { canceled: true });
  // wk5: both cover -> bob has a win to compare with ann's
  addPick(1, 5, 'home', 'win');                       addPick(2, 5, 'home', 'win');
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });

describe('a voided pick (canceled game) is out of the parlay and the record', () => {
  test("history: the parlay is decided by the remaining legs", async () => {
    const { history } = await get(`/api/leaderboard/history?season=${SEASON}`);
    const byWeek = Object.fromEntries(history.map(w => [w.week_number, w.parlay_result]));
    assert.deepEqual(byWeek, { 1: 'win', 2: 'void', 3: 'pending', 4: 'loss', 5: 'win' });
    assert.equal(history.find(w => w.week_number === 1).picks.length, 2, 'the voided pick is still listed');
  });

  test('parlay record: a week with no live legs is not counted', async () => {
    const { weeks, allTime } = await get('/api/stats/parlay-record');
    const mine = Object.fromEntries(weeks.filter(w => w.season === SEASON).map(w => [w.week_number, w.result]));
    assert.deepEqual(mine, { 1: 'win', 3: 'pending', 4: 'loss', 5: 'win' });
    assert.equal(allTime.wins, 2);
    assert.equal(allTime.losses, 1);
  });

  test('standings: voids are neither a win, a loss nor a push', async () => {
    const { leaderboard } = await get(`/api/leaderboard?season=${SEASON}`);
    const row = (name) => leaderboard.find(e => e.display_name === name);
    assert.deepEqual([row('ann').wins, row('ann').losses, row('ann').pushes], [2, 1, 0]);
    assert.deepEqual([row('bob').wins, row('bob').losses, row('bob').pushes], [1, 0, 0]);
    assert.equal(row('bob').spread_total, 7, "only bob's settled cover counts toward the margin");
  });

  test("a player's picks: the record skips voids", async () => {
    const res = await get(`/api/stats/picks/2?season=${SEASON}`);
    assert.deepEqual(res.record, { wins: 1, losses: 0, pushes: 0, pending: 0 });
    assert.equal(res.picks.length, 5, 'the voided picks are still listed');
  });

  test('head to head: a week where either side was voided is not compared', async () => {
    const res = await get('/api/stats/h2h/2');
    assert.deepEqual(res.weeks.map(w => w.week_number), [5]);
    assert.deepEqual([res.wins, res.losses, res.ties], [0, 0, 1]);
  });
});

describe('voids and the rest of the season', () => {
  const streakOf = async (name) => (await get(`/api/leaderboard?season=${SEASON}`)).leaderboard.find(e => e.display_name === name).streak;
  const post = async (path) => {
    const res = await fetch(`${server.baseUrl}${path}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
    return { status: res.status, body: await res.json() };
  };

  test('a void between two wins does not break the streak', async () => {
    query(`INSERT INTO users (id, username, password_hash) VALUES (3, 'cy', 'x')`);
    addPick(3, 1, 'home', 'win', { season: 2020 });
    addPick(3, 2, 'home', 'void', { season: 2020, canceled: true });
    addPick(3, 3, 'home', 'win', { season: 2020 });
    assert.deepEqual(await streakOf('cy'), { type: 'win', count: 2 });
  });

  test('a player whose only picks are voids has no streak', async () => {
    query(`INSERT INTO users (id, username, password_hash) VALUES (4, 'di', 'x')`);
    addPick(4, 1, 'home', 'void', { season: 2020, canceled: true });
    addPick(4, 2, 'home', 'void', { season: 2020, canceled: true });
    assert.equal(await streakOf('di'), null);
  });

  test('a season of only voided picks cannot be closed', async () => {
    addPick(1, 1, 'home', 'void', { season: 2018, canceled: true });
    const res = await post('/api/seasons/2018/close');
    assert.equal(res.status, 400);
    assert.match(res.body.error, /No settled picks/);
    assert.equal(query('SELECT COUNT(*) AS n FROM season_closures WHERE season = 2018').rows[0].n, 0);
  });
});

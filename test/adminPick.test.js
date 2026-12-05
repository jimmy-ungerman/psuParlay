import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');

let server;
const as = (u) => `token=${signToken(u)}`;
const admin = { id: 1, username: 'jimmy', is_admin: 1 };
const member = { id: 2, username: 'ann', is_admin: 0 };
const linkAdmin = { id: 3, username: 'bob', is_admin: 0, is_link_admin: 1 };

async function call(method, path, user, body) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: as(user) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

// Saturday kickoffs (ET). Past ones are long over; the future one is still open.
const PAST_SAT = '2026-10-03T19:00:00Z';
const FUTURE_SAT = '2099-10-10T16:00:00Z';
const SUNDAY = '2026-10-04T19:00:00Z';
let n = 0;
function addGame({ season = 2026, week = 5, kickoff = PAST_SAT, status = 'complete', home = 30, away = 20, spread = -3, total = 50 } = {}) {
  n++;
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
         VALUES ($1, 'Ohio State Buckeyes', 'Michigan Wolverines', $2, $3, $4, $5, $6, $7, $8, $9)`,
    [`g${n}`, spread, total, kickoff, week, season, status, status === 'complete' ? home : null, status === 'complete' ? away : null]);
  return query('SELECT id FROM games WHERE espn_id = $1', [`g${n}`]).rows[0].id;
}
const picksOf = (userId) => query('SELECT * FROM picks WHERE user_id = $1', [userId]).rows.map(r => ({ ...r }));

before(async () => {
  await initDb();
  for (const [id, name, a] of [[1, 'jimmy', 1], [2, 'ann', 0], [3, 'bob', 0]]) {
    query('INSERT INTO users (id, username, password_hash, is_admin) VALUES ($1,$2,$3,$4)', [id, name, 'x', a]);
  }
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => { for (const t of ['picks', 'games', 'season_closures']) query(`DELETE FROM ${t}`); });

describe('who can use it', () => {
  test('admins only: members and link admins are refused', async () => {
    const gid = addGame();
    for (const u of [member, linkAdmin]) {
      assert.equal((await call('POST', '/api/admin/picks', u, { userId: 2, gameId: gid, pickedTeam: 'home' })).status, 403);
      assert.equal((await call('GET', '/api/admin/games?season=2026', u)).status, 403);
    }
    assert.equal(picksOf(2).length, 0);
  });
});

describe('adding a pick to a past week', () => {
  test('on a finished game it is graded immediately (not left pending)', async () => {
    const gid = addGame({ home: 30, away: 20, spread: -3 });          // home wins by 10, covers -3
    const win = await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid, pickedTeam: 'home' });
    assert.equal(win.status, 201);
    assert.equal(win.body.pick.result, 'win');

    const gid2 = addGame({ week: 6, home: 30, away: 20, spread: -3 });
    const loss = await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid2, pickedTeam: 'away' });
    assert.equal(loss.body.pick.result, 'loss');

    const gid3 = addGame({ week: 7, home: 30, away: 20, spread: -10 }); // a push
    assert.equal((await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid3, pickedTeam: 'home' })).body.pick.result, 'push');

    const gid4 = addGame({ week: 8, home: 30, away: 20, total: 45 });   // 50 combined: over 45 wins
    assert.equal((await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid4, pickedTeam: 'over' })).body.pick.result, 'win');
  });

  test('records who added it, and bypasses the deadline and a closed season', async () => {
    const gid = addGame(); query('INSERT INTO season_closures (season) VALUES (2026)');
    const res = await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid, pickedTeam: 'home', note: 'forgot' });
    assert.equal(res.status, 201);
    const [pick] = picksOf(2);
    assert.equal(pick.added_by, 1);
    assert.equal(pick.note, 'forgot');
    assert.equal(pick.season, 2026); assert.equal(pick.week_number, 5);
  });

  test('on a game that has not been played it stays pending, to be graded when it finishes', async () => {
    const gid = addGame({ kickoff: FUTURE_SAT, status: 'scheduled' });
    assert.equal((await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid, pickedTeam: 'home' })).body.pick.result, 'pending');
  });

  test('a normal player re-picking afterwards clears the admin flag', async () => {
    const gid = addGame({ kickoff: FUTURE_SAT, status: 'scheduled' });
    await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid, pickedTeam: 'home' });
    assert.equal(picksOf(2)[0].added_by, 1);
    assert.equal((await call('POST', '/api/picks', member, { gameId: gid, pickedTeam: 'away' })).status, 201);
    assert.equal(picksOf(2)[0].added_by, null);
  });
});

describe('guard rails', () => {
  test('one pick per player per week: replacing needs an explicit yes', async () => {
    const first = addGame(), second = addGame({ home: 17, away: 24 });
    await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: first, pickedTeam: 'home' });
    const refused = await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: second, pickedTeam: 'away' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.existing.game_id, first);
    assert.equal(picksOf(2)[0].game_id, first, 'untouched');

    const replaced = await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: second, pickedTeam: 'away', replace: true });
    assert.equal(replaced.status, 201);
    assert.deepEqual(picksOf(2).map(p => [p.game_id, p.result]), [[second, 'win']]);
  });

  test('a game can only belong to one player', async () => {
    const gid = addGame();
    await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid, pickedTeam: 'home' });
    const res = await call('POST', '/api/admin/picks', admin, { userId: 3, gameId: gid, pickedTeam: 'away' });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /ann already has this game/);
  });

  test('rejects bad input', async () => {
    const gid = addGame({ total: null });
    const post = (b) => call('POST', '/api/admin/picks', admin, { userId: 2, gameId: gid, pickedTeam: 'home', ...b });
    assert.equal((await post({ pickedTeam: 'draw' })).status, 400);
    assert.equal((await post({ pickedTeam: 'over' })).status, 400, 'no total on that game');
    assert.equal((await post({ userId: 999 })).status, 404);
    assert.equal((await post({ gameId: 999 })).status, 404);
    assert.equal((await post({ gameId: addGame({ kickoff: SUNDAY }) })).status, 400, 'only Saturday games');
    assert.equal(picksOf(2).length, 0);
  });
});

describe('choosing the game', () => {
  test('lists a season\'s weeks, then a week\'s Saturday games with who has each', async () => {
    const g1 = addGame({ week: 5 }); addGame({ week: 5, kickoff: SUNDAY }); addGame({ week: 6 });
    await call('POST', '/api/admin/picks', admin, { userId: 2, gameId: g1, pickedTeam: 'home' });

    const weeks = await call('GET', '/api/admin/games?season=2026', admin);
    assert.deepEqual(weeks.body.weeks, [6, 5]);

    const games = (await call('GET', '/api/admin/games?season=2026&week=5', admin)).body.games;
    assert.equal(games.length, 1, 'the Sunday game is not offered');
    assert.equal(games[0].claimed_by, 'ann');
  });
});

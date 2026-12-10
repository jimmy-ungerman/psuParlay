import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');

let server;
const as = (u) => `token=${signToken(u)}`;
const ann = { id: 2, username: 'ann', is_admin: 0 };
const bob = { id: 3, username: 'bob', is_admin: 0 };

async function call(method, path, user, body) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: as(user) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

// Saturday kickoffs (ET). The far-future one still has an open deadline;
// the past one locked long ago.
const FUTURE_SAT = '2099-10-10T16:00:00Z';
const PAST_SAT = '2020-10-03T19:00:00Z';

let n = 0;
function addGame({ season = 2031, week = 2, kickoff = FUTURE_SAT, total = 50 } = {}) {
  n++;
  query(
    `INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
     VALUES ($1, 'Ohio State Buckeyes', 'Michigan Wolverines', -3, $2, $3, $4, $5, 'scheduled')`,
    [`pr${n}`, total, kickoff, week, season]
  );
  return query('SELECT id FROM games WHERE espn_id = $1', [`pr${n}`]).rows[0].id;
}
const picksOf = (userId) => query('SELECT * FROM picks WHERE user_id = $1', [userId]).rows.map(r => ({ ...r }));

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash) VALUES (2, 'ann', 'x'), (3, 'bob', 'x')`);
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => { for (const t of ['picks', 'games', 'season_closures']) query(`DELETE FROM ${t}`); });

describe('the first to claim a game locks it for everyone else', () => {
  test('a second player is refused, with the first claimer named', async () => {
    const gid = addGame();
    assert.equal((await call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'home' })).status, 201);

    const refused = await call('POST', '/api/picks', bob, { gameId: gid, pickedTeam: 'away' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /ann already has this game/);
    assert.equal(picksOf(3).length, 0, 'bob got nothing');
  });

  test('the claimer switching games frees the old one for someone else', async () => {
    const first = addGame(), second = addGame();
    assert.equal((await call('POST', '/api/picks', ann, { gameId: first, pickedTeam: 'home' })).status, 201);
    // Re-picking replaces the pick in place (one pick per player per week)…
    assert.equal((await call('POST', '/api/picks', ann, { gameId: second, pickedTeam: 'away' })).status, 201);
    assert.deepEqual(picksOf(2).map(p => [p.game_id, p.picked_team]), [[second, 'away']]);
    // …so the old game is claimable again.
    assert.equal((await call('POST', '/api/picks', bob, { gameId: first, pickedTeam: 'home' })).status, 201);
  });

  test('two players claiming the same game at the same time: one wins, one is refused', async () => {
    // Behavioural guarantee: however the two requests interleave, exactly one
    // pick lands on the game. This does not prove the claim is atomic: it is a
    // SELECT then an INSERT with no unique constraint on game_id, and it only
    // holds because node:sqlite is synchronous and each handler finishes on
    // microtasks before the next request is parsed.
    const gid = addGame();
    const [a, b] = await Promise.all([
      call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'home' }),
      call('POST', '/api/picks', bob, { gameId: gid, pickedTeam: 'away' }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const loser = a.status === 409 ? a : b;
    assert.match(loser.body.error, /already has this game/);
    assert.equal(query('SELECT user_id FROM picks WHERE game_id = $1', [gid]).rows.length, 1);
  });
});

describe('when a pick is refused outright', () => {
  test('a closed season takes no more picks', async () => {
    const gid = addGame({ season: 2032 });
    query('INSERT INTO season_closures (season) VALUES (2032)');
    const res = await call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'home' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /2032 season is closed/);
    assert.equal(picksOf(2).length, 0);
  });

  test('after the 11:30 AM ET deadline', async () => {
    const gid = addGame({ kickoff: PAST_SAT });
    const res = await call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'home' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /deadline/i);
    assert.equal(picksOf(2).length, 0);
  });

  test('only Saturday games take picks', async () => {
    // Sunday noon ET, with the deadline still far in the future
    const sunday = addGame({ kickoff: '2099-10-11T16:00:00Z' });
    const res = await call('POST', '/api/picks', ann, { gameId: sunday, pickedTeam: 'home' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Saturday/);
    assert.equal(picksOf(2).length, 0);
  });

  test('bad input: unknown team, missing total, over-long note, unknown game', async () => {
    const gid = addGame({ total: null });
    assert.equal((await call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'draw' })).status, 400);
    assert.equal((await call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'over' })).status, 400, 'no total on that game');
    assert.equal((await call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'home', note: 'x'.repeat(101) })).status, 400);
    assert.equal((await call('POST', '/api/picks', ann, { gameId: 999999, pickedTeam: 'home' })).status, 404);
    assert.equal(picksOf(2).length, 0);
  });
});

describe('the note and the clear', () => {
  test('the note updates before the deadline, and not after', async () => {
    const open = addGame();
    await call('POST', '/api/picks', ann, { gameId: open, pickedTeam: 'home' });
    assert.equal((await call('PATCH', '/api/picks/note', ann, { note: '  trash talk  ' })).status, 200);
    assert.equal(picksOf(2)[0].note, 'trash talk', 'trimmed');

    // A pick whose game has already locked (the POST route would refuse it
    // now, so plant it directly): the note route must refuse to edit it.
    const locked = addGame({ kickoff: PAST_SAT, week: 3 });
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (3, $1, 3, 2031, 'home', 'pending')`, [locked]);
    const res = await call('PATCH', '/api/picks/note', bob, { note: 'too late' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /deadline/i);
  });

  test('the note route needs a pick to exist', async () => {
    assert.equal((await call('PATCH', '/api/picks/note', ann, { note: 'nobody picked' })).status, 404);
  });

  test('clearing removes the pick before the deadline, and not after', async () => {
    const open = addGame();
    await call('POST', '/api/picks', ann, { gameId: open, pickedTeam: 'home' });
    assert.equal((await call('DELETE', '/api/picks', ann)).status, 200);
    assert.equal(picksOf(2).length, 0);

    const locked = addGame({ kickoff: PAST_SAT, week: 3 });
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (2, $1, 3, 2031, 'home', 'pending')`, [locked]);
    const res = await call('DELETE', '/api/picks', ann);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /deadline/i);
    assert.equal(picksOf(2).length, 1, 'the locked pick is still there');
  });

  test('clearing needs a pick to exist', async () => {
    assert.equal((await call('DELETE', '/api/picks', bob)).status, 404);
  });
});
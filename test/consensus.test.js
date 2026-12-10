import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');

let server;
const as = (u) => `token=${signToken(u)}`;
// Three users: consensus is a majority, so two yes votes tip it.
const ann = { id: 2, username: 'ann', is_admin: 0 };
const bob = { id: 3, username: 'bob', is_admin: 0 };
const carol = { id: 4, username: 'carol', is_admin: 0 };

async function call(method, path, user, body) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: user ? as(user) : undefined },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const vote = (user, v, extra = {}) => call('POST', '/api/consensus/vote', user, { week: 5, season: 2031, vote: v, ...extra });

let n = 0;
function addPsuGame({ home = 'Penn State Nittany Lions', kickoff = '2099-10-10T16:00:00Z', spread = -7, status = 'scheduled' } = {}) {
  n++;
  const away = home === 'Penn State Nittany Lions' ? 'Ohio State Buckeyes' : 'Penn State Nittany Lions';
  query(
    `INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
     VALUES ($1, $2, $3, $4, 50, $5, 5, 2031, $6)`,
    [`cs${n}`, home, away, spread, kickoff, status]
  );
  return query('SELECT id FROM games WHERE espn_id = $1', [`cs${n}`]).rows[0].id;
}
const picksOn = (gameId) => query('SELECT user_id FROM picks WHERE game_id = $1', [gameId]).rows.map(r => r.user_id);

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash) VALUES (2, 'ann', 'x'), (3, 'bob', 'x'), (4, 'carol', 'x')`);
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => {
  for (const t of ['picks', 'games', 'season_closures', 'consensus_votes']) query(`DELETE FROM ${t}`);
});

describe('reading the consensus', () => {
  test('needs a week and a season', async () => {
    assert.equal((await call('GET', '/api/consensus', ann)).status, 400);
  });

  test('returns the PSU game, its spread from PSU\'s side, and the tally', async () => {
    addPsuGame({ home: 'Penn State Nittany Lions', spread: -7 }); // PSU home, favored by 7
    const res = await call('GET', '/api/consensus?week=5&season=2031', ann);
    assert.equal(res.status, 200);
    assert.equal(res.body.game.home_team, 'Penn State Nittany Lions');
    assert.equal(res.body.psuSpread, -7);
    assert.equal(res.body.totalUsers, 3);
    assert.equal(res.body.consensusReached, false);
    assert.equal(res.body.myVote, null);

    // PSU away: the home line flips to PSU's perspective
    query('DELETE FROM games');
    addPsuGame({ home: 'Ohio State Buckeyes', spread: -3.5 }); // OSU home by 3.5 → PSU +3.5
    const away = await call('GET', '/api/consensus?week=5&season=2031', ann);
    assert.equal(away.body.psuSpread, 3.5);
  });

  test('a week with no PSU game still reports the tally', async () => {
    addPsuGame({ home: 'Ohio State Buckeyes' });
    query('DELETE FROM games');
    query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
           VALUES ('nop', 'Oregon Ducks', 'Washington Huskies', -3, 50, '2099-10-10T16:00:00Z', 5, 2031, 'scheduled')`);
    const res = await call('GET', '/api/consensus?week=5&season=2031', ann);
    assert.equal(res.body.game, null);
    assert.equal(res.body.psuSpread, null);
  });
});

describe('voting', () => {
  test('add, switch, and toggle off', async () => {
    addPsuGame();
    assert.equal((await vote(ann, 'yes')).body.action, 'added');
    assert.equal((await vote(ann, 'no')).body.action, 'switched');
    assert.equal((await vote(ann, 'no')).body.action, 'removed');

    const res = await call('GET', '/api/consensus?week=5&season=2031', ann);
    assert.equal(res.body.votes.length, 0);
    assert.equal(res.body.myVote, null);
  });

  test('rejects anything but yes or no', async () => {
    addPsuGame();
    assert.equal((await vote(ann, 'maybe')).status, 400);
    assert.equal((await call('POST', '/api/consensus/vote', ann, { week: 5, season: 2031 })).status, 400);
  });

  test('locks once the game has started', async () => {
    addPsuGame({ status: 'in_progress' });
    const res = await vote(ann, 'yes');
    assert.equal(res.status, 400);
    assert.match(res.body.error, /locked/i);
  });
});

describe('when consensus tips', () => {
  test('the second yes vote clears pending picks on the PSU game', async () => {
    const gid = addPsuGame();
    assert.equal((await call('POST', '/api/picks', ann, { gameId: gid, pickedTeam: 'home' })).status, 201);
    assert.deepEqual(picksOn(gid), [2]);

    assert.equal((await vote(bob, 'yes')).body.clearedPickUserIds.length, 0, 'one yes is not a majority of three');
    const tip = await vote(carol, 'yes');
    assert.deepEqual(tip.body.clearedPickUserIds, [2]);
    assert.deepEqual(picksOn(gid), [], 'ann\'s pick is gone');
  });

  test('a pick is not cleared after the deadline, even if consensus tips', async () => {
    // Past kickoff: the vote route still accepts votes (status is scheduled),
    // but the deadline guard must keep the pick.
    const gid = addPsuGame({ kickoff: '2026-10-03T19:00:00Z' });
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (2, $1, 5, 2031, 'home', 'pending')`, [gid]);

    await vote(bob, 'yes');
    const tip = await vote(carol, 'yes');
    assert.deepEqual(tip.body.clearedPickUserIds, []);
    assert.deepEqual(picksOn(gid), [2]);
  });

  test('graded picks are never cleared by consensus', async () => {
    const gid = addPsuGame();
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (2, $1, 5, 2031, 'home', 'win')`, [gid]);
    await vote(bob, 'yes');
    const tip = await vote(carol, 'yes');
    assert.deepEqual(tip.body.clearedPickUserIds, []);
    assert.deepEqual(picksOn(gid), [2]);
  });

  test('reports consensusDropped when a yes vote is withdrawn', async () => {
    addPsuGame();
    await vote(bob, 'yes');
    await vote(carol, 'yes'); // tipped
    const drop = await vote(bob, 'yes'); // bob toggles his yes off
    assert.equal(drop.body.action, 'removed');
    assert.equal(drop.body.consensusDropped, true);
  });

  test('voting needs a PSU game that week — there is nothing to agree on without one', async () => {
    query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
           VALUES ('nop', 'Oregon Ducks', 'Washington Huskies', -3, 50, '2099-10-10T16:00:00Z', 5, 2031, 'scheduled')`);
    assert.equal((await vote(bob, 'yes')).status, 400);
    assert.equal(query('SELECT COUNT(*) n FROM consensus_votes').rows[0].n, 0);
  });
});
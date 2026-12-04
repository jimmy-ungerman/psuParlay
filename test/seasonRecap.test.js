import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');
const { getSeasonRecap } = await import('../src/services/seasonRecap.js');

const SEASON = 2031;
let server;
let admin;
let member;
const cookie = (u) => `token=${signToken(u)}`;

async function call(method, path, user, body) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie(user) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

let gameSeq = 0;
// Home team wins 30-20 (home margin +10). picked_team 'home' at line L covers if 10 + L > 0.
function addPick(userId, week, pickedTeam, { homeSpread = -3, total = 50, result, homeTeam = 'Ohio State Buckeyes', status = 'complete', homeScore = 30, awayScore = 20 } = {}) {
  gameSeq++;
  query(
    `INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [`g${gameSeq}`, homeTeam, 'Away U', homeSpread, total, '2031-10-04T16:00:00Z', week, SEASON, status, homeScore, awayScore]
  );
  const { rows } = query('SELECT id FROM games WHERE espn_id = $1', [`g${gameSeq}`]);
  query(
    `INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1,$2,$3,$4,$5,$6)`,
    [userId, rows[0].id, week, SEASON, pickedTeam, result]
  );
}

before(async () => {
  await initDb();
  for (const [id, name, isAdmin] of [[1, 'ann', 1], [2, 'bob', 0], [3, 'cy', 0]]) {
    query('INSERT INTO users (id, username, password_hash, is_admin) VALUES ($1,$2,$3,$4)', [id, name, 'x', isAdmin]);
  }
  admin = { id: 1, username: 'ann', is_admin: 1 };
  member = { id: 2, username: 'bob', is_admin: 0 };
  server = await startServer(app);

  // wk1: everyone covers (cashed). wk2: bob alone loses. wk3: bob alone loses. wk4: ann wins, bob/cy loss.
  // wk5: ann cashes a big dog; cy sits out.
  addPick(1, 1, 'home', { result: 'win' });
  addPick(2, 1, 'home', { result: 'win' });
  addPick(3, 1, 'home', { result: 'win' });
  for (const wk of [2, 3]) {
    addPick(1, wk, 'home', { result: 'win' });
    addPick(2, wk, 'away', { result: 'loss', homeSpread: -3 });
    addPick(3, wk, 'home', { result: 'win' });
  }
  addPick(1, 4, 'home', { result: 'win' });
  addPick(2, 4, 'away', { result: 'loss' });
  addPick(3, 4, 'away', { result: 'loss' });
  // ann takes a 10.5-pt dog that wins outright (home 20, away 30)
  addPick(1, 5, 'away', { result: 'win', homeSpread: -10.5, homeScore: 20, awayScore: 30 });
  addPick(2, 5, 'home', { result: 'win' });
});

after(async () => {
  await server.close();
  cleanupDb();
});

describe('season recap', () => {
  test('standings and group stats', async () => {
    const r = await getSeasonRecap(SEASON);
    assert.equal(r.champion.display_name, 'ann');
    assert.deepEqual(r.standings.map(s => s.display_name), ['ann', 'cy', 'bob']);
    assert.equal(r.standings[0].wins, 5);
    assert.deepEqual(
      { weeks: r.group.weeks, cashed: r.group.cashed, busted: r.group.busted },
      { weeks: 5, cashed: 2, busted: 3 }
    );
  });

  test('superlatives', async () => {
    const { superlatives } = await getSeasonRecap(SEASON);
    const by = Object.fromEntries(superlatives.map(s => [s.key, s]));
    assert.deepEqual(by['parlay-killer'].players, ['bob']);
    assert.equal(by['parlay-killer'].stat, '2 solo busts');
    assert.deepEqual(by['hot-hand'].players, ['ann']);
    assert.equal(by['upset-special'].stat, '+10.5');
    assert.ok(by['face-plant'], 'worst miss is awarded');
    assert.deepEqual(by['iron-man'].players, ['ann', 'bob'], 'cy skipped week 5');
  });

  test('unsettled picks are left out', async () => {
    addPick(3, 6, 'home', { result: 'pending', status: 'scheduled', homeScore: null, awayScore: null });
    const r = await getSeasonRecap(SEASON);
    assert.equal(r.standings.find(s => s.display_name === 'cy').wins + r.standings.find(s => s.display_name === 'cy').losses, 4);
    query(`DELETE FROM picks WHERE week_number = 6 AND season = $1`, [SEASON]);
  });
});

describe('closing a season', () => {
  test('status is open and members cannot see the recap before close', async () => {
    assert.equal((await call('GET', `/api/seasons/${SEASON}/status`, member)).body.closed, false);
    assert.equal((await call('GET', `/api/seasons/${SEASON}/recap`, member)).status, 404);
    assert.equal((await call('GET', `/api/seasons/${SEASON}/recap`, admin)).status, 200, 'admin preview');
  });

  test('only admins can close', async () => {
    assert.equal((await call('POST', `/api/seasons/${SEASON}/close`, member)).status, 403);
  });

  test('refuses while picks are pending unless forced', async () => {
    addPick(3, 7, 'home', { result: 'pending', status: 'scheduled', homeScore: null, awayScore: null });
    const refused = await call('POST', `/api/seasons/${SEASON}/close`, admin);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.pending, 1);
    query(`DELETE FROM picks WHERE week_number = 7 AND season = $1`, [SEASON]);
  });

  test('closing crowns the leader and opens the recap to everyone', async () => {
    const closed = await call('POST', `/api/seasons/${SEASON}/close`, admin);
    assert.equal(closed.status, 201);
    assert.equal(closed.body.champion.display_name, 'ann');
    assert.equal((await call('POST', `/api/seasons/${SEASON}/close`, admin)).status, 409);

    const status = await call('GET', `/api/seasons/${SEASON}/status`, member);
    assert.equal(status.body.closed, true);
    assert.equal(status.body.champion.display_name, 'ann');
    assert.equal((await call('GET', `/api/seasons/${SEASON}/recap`, member)).status, 200);
  });

  test('no new picks once closed', async () => {
    query(
      `INSERT INTO games (espn_id, home_team, away_team, home_spread, commence_time, week_number, season, status)
       VALUES ('open1','A','B',-3,'2099-10-10T16:00:00Z', 9, $1, 'scheduled')`,
      [SEASON]
    );
    const { rows } = query(`SELECT id FROM games WHERE espn_id = 'open1'`);
    const res = await call('POST', '/api/picks', member, { gameId: rows[0].id, pickedTeam: 'home' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /closed/);
  });

  test('reopening restores picking and hides the recap again', async () => {
    assert.equal((await call('DELETE', `/api/seasons/${SEASON}/close`, admin)).status, 200);
    assert.equal((await call('GET', `/api/seasons/${SEASON}/status`, member)).body.closed, false);
    assert.equal((await call('GET', `/api/seasons/${SEASON}/recap`, member)).status, 404);
  });
});

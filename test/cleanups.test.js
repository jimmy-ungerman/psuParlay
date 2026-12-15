import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');
const { default: bcrypt } = await import('bcryptjs');

let server;
const cookie = `token=${signToken({ id: 1, username: 'ann', is_admin: 0 })}`;

const get = async (path) => {
  const res = await fetch(`${server.baseUrl}${path}`, { headers: { Cookie: cookie } });
  return { status: res.status, type: res.headers.get('content-type'), body: await res.json() };
};

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash, is_admin) VALUES (1, 'ann', 'x', 0), (2, 'bob', 'x', 0)`);
  server = await startServer(app);
});

after(async () => {
  await server.close();
  cleanupDb();
});

describe('unknown API paths', () => {
  test('return a JSON 404, not the SPA shell', async () => {
    const res = await get('/api/definitely-not-a-route');
    assert.equal(res.status, 404);
    assert.match(res.type, /application\/json/);
    assert.equal(res.body.error, 'Not found');
  });
});

describe('register', () => {
  test('usernames are unique ignoring case', async () => {
    query(`INSERT INTO invites (token, label, created_by) VALUES ('t1', 'x', 1)`);
    const res = await fetch(`${server.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ANN', password: 'secret1', inviteToken: 't1' }),
    });
    assert.equal(res.status, 409);
    // the invite wasn't burned by the rejected attempt
    assert.equal(query(`SELECT used_by FROM invites WHERE token = 't1'`).rows[0].used_by, null);
  });
});

describe('case-insensitive usernames', () => {
  const post = (path, body) => fetch(`${server.baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  test('login ignores case and returns the stored username', async () => {
    query(`INSERT INTO users (id, username, password_hash) VALUES (3, 'Casey', $1)`, [await bcrypt.hash('secret1', 4)]);
    const res = await post('/api/auth/login', { username: 'cASEY', password: 'secret1' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.username, 'Casey');
  });

  test('the database refuses a case-colliding name, so a registration race is a clean 409', async () => {
    assert.throws(() => query(`INSERT INTO users (username, password_hash) VALUES ('CASEY', 'x')`), /UNIQUE/);

    query(`INSERT INTO invites (token, label, created_by) VALUES ('r1', 'x', 1), ('r2', 'x', 1)`);
    const statuses = (await Promise.all([
      post('/api/auth/register', { username: 'Dana', password: 'secret1', inviteToken: 'r1' }),
      post('/api/auth/register', { username: 'dana', password: 'secret1', inviteToken: 'r2' }),
    ])).map(r => r.status).sort();
    assert.deepEqual(statuses, [201, 409]);
  });
});

describe('leaderboard history', () => {
  test('groups one query into weeks, newest first, with parlay results', async () => {
    const SEASON = 2031;
    let n = 0;
    const pick = (userId, week, result, scores) => {
      n++;
      query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
             VALUES ($1, 'H', 'A', -3, 50, '2031-10-04T16:00:00Z', $2, $3, 'complete', $4, $5)`,
        [`h${n}`, week, SEASON, scores[0], scores[1]]);
      const { rows } = query('SELECT id FROM games WHERE espn_id = $1', [`h${n}`]);
      query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1,$2,$3,$4,'home',$5)`,
        [userId, rows[0].id, week, SEASON, result]);
    };
    pick(1, 1, 'win', [30, 20]);  pick(2, 1, 'win', [30, 20]);   // wk1 cashed
    pick(1, 2, 'win', [30, 20]);  pick(2, 2, 'loss', [10, 20]);  // wk2 busted

    const { body } = await get(`/api/leaderboard/history?season=${SEASON}`);
    assert.deepEqual(body.history.map(w => [w.week_number, w.parlay_result]), [[2, 'loss'], [1, 'win']]);
    assert.deepEqual(body.history[0].picks.map(p => p.display_name), ['ann', 'bob']);
    assert.equal(body.history[0].picks[0].current_line, -3);

    // margin + badges: wk2 ann covered by 7, bob missed by 13 -> MVP / biggest miss
    assert.deepEqual(body.history[0].picks.map(p => [p.margin, p.badge]), [[7, 'mvp'], [-13, 'miss']]);
    assert.ok(body.history[0].picks.every(p => p.week_number === 2)); // live picks carry their week (p.*)
    // wk1: both covered by 7 — tied for MVP
    assert.deepEqual(body.history[1].picks.map(p => p.badge), ['mvp', 'mvp']);
  });

  test('a week with wins and legs still to play is pending, not a push', async () => {
    const SEASON = 2032;
    const leg = (n, userId, status, result, scores) => {
      query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
             VALUES ($1, 'H', 'A', -3, 50, '2032-10-02T16:00:00Z', 1, $2, $3, $4, $5)`,
        [`p${n}`, SEASON, status, scores[0], scores[1]]);
      const { rows } = query('SELECT id FROM games WHERE espn_id = $1', [`p${n}`]);
      query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1,$2,1,$3,'home',$4)`,
        [userId, rows[0].id, SEASON, result]);
    };
    leg(1, 1, 'complete', 'win', [30, 20]);
    leg(2, 2, 'scheduled', 'pending', [null, null]);

    const { body } = await get(`/api/leaderboard/history?season=${SEASON}`);
    assert.equal(body.history[0].parlay_result, 'pending');
  });

  test('past seasons: same shape, margin from spread_value, no stray week_number on picks', async () => {
    query(`INSERT INTO historical_picks (season, week_number, display_name, user_id, result, spread_value, picked_team, canonical_team)
           VALUES (2020, 1, 'ann', 1, 'win', 9.5, 'OSU -3', 'Ohio State'),
                  (2020, 1, 'bob', 2, 'loss', -4, 'PSU +1', 'Penn State'),
                  (2020, 2, 'ann', 1, 'win', 2, 'OSU -3', 'Ohio State')`);
    const { body } = await get('/api/leaderboard/history?season=2020');
    assert.deepEqual(body.history.map(w => [w.week_number, w.parlay_result, w.is_historical]), [[2, 'win', true], [1, 'loss', true]]);
    assert.deepEqual(body.history[1].picks.map(p => [p.display_name, p.margin, p.badge]), [['ann', 9.5, 'mvp'], ['bob', -4, 'miss']]);
    assert.ok(body.history[1].picks.every(p => !('week_number' in p)));
    assert.equal(body.history[0].picks[0].badge, null); // a one-pick week has no badges
  });

  test('picks expose the cover margin, including over/under', async () => {
    const SEASON = 2031;
    query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
           VALUES ('ou', 'H', 'A', -3, 40, '2031-10-11T16:00:00Z', 3, $1, 'complete', 30, 20)`, [SEASON]);
    const { rows } = query(`SELECT id FROM games WHERE espn_id = 'ou'`);
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (1,$1,3,$2,'over','win')`, [rows[0].id, SEASON]);

    const { body } = await get(`/api/picks?week=3&season=${SEASON}`);
    assert.equal(body.picks[0].margin, 10); // 50 combined vs a 40 line
    assert.equal(body.picks[0].badge, null); // a week of one pick has no badges
  });
});

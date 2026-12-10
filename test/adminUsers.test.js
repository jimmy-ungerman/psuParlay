import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');
const { default: bcrypt } = await import('bcryptjs');

let server;
const as = (u) => `token=${signToken(u)}`;
const admin = { id: 1, username: 'jimmy', is_admin: 1 };
const ann = { id: 2, username: 'ann', is_admin: 0 };
const bob = { id: 3, username: 'bob', is_admin: 0 };

async function call(method, path, user, body) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: as(user) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'jimmy', 'x'), (2, 'ann', 'x'), (3, 'bob', 'x')`);
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => { query('DELETE FROM invites'); });

describe('invites', () => {
  test('only admins can list or create them', async () => {
    assert.equal((await call('GET', '/api/invites', ann)).status, 403);
    assert.equal((await call('POST', '/api/invites', ann, { label: 'x' })).status, 403);

    const created = await call('POST', '/api/invites', admin, { label: '  for the boys  ' });
    assert.equal(created.status, 201);
    assert.match(created.body.invite.token, /^[0-9a-f]{32}$/);
    assert.equal(created.body.invite.label, 'for the boys', 'trimmed');
    assert.equal(created.body.invite.created_by, 1);

    const list = await call('GET', '/api/invites', admin);
    assert.equal(list.body.invites.length, 1);
    assert.equal(list.body.invites[0].created_by_name, 'jimmy');
  });

  test('validate is public and only answers for unused tokens', async () => {
    const { body: created } = await call('POST', '/api/invites', admin, { label: 'open house' });
    const ok = await fetch(`${server.baseUrl}/api/invites/validate/${created.invite.token}`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { valid: true, label: 'open house' });

    // used up
    query('UPDATE invites SET used_by = 2 WHERE token = $1', [created.invite.token]);
    const used = await fetch(`${server.baseUrl}/api/invites/validate/${created.invite.token}`);
    assert.equal(used.status, 404);
    assert.equal((await used.json()).valid, false);

    const bogus = await fetch(`${server.baseUrl}/api/invites/validate/never-issued`);
    assert.equal(bogus.status, 404);
  });

  test('an admin can revoke an unused invite, but not a used one', async () => {
    const { body: created } = await call('POST', '/api/invites', admin, {});
    const token = created.invite.token;

    assert.equal((await call('DELETE', `/api/invites/${created.invite.id}`, ann)).status, 403);
    assert.equal((await call('DELETE', `/api/invites/${created.invite.id}`, admin)).status, 200);
    assert.equal(query('SELECT 1 FROM invites WHERE token = $1', [token]).rows.length, 0);

    // a used invite is not revocable (and its history stays)
    const second = (await call('POST', '/api/invites', admin, {})).body.invite;
    query('UPDATE invites SET used_by = 2 WHERE id = $1', [second.id]);
    assert.equal((await call('DELETE', `/api/invites/${second.id}`, admin)).status, 404);
    assert.equal(query('SELECT 1 FROM invites WHERE id = $1', [second.id]).rows.length, 1);
  });
});

describe('user administration', () => {
  test('the member list carries no password hashes', async () => {
    const res = await call('GET', '/api/users', ann);
    assert.equal(res.status, 200);
    assert.equal(res.body.users.length, 3);
    assert.ok(res.body.users.every(u => !('password_hash' in u)));
  });

  test('an admin can reset a password, which forces a change on next login', async () => {
    assert.equal((await call('POST', '/api/users/2/reset-password', ann, { tempPassword: 'temp123' })).status, 403);
    assert.equal((await call('POST', '/api/users/2/reset-password', admin, { tempPassword: '123' })).status, 400);
    assert.equal((await call('POST', '/api/users/999/reset-password', admin, { tempPassword: 'temp123' })).status, 404);

    const res = await call('POST', '/api/users/2/reset-password', admin, { tempPassword: 'temp123' });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.must_change_password, 1);

    // ann can log in with the temp password, and /me says she must change it
    const login = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ann', password: 'temp123' }),
    });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).user.mustChangePassword, true);
  });

  test('link-admin is a toggle only admins can flip', async () => {
    assert.equal((await call('PATCH', '/api/users/3/link-admin', ann, { enabled: true })).status, 403);
    assert.equal((await call('PATCH', '/api/users/3/link-admin', admin, { enabled: 'yes' })).status, 400);
    assert.equal((await call('PATCH', '/api/users/999/link-admin', admin, { enabled: true })).status, 404);

    const on = await call('PATCH', '/api/users/3/link-admin', admin, { enabled: true });
    assert.equal(on.body.user.is_link_admin, 1);
    const off = await call('PATCH', '/api/users/3/link-admin', admin, { enabled: false });
    assert.equal(off.body.user.is_link_admin, 0);
  });

  test('a link admin can set the parlay links, a plain member cannot', async () => {
    await call('PATCH', '/api/users/3/link-admin', admin, { enabled: true });
    const linkAdmin = { id: 3, username: 'bob', is_admin: 0, is_link_admin: 1 };

    const put = (user) => call('PUT', '/api/parlay-link', user, { week: 5, season: 2031, draftkings_url: 'https://dk.example/x', fanduel_url: null });
    assert.equal((await put(ann)).status, 403);
    assert.equal((await put(linkAdmin)).status, 200);

    const got = await call('GET', '/api/parlay-link?week=5&season=2031', ann);
    assert.equal(got.body.draftkings_url, 'https://dk.example/x');
    assert.equal(got.body.fanduel_url, null);
  });
});

describe('GET /api/games', () => {
  test('needs a session', async () => {
    const res = await fetch(`${server.baseUrl}/api/games`);
    assert.equal(res.status, 401);
  });

  test('serves the latest known week without calling ESPN', async () => {
    // Put the app in the offseason short-circuit: the newest season is closed
    // and the next ESPN check is scheduled in the future, so
    // ensureGamesSeededCached answers from the database instead of ESPN.
    query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
           VALUES ('g1', 'Ohio State Buckeyes', 'Michigan Wolverines', -3, 50, '2099-10-10T16:00:00Z', 99, 2099, 'scheduled')`);
    query('INSERT INTO season_closures (season) VALUES (2099)');
    query(`INSERT INTO app_state (key, value, updated_at) VALUES ('espn_offseason_next_check', '2099-01-01T00:00:00.000Z', CURRENT_TIMESTAMP)`);

    const res = await call('GET', '/api/games', ann);
    assert.equal(res.status, 200);
    assert.equal(res.body.season, 2099);
    assert.equal(res.body.week, 99);
    assert.equal(res.body.games.length, 1);
    assert.equal(res.body.games[0].home_team, 'Ohio State Buckeyes');
  });
});
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');
const { default: bcrypt } = await import('bcryptjs');

let server;
const post = (path, body, cookie) => fetch(`${server.baseUrl}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
  body: JSON.stringify(body),
});
const get = (path, cookie) => fetch(`${server.baseUrl}${path}`, { headers: cookie ? { Cookie: cookie } : {} });

// The first test must run before any user exists, so the whole file shares one
// fresh database and runs in declaration order.
before(async () => {
  await initDb();
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });

describe('the first user founds the app', () => {
  test('registers without an invite and becomes admin', async () => {
    const res = await post('/api/auth/register', { username: 'jimmy', password: 'secret1' });
    assert.equal(res.status, 201);
    const { user } = await res.json();
    assert.equal(user.username, 'jimmy');
    assert.equal(user.isAdmin, true, 'the first user is the admin');
    assert.equal(query('SELECT is_admin FROM users WHERE id = $1', [user.id]).rows[0].is_admin, 1);
  });

  test('rejects a missing username or a short password', async () => {
    assert.equal((await post('/api/auth/register', { password: 'secret1' })).status, 400);
    assert.equal((await post('/api/auth/register', { username: 'x', password: '123' })).status, 400);
  });
});

describe('everyone after the first needs an invite', () => {
  test('registers with no token are refused', async () => {
    const res = await post('/api/auth/register', { username: 'ann', password: 'secret1' });
    assert.equal(res.status, 400);
    assert.match((await res.clone().json()).error, /invite/i);
    assert.ok(!query(`SELECT 1 FROM users WHERE username = 'ann'`).rows.length, 'no account was created');
  });

  test('an unknown or used token is refused', async () => {
    query(`INSERT INTO invites (token, label, created_by) VALUES ('good', 'x', 1)`);
    assert.equal((await post('/api/auth/register', { username: 'ann', password: 'secret1', inviteToken: 'nope' })).status, 400);

    // burn the good invite, then try to reuse it
    assert.equal((await post('/api/auth/register', { username: 'ann', password: 'secret1', inviteToken: 'good' })).status, 201);
    assert.equal((await post('/api/auth/register', { username: 'bob', password: 'secret1', inviteToken: 'good' })).status, 400);
    assert.ok(!query(`SELECT 1 FROM users WHERE username = 'bob'`).rows.length);
  });

  test('an invited user is not an admin', async () => {
    const ann = query(`SELECT * FROM users WHERE username = 'ann'`).rows[0];
    assert.equal(ann.is_admin, 0);
  });
});

describe('the temporary-password change', () => {
  test('a flagged account must change its password, and the new one works', async () => {
    query(`INSERT INTO users (id, username, password_hash, must_change_password) VALUES (10, 'temp', $1, 1)`,
      [await bcrypt.hash('temp123', 4)]);
    const cookie = `token=${signToken({ id: 10, username: 'temp', must_change_password: true })}`;

    // short and same-as-temp passwords are refused
    assert.equal((await post('/api/auth/change-password', { newPassword: '123' }, cookie)).status, 400);
    const same = await post('/api/auth/change-password', { newPassword: 'temp123' }, cookie);
    assert.equal(same.status, 400);
    assert.match((await same.clone().json()).error, /different/i);

    assert.equal((await post('/api/auth/change-password', { newPassword: 'fresh123' }, cookie)).status, 200);
    assert.equal(query('SELECT must_change_password FROM users WHERE id = 10').rows[0].must_change_password, 0);

    // the old password no longer works, the new one does
    assert.equal((await post('/api/auth/login', { username: 'temp', password: 'temp123' })).status, 401);
    assert.equal((await post('/api/auth/login', { username: 'temp', password: 'fresh123' })).status, 200);
  });

  test('an account not flagged for a change is refused', async () => {
    const cookie = `token=${signToken({ id: 10, username: 'temp' })}`;
    const res = await post('/api/auth/change-password', { newPassword: 'another1' }, cookie);
    assert.equal(res.status, 403);
    assert.match((await res.clone().json()).error, /not required/i);
  });
});

describe('GET /api/auth/me', () => {
  test('needs a session', async () => {
    assert.equal((await get('/api/auth/me')).status, 401);
    assert.equal((await get('/api/auth/me', 'token=garbage')).status, 401);
  });

  test('returns the user in the same shape as login, with the flag read live', async () => {
    const res = await get('/api/auth/me', `token=${signToken({ id: 10, username: 'temp' })}`);
    assert.equal(res.status, 200);
    const { user } = await res.json();
    assert.deepEqual(Object.keys(user).sort(), ['id', 'isAdmin', 'isLinkAdmin', 'mustChangePassword', 'username']);
    assert.equal(user.id, 10);
    assert.equal(user.mustChangePassword, false);

    // an admin reset takes effect on the next page load, even with a stale token
    query('UPDATE users SET must_change_password = 1 WHERE id = 10');
    const again = await (await get('/api/auth/me', `token=${signToken({ id: 10, username: 'temp' })}`)).json();
    assert.equal(again.user.mustChangePassword, true);
    query('UPDATE users SET must_change_password = 0 WHERE id = 10');
  });

  test('a token for a deleted user is refused', async () => {
    query('DELETE FROM users WHERE id = 10');
    assert.equal((await get('/api/auth/me', `token=${signToken({ id: 10, username: 'temp' })}`)).status, 401);
  });
});

describe('logout', () => {
  test('clears the session cookie', async () => {
    const res = await post('/api/auth/logout', {}, `token=${signToken({ id: 2, username: 'ann' })}`);
    assert.equal(res.status, 200);
    const setCookie = res.headers.getSetCookie().join('; ');
    assert.match(setCookie, /token=;/, 'the cookie is expired');
    assert.match(setCookie, /Expires=Thu, 01 Jan 1970|Max-Age=0/);
  });
});
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');

let server;

const register = async (username, inviteToken) => {
  const res = await fetch(`${server.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'secret1', inviteToken }),
  });
  return { status: res.status, body: await res.json() };
};
const usernames = () => query('SELECT username FROM users ORDER BY id').rows.map(r => r.username);
const addInvite = (token) => query(`INSERT INTO invites (token, label, created_by) VALUES ($1, 'x', 1)`, [token]);

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash, is_admin) VALUES (1, 'admin', 'x', 1)`);
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });

describe('invites are single-use', () => {
  test('two simultaneous registrations on one invite: exactly one account', async () => {
    addInvite('race');
    const results = await Promise.all([register('alice', 'race'), register('bob', 'race')]);

    assert.deepEqual(results.map(r => r.status).sort(), [201, 400]);
    const winner = results.find(r => r.status === 201).body.user;
    const loser = results.find(r => r.status === 400);
    assert.match(loser.body.error, /already used|Invalid/);

    // one new account, and it's the one that owns the invite
    assert.deepEqual(usernames(), ['admin', winner.username]);
    assert.equal(query(`SELECT used_by FROM invites WHERE token = 'race'`).rows[0].used_by, winner.id);
  });

  test("the loser's username isn't left behind — it can still register with another invite", async () => {
    const taken = usernames();
    const free = ['alice', 'bob'].find(n => !taken.includes(n));
    addInvite('second');
    assert.equal((await register(free, 'second')).status, 201);
  });

  test('a used invite is refused on later attempts', async () => {
    assert.equal((await register('carol', 'race')).status, 400);
    assert.ok(!usernames().includes('carol'));
  });
});

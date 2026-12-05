import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { loginLimiter } = await import('../src/services/loginLimiter.js');

let server;
const login = async (username, password, headers = {}) => {
  const res = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ username, password }),
  });
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() };
};

before(async () => {
  await initDb();
  const hash = bcrypt.hashSync('right-password', 4);
  query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'ann', $1), (2, 'bob', $1)`, [hash]);
  // Cost 12, like prod: slow enough that overlapping logins really do overlap.
  query(`INSERT INTO users (id, username, password_hash) VALUES (3, 'slow', $1)`, [bcrypt.hashSync('right-password', 12)]);
  for (let i = 0; i < 20; i++) query(`INSERT INTO users (username, password_hash) VALUES ($1, $2)`, [`guess${i}`, hash]);
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => loginLimiter.reset());

describe('POST /api/auth/login throttle', () => {
  test('five wrong passwords lock the account: 429 with Retry-After, even for the right password', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await login('ann', 'nope')).status, 401);

    const blocked = await login('ann', 'right-password');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.retryAfter) > 0 && Number(blocked.retryAfter) <= 300);
    assert.match(blocked.body.error, /Too many failed attempts/);
  });

  test('locking one account leaves others alone', async () => {
    for (let i = 0; i < 5; i++) await login('ann', 'nope');
    assert.equal((await login('bob', 'right-password')).status, 200);
  });

  test('the username match ignores case, like login itself', async () => {
    for (let i = 0; i < 5; i++) await login(i % 2 ? 'ANN' : 'ann', 'nope');
    assert.equal((await login('Ann', 'right-password')).status, 429);
  });

  test('a good login in between resets the count', async () => {
    for (let i = 0; i < 4; i++) await login('ann', 'nope');
    assert.equal((await login('ann', 'right-password')).status, 200);
    for (let i = 0; i < 4; i++) assert.equal((await login('ann', 'nope')).status, 401);
    assert.equal((await login('ann', 'right-password')).status, 200);
  });

  test('unknown usernames are throttled the same way and still answer 401', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await login('nobody', 'nope')).status, 401);
    assert.equal((await login('nobody', 'nope')).status, 429);
  });

  test('requests missing a field are rejected without counting against anyone', async () => {
    for (let i = 0; i < 8; i++) assert.equal((await login('ann', '')).status, 400);
    assert.equal((await login('ann', 'right-password')).status, 200);
  });
});

describe('overlapping logins', () => {
  test('six simultaneous wrong guesses on one account: five are tried, the sixth is refused up front', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => login('slow', 'nope')));
    const statuses = results.map(r => r.status).sort();
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  });
});

describe('the throttle keys on the real client behind the gateway', () => {
  // A public client, then the private proxy hop the gateway appends.
  const via = (client, spoof = '') => ({ 'X-Forwarded-For': `${spoof}${client}, 10.42.1.7` });

  test('twenty failures from one forwarded address lock that address, not everyone', async () => {
    for (let i = 0; i < 20; i++) assert.equal((await login(`guess${i}`, 'nope', via('203.0.113.9'))).status, 401);

    const blocked = await login('ann', 'right-password', via('203.0.113.9'));
    assert.equal(blocked.status, 429);
    assert.equal((await login('ann', 'nope', via('198.51.100.8'))).status, 401, 'a different client is not affected');
  });

  test('a client-supplied leading X-Forwarded-For entry does not dodge the limit', async () => {
    for (let i = 0; i < 20; i++) await login(`guess${i}`, 'nope', via('203.0.113.9', `${i}.${i}.${i}.${i}, `));
    assert.equal((await login('ann', 'right-password', via('203.0.113.9', '6.6.6.6, '))).status, 429);
  });
});

describe('client IP behind the gateway', () => {
  const trusts = app.get('trust proxy fn');

  test('the cluster and private-range proxies are trusted; public addresses are not', () => {
    for (const ip of ['127.0.0.1', '10.42.3.4', '10.7.0.126', '172.16.5.5', '192.168.1.9']) assert.equal(trusts(ip, 0), true, ip);
    for (const ip of ['203.0.113.9', '8.8.8.8']) assert.equal(trusts(ip, 0), false, ip);
  });

  test('req.ip is the first public address in X-Forwarded-For, whatever a client prepends', async () => {
    const express = (await import('express')).default;
    const probe = express();
    probe.set('trust proxy', app.get('trust proxy'));
    probe.get('/ip', (req, res) => res.json({ ip: req.ip }));
    const srv = await startServer(probe);
    try {
      const ipFor = async (xff) => (await (await fetch(`${srv.baseUrl}/ip`, { headers: { 'X-Forwarded-For': xff } })).json()).ip;
      // client, then the tunnel pod (private) appended by the gateway
      assert.equal(await ipFor('203.0.113.9, 10.42.1.7'), '203.0.113.9');
      // a client-supplied leading entry is ignored
      assert.equal(await ipFor('6.6.6.6, 203.0.113.9, 10.42.1.7'), '203.0.113.9');
    } finally { await srv.close(); }
  });
});

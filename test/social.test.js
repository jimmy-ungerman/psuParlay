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

let pickId = null;
before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash) VALUES (2, 'ann', 'x'), (3, 'bob', 'x')`);
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
         VALUES ('s1', 'Ohio State Buckeyes', 'Michigan Wolverines', -3, 50, '2099-10-10T16:00:00Z', 5, 2031, 'scheduled')`);
  const gameId = query(`SELECT id FROM games WHERE espn_id = 's1'`).rows[0].id;
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (2, $1, 5, 2031, 'home', 'pending')`, [gameId]);
  pickId = query('SELECT id FROM picks WHERE user_id = 2').rows[0].id;
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => { query('DELETE FROM reactions'); query('DELETE FROM comments'); query('DELETE FROM parlay_links'); });

describe('reactions', () => {
  test('add, switch, and toggle off', async () => {
    assert.equal((await call('POST', '/api/reactions', ann, { pickId, emoji: '🔥' })).body.action, 'added');
    assert.equal((await call('POST', '/api/reactions', bob, { pickId, emoji: '🔥' })).body.action, 'added');
    assert.equal((await call('POST', '/api/reactions', ann, { pickId, emoji: '💀' })).body.action, 'switched');
    assert.equal((await call('POST', '/api/reactions', ann, { pickId, emoji: '💀' })).body.action, 'removed');

    const res = await call('GET', '/api/reactions?week=5&season=2031', ann);
    // ann removed hers; bob's 🔥 remains
    assert.deepEqual(res.body.reactions.map(r => [r.username, r.emoji]), [['bob', '🔥']]);
  });

  test('rejects an unknown emoji or missing fields', async () => {
    assert.equal((await call('POST', '/api/reactions', ann, { pickId, emoji: '🐍' })).status, 400);
    assert.equal((await call('POST', '/api/reactions', ann, { emoji: '🔥' })).status, 400);
    assert.equal((await call('GET', '/api/reactions', ann)).status, 400);
  });
});

describe('comments', () => {
  test('post, list in order, and only the author deletes', async () => {
    const a = await call('POST', '/api/comments', ann, { content: '  first!  ', weekNumber: 5, season: 2031 });
    assert.equal(a.status, 201);
    assert.equal(a.body.comment.content, 'first!', 'trimmed');
    assert.equal(a.body.comment.username, 'ann');

    await call('POST', '/api/comments', bob, { content: 'second', weekNumber: 5, season: 2031 });
    const list = await call('GET', '/api/comments?week=5&season=2031', ann);
    assert.deepEqual(list.body.comments.map(c => c.content), ['first!', 'second']);

    // bob cannot delete ann's comment; ann can delete her own
    assert.equal((await call('DELETE', `/api/comments/${a.body.comment.id}`, bob)).status, 404);
    assert.equal((await call('DELETE', `/api/comments/${a.body.comment.id}`, ann)).status, 200);
    assert.equal((await call('DELETE', '/api/comments/999999', ann)).status, 404);
  });

  test('rejects empty, over-long, or missing-field comments', async () => {
    assert.equal((await call('POST', '/api/comments', ann, { content: '   ', weekNumber: 5, season: 2031 })).status, 400);
    assert.equal((await call('POST', '/api/comments', ann, { content: 'x'.repeat(281), weekNumber: 5, season: 2031 })).status, 400);
    assert.equal((await call('POST', '/api/comments', ann, { content: 'hi' })).status, 400);
    assert.equal((await call('GET', '/api/comments', ann)).status, 400);
  });
});

describe('parlay links', () => {
  test('returns the stored urls for a week', async () => {
    query(`INSERT INTO parlay_links (week_number, season, draftkings_url, fanduel_url) VALUES (5, 2031, 'https://dk/5', 'https://fd/5')`);
    const res = await call('GET', '/api/parlay-link?week=5&season=2031', ann);
    assert.deepEqual(res.body, { draftkings_url: 'https://dk/5', fanduel_url: 'https://fd/5' });
  });

  test('with no week given, falls back to the latest games week', async () => {
    const res = await call('GET', '/api/parlay-link', ann);
    assert.deepEqual(res.body, { draftkings_url: null, fanduel_url: null }); // nothing stored for week 5 yet
  });

  test('with no games at all, returns null urls', async () => {
    query('DELETE FROM picks'); // picks reference the game (FK)
    query('DELETE FROM games');
    const res = await call('GET', '/api/parlay-link', ann);
    assert.deepEqual(res.body, { draftkings_url: null, fanduel_url: null });
  });
});
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { initDb, query } = await import('../src/db/index.js');
const { signToken } = await import('../src/middleware/auth.js');

let server;
const admin = { id: 1, username: 'jimmy', is_admin: 1 };
const member = { id: 2, username: 'ann', is_admin: 0 };
const check = async (season, user = admin) => {
  const res = await fetch(`${server.baseUrl}/api/seasons/${season}/close-check`, { headers: { Cookie: `token=${signToken(user)}` } });
  return { status: res.status, body: await res.json() };
};
const finding = (body, code) => body.findings.find(f => f.code === code);

// Saturday 12:00 ET kickoff; picks lock 11:30 ET = 15:30Z.
const KICKOFF = '2026-10-03T16:00:00Z';
let n = 0;
// One game; home wins 30-20, home line -3 (so a home pick covers by 7, an away pick misses).
function addPick({ userId = 2, week = 1, side = 'home', result, status = 'complete', spread = -3, createdAt = '2026-10-02 12:00:00', addedBy = null }) {
  n++;
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status, home_score, away_score)
         VALUES ($1, 'Ohio State Buckeyes', 'Michigan Wolverines', $2, 50, $3, $4, 2026, $5, $6, $7)`,
    [`g${n}`, spread, KICKOFF, week, status, status === 'complete' ? 30 : null, status === 'complete' ? 20 : null]);
  const gid = query('SELECT id FROM games WHERE espn_id = $1', [`g${n}`]).rows[0].id;
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result, created_at, added_by)
         VALUES ($1,$2,$3,2026,$4,$5,$6,$7)`, [userId, gid, week, side, result, createdAt, addedBy]);
  return query('SELECT last_insert_rowid() AS id').rows[0].id;
}

before(async () => {
  await initDb();
  query(`INSERT INTO users (id, username, password_hash, is_admin) VALUES (1, 'jimmy', 'x', 1), (2, 'ann', 'x', 0), (3, 'bob', 'x', 0)`);
  server = await startServer(app);
});
after(async () => { await server.close(); cleanupDb(); });
beforeEach(() => { for (const t of ['picks', 'games', 'historical_picks']) query(`DELETE FROM ${t}`); });

describe('who can run it', () => {
  test('admin only; the season must be valid', async () => {
    assert.equal((await check(2026, member)).status, 403);
    assert.equal((await check('abc')).status, 400);
  });
});

describe('a live season', () => {
  test('a clean season has nothing to flag', async () => {
    addPick({ week: 1, result: 'win' });                  // home covers
    addPick({ userId: 3, week: 1, side: 'away', result: 'loss' });
    const { body } = await check(2026);
    assert.deepEqual(body.findings, []);
    assert.deepEqual(body.summary, { errors: 0, warnings: 0, notes: 0 });
    assert.equal(body.picks, 2);
    assert.equal(body.source, 'live');
  });

  test('a stored grade that disagrees with the game\'s line is an error (the #33 case)', async () => {
    const id = addPick({ result: 'loss' });               // home -3 won by 10: should be a win
    const f = finding((await check(2026)).body, 'grade_mismatch');
    assert.equal(f.level, 'error');
    assert.equal(f.items.length, 1);
    assert.deepEqual([f.items[0].id, f.items[0].who, f.items[0].stored, f.items[0].expected], [id, 'ann', 'loss', 'win']);
  });

  test('a pick still pending on a finished game is an error (a backfill that never graded)', async () => {
    addPick({ result: 'pending' });
    const { body } = await check(2026);
    assert.equal(finding(body, 'pending_on_final').level, 'error');
    assert.equal(body.summary.errors, 1);
    assert.equal(finding(body, 'pending'), undefined, 'not double-reported as merely unsettled');
  });

  test('a pick on a game that has not been played is a warning', async () => {
    addPick({ result: 'pending', status: 'scheduled' });
    const { body } = await check(2026);
    assert.equal(finding(body, 'pending').level, 'warn');
    assert.deepEqual(body.summary, { errors: 0, warnings: 1, notes: 0 });
  });

  test('a finished game with no line to grade against is an error', async () => {
    addPick({ result: 'win', spread: null });
    assert.equal(finding((await check(2026)).body, 'no_line').level, 'error');
  });

  test('a settled pick on a game that is not final is an error', async () => {
    addPick({ result: 'win', status: 'scheduled' });
    assert.equal(finding((await check(2026)).body, 'not_final').level, 'error');
  });

  test('picks created after their game locked are a note (not an error)', async () => {
    addPick({ result: 'win', createdAt: '2026-10-03 18:00:00' });                       // 2 PM ET: after the lock
    addPick({ userId: 3, side: 'away', result: 'loss', week: 2, createdAt: '2026-10-10 18:00:00', addedBy: 1 });
    const { body } = await check(2026);
    const f = finding(body, 'after_lock');
    assert.equal(f.level, 'note');
    assert.deepEqual(f.items.map(i => [i.who, i.week]), [['ann', 1], ['bob', 2]]);
    // bob's was added with the admin tool (picks.added_by); ann's was entered some other way
    assert.deepEqual(f.items.map(i => i.by_admin_tool), [false, true]);
    assert.deepEqual(body.summary, { errors: 0, warnings: 0, notes: 2 });
  });

  test('a pick made before the lock is not flagged', async () => {
    addPick({ result: 'win', createdAt: '2026-10-03 15:29:00' });                       // 11:29 ET
    assert.equal(finding((await check(2026)).body, 'after_lock'), undefined);
  });
});

describe('an imported season', () => {
  const imp = (name, result, sv) => query(
    `INSERT INTO historical_picks (season, week_number, display_name, result, spread_value, picked_team, canonical_team)
     VALUES (2024, 1, $1, $2, $3, 'X -3', 'X')`, [name, result, sv]);

  test('flags a result that contradicts its margin', async () => {
    imp('ann', 'win', 4); imp('bob', 'win', -3);          // bob's "win" is a miss by 3
    const { body } = await check(2024);
    assert.equal(body.source, 'imported');
    assert.equal(body.picks, 2);
    const f = finding(body, 'grade_mismatch');
    assert.deepEqual(f.items.map(i => [i.who, i.stored, i.expected]), [['bob', 'win', 'loss']]);
  });

  test('a clean imported season has nothing to flag', async () => {
    imp('ann', 'win', 4); imp('bob', 'push', 0);
    assert.deepEqual((await check(2024)).body.findings, []);
  });
});

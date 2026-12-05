import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

// A Saturday 12:00 ET kickoff; picks lock at 11:30 AM ET = 15:30Z that day.
const KICKOFF = '2099-10-10T16:00:00Z';
const BEFORE_LOCK = Date.parse('2099-10-08T12:00:00Z');
const AFTER_LOCK = Date.parse('2099-10-10T17:00:00Z');

const { initDb, query } = await import('../src/db/index.js');
const { voidPicksForCanceledGame } = await import('../src/services/postponement.js');
await initDb();
after(() => cleanupDb());

const game = () => ({ id: 1, home_team: 'Home', away_team: 'Away', commence_time: KICKOFF });
const results = () => query('SELECT result FROM picks ORDER BY user_id').rows.map(r => r.result);

beforeEach(() => {
  for (const t of ['picks', 'games', 'users']) query(`DELETE FROM ${t}`);
  query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'jimmy', 'x'), (2, 'ann', 'x')`);
  query(`INSERT INTO games (id, espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
         VALUES (1, 'g1', 'Home', 'Away', -3, 50, $1, 6, 2099, 'scheduled')`, [KICKOFF]);
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (1, 1, 6, 2099, 'home', 'pending')`);
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (2, 1, 6, 2099, 'away', 'win')`);
});

describe('a pick on a game canceled after the lock is voided', () => {
  test('canceled after the lock: the pending pick becomes void', async () => {
    assert.equal(await voidPicksForCanceledGame(game(), 'canceled', AFTER_LOCK), 1);
    assert.deepEqual(results(), ['void', 'win']);
  });

  test('already-graded picks are left alone, and a second run changes nothing', async () => {
    await voidPicksForCanceledGame(game(), 'canceled', AFTER_LOCK);
    assert.equal(await voidPicksForCanceledGame(game(), 'canceled', AFTER_LOCK), 0);
    assert.deepEqual(results(), ['void', 'win']);
  });

  test('canceled before the lock: not voided here (the pick is removed instead)', async () => {
    assert.equal(await voidPicksForCanceledGame(game(), 'canceled', BEFORE_LOCK), 0);
    assert.deepEqual(results(), ['pending', 'win']);
  });

  test('postponed or delayed after the lock: the pick stays pending', async () => {
    for (const n of ['postponed', 'delayed', 'suspended', null]) {
      assert.equal(await voidPicksForCanceledGame(game(), n, AFTER_LOCK), 0);
    }
    assert.deepEqual(results(), ['pending', 'win']);
  });
});

import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

let espn = [];
const fetchLiveScores = mock.fn(async () => espn);
const fetchLiveEvents = mock.fn(async (ids) => espn.filter(e => ids.includes(e.espnId)));
mock.module('../src/services/espn.js', {
  namedExports: { getActiveWeekGames: async () => ({ season: 2099, week: 1, events: [] }), fetchLiveScores, fetchLiveEvents },
});

// Drive the real score job through the cron seam: capture the callback that
// startScoreUpdater registers for the Saturday score run, then call it.
const jobs = {};
mock.module('node-cron', { namedExports: { schedule: (expr, fn) => { jobs[expr] = fn; } } });

const { initDb, query } = await import('../src/db/index.js');
const { startScoreUpdater } = await import('../src/jobs/scoreUpdater.js');
startScoreUpdater();
const updateScores = () => jobs['*/5 10-23 * * 6']();

await initDb();
after(() => cleanupDb());

const kickoff = new Date(Date.now() - 3600 * 1000).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z');
const read = () => ({ ...query('SELECT status, status_note, home_score, away_score FROM games WHERE espn_id = $1', ['g1']).rows[0] });
const live = (over) => ({ espnId: 'g1', status: 'in_progress', statusNote: null, homeScore: null, awayScore: null, ...over });
const tick = async (event) => { espn = [event]; await updateScores(); return read(); };

beforeEach(() => {
  query('DELETE FROM picks'); query('DELETE FROM games'); query('DELETE FROM users');
  query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'ann', 'x')`);
  query(`INSERT INTO games (id, espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
         VALUES (1, 'g1', 'Ohio State Buckeyes', 'Michigan Wolverines', -3, 50, $1, 5, 2099, 'scheduled')`, [kickoff]);
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team) VALUES (1, 1, 5, 2099, 'home')`);
});

test('a rain delay mid-game keeps the game live with its score, and play resumes cleanly', async () => {
  assert.deepEqual(await tick(live({ homeScore: 7, awayScore: 3 })),
    { status: 'in_progress', status_note: null, home_score: 7, away_score: 3 });

  // ESPN flips to POSTPONED (with the score, then without it, then blanked to 0-0)
  const held = { status: 'in_progress', status_note: 'postponed', home_score: 7, away_score: 3 };
  assert.deepEqual(await tick(live({ status: 'scheduled', statusNote: 'postponed', homeScore: 7, awayScore: 3 })), held);
  assert.deepEqual(await tick(live({ status: 'scheduled', statusNote: 'postponed' })), held);
  assert.deepEqual(await tick(live({ status: 'scheduled', statusNote: 'postponed', homeScore: 0, awayScore: 0 })), held);

  assert.deepEqual(await tick(live({ homeScore: 14, awayScore: 3 })),
    { status: 'in_progress', status_note: null, home_score: 14, away_score: 3 });
});

test('the pick is still graded when a delayed game finishes', async () => {
  await tick(live({ homeScore: 7, awayScore: 3 }));
  await tick(live({ status: 'scheduled', statusNote: 'delayed', homeScore: 7, awayScore: 3 }));
  await tick(live({ status: 'complete', homeScore: 31, awayScore: 10 }));

  assert.deepEqual(read(), { status: 'complete', status_note: null, home_score: 31, away_score: 10 });
  // Ohio State -3 won by 21
  assert.equal(query('SELECT result FROM picks WHERE user_id = 1').rows[0].result, 'win');
});

test('a game postponed before kickoff stays scheduled, labelled, with no score', async () => {
  assert.deepEqual(await tick(live({ status: 'scheduled', statusNote: 'postponed', homeScore: 0, awayScore: 0 })),
    { status: 'scheduled', status_note: 'postponed', home_score: null, away_score: null });
});

test('a restart does not wipe a delayed live game (startup clears scores only on scheduled games)', async () => {
  await tick(live({ homeScore: 7, awayScore: 3 }));
  await tick(live({ status: 'scheduled', statusNote: 'postponed', homeScore: 7, awayScore: 3 }));
  await initDb(); // the same startup cleanup a pod restart runs
  assert.deepEqual(read(), { status: 'in_progress', status_note: 'postponed', home_score: 7, away_score: 3 });
});

// ---- cancellations after the lock ----
// A kickoff a few days back puts the pick lock well in the past.
const pickResult = () => query('SELECT result FROM picks WHERE user_id = 1').rows[0].result;
const kickoffDaysAgo = (days) => new Date(Date.now() - days * 86400e3).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z');

test('ESPN reporting a cancellation after the lock voids the pick', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(3)]);
  assert.deepEqual(await tick(live({ status: 'scheduled', statusNote: 'canceled' })),
    { status: 'scheduled', status_note: 'canceled', home_score: null, away_score: null });
  assert.equal(pickResult(), 'void');
});

test('a canceled game that later posts a real final grades the voided pick', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(3)]);
  await tick(live({ status: 'scheduled', statusNote: 'canceled' }));
  assert.equal(pickResult(), 'void');

  await tick(live({ status: 'complete', homeScore: 31, awayScore: 10 }));
  assert.equal(pickResult(), 'win'); // Ohio State -3 won by 21
});

test('a cancellation already on record voids its pick even when ESPN has nothing to say', async () => {
  // Past the 8-day polling window, so the game is never requested from ESPN.
  query(`UPDATE games SET commence_time = $1, status_note = 'canceled'`, [kickoffDaysAgo(20)]);
  espn = [];
  await updateScores();
  assert.equal(pickResult(), 'void');
});

test('a placeholder 0-0 final after a cancellation neither regrades the void nor ends polling', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(3)]);
  await tick(live({ status: 'scheduled', statusNote: 'canceled' }));

  assert.equal((await tick(live({ status: 'complete', homeScore: 0, awayScore: 0 }))).status, 'scheduled');
  assert.equal((await tick(live({ status: 'complete' }))).status, 'scheduled'); // no score at all
  assert.equal(pickResult(), 'void');

  await tick(live({ status: 'complete', homeScore: 31, awayScore: 10 }));
  assert.equal(pickResult(), 'win'); // the real final is still picked up
});

test('a voided pick in a force-closed season still regrades when the game posts a real final', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(3)]);
  query(`INSERT INTO season_closures (season) VALUES (2099)`);
  await tick(live({ status: 'scheduled', statusNote: 'canceled' }));
  assert.equal(pickResult(), 'void');

  await tick(live({ status: 'complete', homeScore: 31, awayScore: 10 }));
  assert.equal(pickResult(), 'win');
});

// ---- a game rescheduled well past the polling window (#119) ----
test('a pick on a game moved three weeks out grades when the game is finally played', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(21)]); // original kickoff, long past the 8-day window
  espn = [];
  await updateScores();
  assert.equal(pickResult(), 'pending', 'nothing to report yet');

  // ESPN now has it as played; the original week's board is not asked, the event is.
  fetchLiveScores.mock.resetCalls();
  await tick(live({ status: 'complete', homeScore: 31, awayScore: 10 }));
  assert.equal(fetchLiveScores.mock.callCount(), 0, 'looked up by id, not by the old week board');
  assert.equal(pickResult(), 'win'); // Ohio State -3 won by 21
  assert.equal(read().status, 'complete');
});

test('a scoreless FINAL for a game moved weeks out is ignored: the pick stays pending and the game stays scheduled', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(21)]); // the original kickoff is long past
  assert.deepEqual(await tick(live({ status: 'complete', homeScore: 0, awayScore: 0 })),
    { status: 'scheduled', status_note: null, home_score: null, away_score: null });
  assert.equal(pickResult(), 'pending');
  assert.equal((await tick(live({ status: 'complete' }))).status, 'scheduled'); // no score at all

  // ...and the real final is still picked up afterwards.
  await tick(live({ status: 'complete', homeScore: 31, awayScore: 10 }));
  assert.equal(pickResult(), 'win');
});

test('a moved game that is later canceled voids the pick, and polling stops', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(21)]);
  await tick(live({ status: 'scheduled', statusNote: 'canceled' }));
  assert.equal(pickResult(), 'void');

  fetchLiveEvents.mock.resetCalls();
  await updateScores();
  assert.equal(fetchLiveEvents.mock.callCount(), 0, 'no pending pick left to follow');
});

test('a game held postponed keeps being followed until it is played', async () => {
  query('UPDATE games SET commence_time = $1', [kickoffDaysAgo(21)]);
  assert.equal((await tick(live({ status: 'scheduled', statusNote: 'postponed' }))).status_note, 'postponed');
  assert.equal(pickResult(), 'pending');
  fetchLiveEvents.mock.resetCalls();
  await tick(live({ status: 'scheduled', statusNote: 'postponed' }));
  assert.equal(fetchLiveEvents.mock.callCount(), 1, 'still polled');
});

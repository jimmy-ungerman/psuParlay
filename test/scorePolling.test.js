import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const fetchLiveScores = mock.fn(async () => []);
const fetchLiveEvents = mock.fn(async () => []);
mock.module('../src/services/espn.js', {
  namedExports: { getActiveWeekGames: async () => ({ season: 2099, week: 1, events: [] }), fetchLiveScores, fetchLiveEvents },
});

const { initDb, query } = await import('../src/db/index.js');
const { updateScores } = await import('../src/jobs/scoreUpdater.js');

await initDb();
after(() => cleanupDb());
beforeEach(() => {
  fetchLiveScores.mock.resetCalls();
  fetchLiveEvents.mock.resetCalls();
  query('DELETE FROM picks');
  query('DELETE FROM games');
});

const daysAgo = (n) => new Date(Date.now() - n * 24 * 3600 * 1000).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z'); // ESPN's "…THH:MMZ" form
const addGame = (espnId, { days, status = 'scheduled', season = 2026, week = 5 }) =>
  query(
    `INSERT INTO games (espn_id, home_team, away_team, commence_time, week_number, season, status)
     VALUES ($1, 'H', 'A', $2, $3, $4, $5)`,
    [espnId, daysAgo(days), week, season, status]
  );

test('a game stuck as scheduled long after kickoff stops being polled', async () => {
  addGame('stuck-2024', { days: 700, season: 2024, week: 5 });
  addGame('this-weekend', { days: 1, week: 12 });

  await updateScores();

  assert.equal(fetchLiveScores.mock.callCount(), 1);
  const [ids, weeks] = fetchLiveScores.mock.calls[0].arguments;
  assert.deepEqual(ids, ['this-weekend']);
  assert.deepEqual(weeks, [{ season: 2026, week: 12 }], 'no request for the stuck game\'s old week board');
});

test('with only stuck games left, ESPN is not called at all', async () => {
  addGame('stuck-a', { days: 30 });
  addGame('stuck-b', { days: 400, season: 2025, week: 3 });
  await updateScores();
  assert.equal(fetchLiveScores.mock.callCount(), 0);
});

// The job only runs Saturday 10 AM – Sunday 7 AM ET, so it must still reach back
// to last weekend's stragglers (and midweek MACtion), then give up.
test('still polls games up to a week old, e.g. last Saturday\'s stragglers and midweek games', async () => {
  addGame('last-saturday', { days: 7, week: 11 });
  addGame('tuesday-night', { days: 4, week: 12 });
  addGame('two-weeks-ago', { days: 14, week: 10 });

  await updateScores();

  const [ids] = fetchLiveScores.mock.calls[0].arguments;
  assert.deepEqual(ids.sort(), ['last-saturday', 'tuesday-night']);
});

test('finished games are never polled', async () => {
  addGame('done', { days: 1, status: 'complete' });
  await updateScores();
  assert.equal(fetchLiveScores.mock.callCount(), 0);
});

// ---- games with a pick riding on them are followed past the window (#119) ----
const addPick = (espnId, result = 'pending') => {
  query(`INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (1, 'ann', 'x')`);
  const { id } = query('SELECT id FROM games WHERE espn_id = $1', [espnId]).rows[0];
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (1, $1, 5, 2026, 'home', $2)`, [id, result]);
};
const resetPicks = () => { query('DELETE FROM picks'); fetchLiveEvents.mock.resetCalls(); };

test('a game moved weeks out with a pending pick is looked up by event id, not by its old week board', async () => {
  resetPicks();
  addGame('moved-3-weeks', { days: 21 });
  addPick('moved-3-weeks');

  await updateScores();

  assert.equal(fetchLiveScores.mock.callCount(), 0, 'its original week board is not requested');
  assert.equal(fetchLiveEvents.mock.callCount(), 1);
  assert.deepEqual(fetchLiveEvents.mock.calls[0].arguments[0], ['moved-3-weeks']);
});

test('the same old game with no pending pick, or only a settled one, is still dropped', async () => {
  resetPicks();
  addGame('nobody-picked', { days: 21 });
  addGame('already-graded', { days: 21 });
  addPick('already-graded', 'win');

  await updateScores();

  assert.equal(fetchLiveScores.mock.callCount(), 0);
  assert.equal(fetchLiveEvents.mock.callCount(), 0);
});

test('the follow has a ceiling, so a game ESPN never resolves is not polled forever', async () => {
  resetPicks();
  addGame('stuck-forever', { days: 200 });
  addPick('stuck-forever');
  await updateScores();
  assert.equal(fetchLiveEvents.mock.callCount(), 0);
});

test('recent games still come off the week board, with no extra lookups when the board has them', async () => {
  resetPicks();
  addGame('this-weekend', { days: 1, week: 12 });
  addPick('this-weekend');
  fetchLiveScores.mock.mockImplementationOnce(async () => [{ espnId: 'this-weekend', status: 'scheduled', statusNote: null, homeScore: null, awayScore: null }]);

  await updateScores();

  assert.equal(fetchLiveScores.mock.callCount(), 1);
  assert.equal(fetchLiveEvents.mock.callCount(), 0);
});

test('a recent game with a pending pick that the board no longer lists (moved off its week) falls back to a lookup', async () => {
  resetPicks();
  addGame('moved-2-days', { days: 2, week: 12 });
  addGame('no-pick-missing', { days: 2, week: 12 }); // nothing riding on it: not looked up
  addPick('moved-2-days');

  await updateScores(); // the board (default mock) returns nothing

  assert.deepEqual(fetchLiveEvents.mock.calls[0].arguments[0], ['moved-2-days']);
});

test('old games with a pending pick do not add a week-board request for their old week', async () => {
  resetPicks();
  addGame('this-weekend', { days: 1, week: 12 });
  addGame('moved-3-weeks', { days: 21, week: 9 });
  addPick('moved-3-weeks');

  await updateScores();

  const [, weeks] = fetchLiveScores.mock.calls[0].arguments;
  assert.deepEqual(weeks, [{ season: 2026, week: 12 }]);
});

import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

const fetchLiveScores = mock.fn(async () => []);
mock.module('../src/services/espn.js', {
  namedExports: { getActiveWeekGames: async () => ({ season: 2099, week: 1, events: [] }), fetchLiveScores },
});

const { initDb, query } = await import('../src/db/index.js');
const { updateScores } = await import('../src/jobs/scoreUpdater.js');

await initDb();
after(() => cleanupDb());
beforeEach(() => {
  fetchLiveScores.mock.resetCalls();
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

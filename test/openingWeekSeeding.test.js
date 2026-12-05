import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();

// ESPN's "week 1" for 2027: a few week-0 games Aug 21 plus the full slate Aug 28.
const mk = (id, iso) => ({
  espnId: String(id), homeTeam: `Home ${id}`, awayTeam: `Away ${id}`, homeAbbr: 'H', awayAbbr: 'A',
  commenceTime: iso, status: 'scheduled', conference: 'Big Ten', homeRank: null, awayRank: null,
});
let board = { season: 2027, week: 1, events: [] };

mock.module('../src/services/espn.js', {
  namedExports: {
    getActiveWeekGames: async () => board,
    fetchLiveScores: async () => [],
    fetchLiveEvents: async () => [],
  },
});

const { initDb, query } = await import('../src/db/index.js');
const { ensureGamesSeeded, eligibleSeasonEvents } = await import('../src/services/schedule.js');

await initDb();
beforeEach(() => query('DELETE FROM games'));
after(() => cleanupDb());

const slate = (n, iso, from = 0) => Array.from({ length: n }, (_, i) => mk(from + i, iso));

// Slate sizes/dates are what ESPN returned for week 1 in each year.
test('keeps the real opening slate even when it is before Sept 1', () => {
  for (const [season, stub, real] of [
    [2022, '2022-08-27T23:30:00Z', '2022-09-03T16:00:00Z'],
    [2024, '2024-08-24T23:30:00Z', '2024-08-31T16:00:00Z'], // real week 1 on Aug 31
    [2025, '2025-08-23T23:30:00Z', '2025-08-30T16:00:00Z'], // Aug 30
    [2027, '2027-08-21T23:30:00Z', '2027-08-28T16:00:00Z'], // Aug 28
  ]) {
    const events = [...slate(5, stub, 0), ...slate(90, real, 100)];
    const kept = eligibleSeasonEvents(events, season);
    assert.equal(kept.length, 90, `${season}: stub dropped, real slate kept`);
    assert.ok(kept.every(e => e.commenceTime === real));
  }
});

test('a week-0-only board seeds nothing', () => {
  assert.deepEqual(eligibleSeasonEvents(slate(8, '2027-08-21T23:30:00Z'), 2027), []);
});

test('Thursday openers count toward the Saturday slate they belong to', () => {
  // Thu Aug 26 2027 night games are part of the Aug 28 slate.
  const events = [...slate(4, '2027-08-27T00:00:00Z'), ...slate(80, '2027-08-28T16:00:00Z', 100)];
  assert.equal(eligibleSeasonEvents(events, 2027).length, 84);
});

test('September and later weeks are never filtered', () => {
  const events = slate(9, '2027-12-04T01:00:00Z'); // small late-season slate
  assert.equal(eligibleSeasonEvents(events, 2027).length, 9);
});

test('ensureGamesSeeded stores the Aug 28 slate and skips the week-0 stub', async () => {
  board = { season: 2027, week: 1, events: [...slate(5, '2027-08-21T23:30:00Z'), ...slate(90, '2027-08-28T16:00:00Z', 100)] };
  await ensureGamesSeeded();
  const { rows } = query('SELECT commence_time FROM games WHERE season = 2027 AND week_number = 1');
  assert.equal(rows.length, 90);
  assert.ok(rows.every(r => r.commence_time.startsWith('2027-08-28')));
});

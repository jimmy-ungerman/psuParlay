import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();
process.env.ODDS_API_KEY = 'test'; // real-odds mode; the HTTP call is stubbed below

const { default: axios } = await import('axios');
const { initDb, query } = await import('../src/db/index.js');
const { refreshRealSpreads } = await import('../src/jobs/scoreUpdater.js');

const realAdapter = axios.defaults.adapter;
await initDb();
after(() => { axios.defaults.adapter = realAdapter; cleanupDb(); });

const HOME = 'Ohio State Buckeyes', AWAY = 'Michigan Wolverines';

// What The Odds API returns for one game from DraftKings; `total: null` means the
// book posted a spread but no totals market.
function serveOdds({ spread, total }) {
  axios.defaults.adapter = async config => ({
    status: 200, statusText: 'OK', headers: {}, config,
    data: [{
      id: 'x', home_team: HOME, away_team: AWAY, commence_time: '2099-10-10T16:00:00Z',
      bookmakers: [{
        key: 'draftkings',
        markets: [
          { key: 'spreads', outcomes: [{ name: HOME, point: spread }, { name: AWAY, point: -spread }] },
          ...(total == null ? [] : [{ key: 'totals', outcomes: [{ name: 'Over', point: total }, { name: 'Under', point: total }] }]),
        ],
      }],
    }],
  });
}

const game = () => ({ ...query('SELECT home_spread, total FROM games WHERE espn_id = $1', ['g1']).rows[0] });

beforeEach(() => {
  query('DELETE FROM games');
  // an open game (kickoff far in the future) currently at -3 / 50
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
         VALUES ('g1', $1, $2, -3, 50, '2099-10-10T16:00:00Z', 6, 2099, 'scheduled')`, [HOME, AWAY]);
});

test('a spread move with no totals market keeps the existing total', async () => {
  serveOdds({ spread: -4.5, total: null });
  const result = await refreshRealSpreads();
  assert.equal(result.updated, 1);
  assert.deepEqual(game(), { home_spread: -4.5, total: 50 });
});

test('a spread move with a totals market updates both', async () => {
  serveOdds({ spread: -4.5, total: 52.5 });
  await refreshRealSpreads();
  assert.deepEqual(game(), { home_spread: -4.5, total: 52.5 });
});

test('a total move with the spread unchanged still updates the total', async () => {
  serveOdds({ spread: -3, total: 47 });
  const result = await refreshRealSpreads();
  assert.equal(result.updated, 1);
  assert.deepEqual(game(), { home_spread: -3, total: 47 });
});

test('no change, and no totals market, updates nothing', async () => {
  serveOdds({ spread: -3, total: null });
  const result = await refreshRealSpreads();
  assert.equal(result.updated, 0);
  assert.deepEqual(game(), { home_spread: -3, total: 50 });
});

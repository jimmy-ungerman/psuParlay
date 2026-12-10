import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();
process.env.ODDS_API_KEY = 'test';

const { initDb, query } = await import('../src/db/index.js');
const { normalizeTeam, teamsMatch, fetchOddsApiGames, getOddsQuota } = await import('../src/services/odds.js');
const { default: axios } = await import('axios');

const realAdapter = axios.defaults.adapter;
await initDb();
beforeEach(() => { query('DELETE FROM odds_quota'); });
after(() => { axios.defaults.adapter = realAdapter; delete process.env.ODDS_API_KEY; cleanupDb(); });

const HOME = 'Penn State Nittany Lions', AWAY = 'Ohio State Buckeyes';
const book = (key, spread, total) => ({
  id: 'o1', home_team: HOME, away_team: AWAY, commence_time: '2099-10-10T16:00:00Z',
  bookmakers: [{ key, markets: [
    { key: 'spreads', outcomes: [{ name: HOME, point: spread }, { name: AWAY, point: -spread }] },
    ...(total === null ? [] : [{ key: 'totals', outcomes: [{ name: 'Over', point: total }, { name: 'Under', point: total }] }]),
  ] }],
});
const respondWith = (data, headers = {}) => { axios.defaults.adapter = async config => ({ data, status: 200, statusText: 'OK', headers, config }); };

test('normalizeTeam lowercases, strips punctuation, and applies known aliases', () => {
  assert.equal(normalizeTeam('Penn State Nittany Lions'), 'penn state nittany lions');
  assert.equal(normalizeTeam('OHIO STATE'), 'ohio state');
  assert.equal(normalizeTeam('Texas A&M Aggies'), 'texas am aggies');
  // The Odds API still says "Sam Houston State"; ESPN says "Sam Houston".
  assert.equal(normalizeTeam('Sam Houston State Bearkats'), 'sam houston bearkats');
  assert.equal(normalizeTeam('Sam Houston State'), 'sam houston');
});

test('teamsMatch bridges ESPN and The Odds API name differences', () => {
  assert.ok(teamsMatch('Penn State Nittany Lions', 'Penn State Nittany Lions'));
  assert.ok(teamsMatch('Penn State Nittany Lions', 'Penn State'), 'a shorter name is a substring');
  assert.ok(teamsMatch('Sam Houston State Bearkats', 'Sam Houston Bearkats'), 'alias bridges the rebrand');
  // Distinct schools must not collide.
  assert.ok(!teamsMatch('Michigan Wolverines', 'Michigan State Spartans'));
  assert.ok(!teamsMatch('Iowa Hawkeyes', 'Iowa State Cyclones'));
  assert.ok(!teamsMatch('Oregon Ducks', 'Washington Huskies'));
});

test('a trusted book\'s spread and total are parsed', async () => {
  respondWith([book('draftkings', -3.5, 50.5)]);
  const [game] = await fetchOddsApiGames();
  assert.equal(game.homeSpread, -3.5);
  assert.equal(game.total, 50.5);
  assert.equal(game.bookmakerKey, 'draftkings');
  assert.equal(game.homeTeam, HOME);
});

test('FanDuel is preferred when both trusted books are present', async () => {
  respondWith([{
    id: 'o1', home_team: HOME, away_team: AWAY, commence_time: '2099-10-10T16:00:00Z',
    bookmakers: [
      { key: 'draftkings', markets: [{ key: 'spreads', outcomes: [{ name: HOME, point: -3 }] }] },
      { key: 'fanduel', markets: [{ key: 'spreads', outcomes: [{ name: HOME, point: -6.5 }] }] },
    ],
  }]);
  const [game] = await fetchOddsApiGames();
  assert.equal(game.homeSpread, -6.5);
  assert.equal(game.bookmakerKey, 'fanduel');
});

test('a game with no trusted-book line, or no spread, is skipped', async () => {
  respondWith([book('bovada', -3, 50)]); // thin book only
  assert.deepEqual(await fetchOddsApiGames(), []);

  const noSpread = book('draftkings', -3, 50);
  noSpread.bookmakers[0].markets = [{ key: 'totals', outcomes: [{ name: 'Over', point: 50 }] }];
  respondWith([noSpread]);
  assert.deepEqual(await fetchOddsApiGames(), []);
});

test('a spread with no totals market still seeds, with a null total', async () => {
  respondWith([book('draftkings', -7, null)]);
  const [game] = await fetchOddsApiGames();
  assert.equal(game.homeSpread, -7);
  assert.equal(game.total, null);
});

test('quota headers from a successful call are recorded and clear the last error', async () => {
  // Seed a previous failure…
  query(`INSERT INTO odds_quota (id, remaining, last_error_code, last_error_message) VALUES (1, 100, 'OUT_OF_USAGE_CREDITS', 'old')`);
  respondWith([book('draftkings', -3, 50)], { 'x-requests-remaining': '480', 'x-requests-used': '20', 'x-requests-last': '4' });
  await fetchOddsApiGames();

  const quota = await getOddsQuota();
  assert.equal(quota.remaining, 480);
  assert.equal(quota.used, 20);
  assert.equal(quota.lastCost, 4);
  assert.equal(quota.lastError, null, 'a success clears the recorded error');
});

test('a rejected call records the error code without touching the quota numbers', async () => {
  query('INSERT INTO odds_quota (id, remaining, used, last_cost) VALUES (1, 480, 20, 4)');
  axios.defaults.adapter = async config => {
    const err = new Error('request failed');
    err.response = { data: { error_code: 'OUT_OF_USAGE_CREDITS', message: 'Usage credits exhausted' } };
    throw err;
  };
  await assert.rejects(() => fetchOddsApiGames());

  const quota = await getOddsQuota();
  assert.equal(quota.remaining, 480, 'the last seen numbers are kept');
  assert.equal(quota.lastError.code, 'OUT_OF_USAGE_CREDITS');
  assert.equal(quota.lastError.message, 'Usage credits exhausted');
  assert.ok(quota.lastError.at, 'the failure is timestamped');
});
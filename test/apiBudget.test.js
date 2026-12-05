import { after, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();
process.env.ODDS_API_KEY = 'test'; // real-odds mode; the HTTP call is stubbed below

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2099-10-01T12:00:00Z');         // pretend "now" for seeding (passed explicitly)
const at = (days) => new Date(NOW + days * DAY).toISOString();

// ---- stubs: ESPN scoreboard + live scores, the Odds API, and the cron scheduler ----
let board = { season: 2099, week: 6, events: [] };
let espnCalls = 0;
const fetchLiveScores = mock.fn(async () => []);
mock.module('../src/services/espn.js', {
  namedExports: { getActiveWeekGames: async () => { espnCalls++; return board; }, fetchLiveScores, fetchLiveEvents: async () => [] },
});
const jobs = {};
mock.module('node-cron', { namedExports: { schedule: (expr, fn) => { jobs[expr] = fn; } } });

const { default: axios } = await import('axios');
const { initDb, query } = await import('../src/db/index.js');
const { ensureGamesSeeded } = await import('../src/services/schedule.js');
const { refreshRealSpreads, startScoreUpdater } = await import('../src/jobs/scoreUpdater.js');
startScoreUpdater();
const updateScores = () => jobs['*/5 10-23 * * 6']();

let oddsCalls = 0;
const realAdapter = axios.defaults.adapter;
const HOME = 'Ohio State Buckeyes', AWAY = 'Michigan Wolverines';
const oddsFor = (spread, total) => [{
  id: 'o1', home_team: HOME, away_team: AWAY, commence_time: '2099-10-10T16:00:00Z',
  bookmakers: [{ key: 'draftkings', markets: [
    { key: 'spreads', outcomes: [{ name: HOME, point: spread }, { name: AWAY, point: -spread }] },
    { key: 'totals', outcomes: [{ name: 'Over', point: total }, { name: 'Under', point: total }] },
  ] }],
}];

await initDb();
after(() => { axios.defaults.adapter = realAdapter; delete process.env.ODDS_API_KEY; cleanupDb(); });

const event = (id, iso) => ({
  espnId: id, homeTeam: HOME, awayTeam: AWAY, homeAbbr: 'OSU', awayAbbr: 'MICH', commenceTime: iso,
  status: 'scheduled', conference: 'Big Ten', homeRank: null, awayRank: null,
});
const gameCount = () => query('SELECT COUNT(*) n FROM games').rows[0].n;
const closeSeason = (season) => query('INSERT OR REPLACE INTO season_closures (season) VALUES ($1)', [season]);
const addGame = (espnId, season, over = {}) =>
  query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
         VALUES ($1, $2, $3, -3, 50, $4, 5, $5, $6)`, [espnId, HOME, AWAY, over.commence ?? at(3), season, over.status ?? 'scheduled']);

beforeEach(() => {
  espnCalls = 0; oddsCalls = 0;
  fetchLiveScores.mock.resetCalls();
  for (const t of ['picks', 'games', 'users', 'season_closures', 'odds_quota', 'app_state']) query(`DELETE FROM ${t}`);
  board = { season: 2099, week: 6, events: [] };
  axios.defaults.adapter = async config => {
    oddsCalls++;
    return { data: oddsFor(-3, 50), status: 200, statusText: 'OK', headers: {}, config };
  };
});

describe('ESPN seeding checks in the offseason', () => {
  test('in season, every call still goes to ESPN', async () => {
    addGame('open', 2099); // newest games belong to an open season
    await ensureGamesSeeded({ now: NOW });
    await ensureGamesSeeded({ now: NOW + 3600e3 });
    assert.equal(espnCalls, 2);
  });

  test('once the newest season is closed, ESPN is checked at most once a week', async () => {
    addGame('last', 2098); closeSeason(2098);
    await ensureGamesSeeded({ now: NOW });
    await ensureGamesSeeded({ now: NOW + 1 * DAY });   // page load, cron tick, boot...
    await ensureGamesSeeded({ now: NOW + 6 * DAY });
    assert.equal(espnCalls, 1);
    await ensureGamesSeeded({ now: NOW + 7 * DAY + 1000 });
    assert.equal(espnCalls, 2);
  });

  test('the throttle survives a restart (it lives in the database, not memory)', async () => {
    addGame('last', 2098); closeSeason(2098);
    await ensureGamesSeeded({ now: NOW });
    await initDb(); // what a pod restart runs
    await ensureGamesSeeded({ now: NOW + 3600e3 });
    assert.equal(espnCalls, 1);
  });

  test('a failed ESPN call does not start the weekly clock', async () => {
    addGame('last', 2098); closeSeason(2098);
    board = null; // makes the stub throw below
    await assert.rejects(() => ensureGamesSeeded({ now: NOW }));
    board = { season: 2099, week: 6, events: [] };
    await ensureGamesSeeded({ now: NOW + 3600e3 });
    assert.equal(espnCalls, 2);
  });

  test('when the next slate is within two weeks it checks daily, so a week-before-kickoff window is never missed', async () => {
    addGame('last', 2098); closeSeason(2098);
    board = { season: 2099, week: 1, events: [event('n1', at(10))] };
    await ensureGamesSeeded({ now: NOW });
    await ensureGamesSeeded({ now: NOW + 2 * DAY });
    assert.equal(espnCalls, 2);
  });

  test('…and stays weekly while the next slate is far off', async () => {
    addGame('last', 2098); closeSeason(2098);
    board = { season: 2099, week: 1, events: [event('n1', at(60))] };
    await ensureGamesSeeded({ now: NOW });
    await ensureGamesSeeded({ now: NOW + 2 * DAY });
    assert.equal(espnCalls, 1);
  });

  test("the closed season's own upcoming games (bowls, championship week) don't count as the next slate", async () => {
    addGame('last', 2098); closeSeason(2098);
    board = { season: 2098, week: 15, events: [event('bowl', at(3))] }; // ESPN still lists these
    await ensureGamesSeeded({ now: NOW });
    await ensureGamesSeeded({ now: NOW + 2 * DAY });
    assert.equal(espnCalls, 1, 'still weekly, not daily');
  });

  test('a closed season never reopens the checks: its bowl/championship games are not seeded', async () => {
    addGame('last', 2098); closeSeason(2098);
    board = { season: 2098, week: 15, events: [event('bowl', at(2))] };
    await ensureGamesSeeded({ now: NOW });
    assert.equal(gameCount(), 1, 'nothing new seeded');
    assert.equal(oddsCalls, 0, 'and no odds credits spent on them');
  });
});

describe('the Odds API waits until a week before the slate', () => {
  test('a slate more than 7 days out is not priced (and not seeded) yet', async () => {
    board = { season: 2099, week: 1, events: [event('far', at(20))] };
    await ensureGamesSeeded({ now: NOW });
    assert.equal(oddsCalls, 0);
    assert.equal(gameCount(), 0);
  });

  test('within 7 days it is priced and seeded', async () => {
    board = { season: 2099, week: 1, events: [event('soon', at(6))] };
    await ensureGamesSeeded({ now: NOW });
    assert.equal(oddsCalls, 1);
    assert.equal(gameCount(), 1);
  });

  test('without an odds key (mock mode) seeding is not gated: no API is involved', async () => {
    delete process.env.ODDS_API_KEY;
    try {
      board = { season: 2099, week: 1, events: [event('mock', at(40))] };
      await ensureGamesSeeded({ now: NOW });
      assert.equal(oddsCalls, 0);
      assert.equal(gameCount(), 1);
    } finally { process.env.ODDS_API_KEY = 'test'; }
  });
});

describe('closed seasons stop costing calls', () => {
  test('spread refresh skips games from a closed season', async () => {
    addGame('closed-game', 2098); closeSeason(2098);
    assert.deepEqual(await refreshRealSpreads(), { checked: 0, updated: 0 });
    assert.equal(oddsCalls, 0);
  });

  test('…but still refreshes games from an open season', async () => {
    addGame('open-game', 2099);
    const r = await refreshRealSpreads();
    assert.equal(r.checked, 1);
    assert.equal(oddsCalls, 1);
  });

  const justNow = new Date(Date.now() - 3600e3).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z');
  const withPick = (gameId, result) => {
    query(`INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (1, 'ann', 'x')`);
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES (1, $1, 5, 2098, 'home', $2)`, [gameId, result]);
  };
  const gameId = (espnId) => query('SELECT id FROM games WHERE espn_id = $1', [espnId]).rows[0].id;

  test('the score job skips unfinished games from a closed season with no pending pick', async () => {
    addGame('closed-no-pick', 2098, { commence: justNow }); closeSeason(2098);
    await updateScores();
    assert.equal(fetchLiveScores.mock.callCount(), 0);
  });

  test('…but keeps scoring a closed season\'s game while a pick on it is still pending (force-close)', async () => {
    addGame('closed-pending', 2098, { commence: justNow }); closeSeason(2098);
    withPick(gameId('closed-pending'), 'pending');
    await updateScores();
    assert.deepEqual(fetchLiveScores.mock.calls[0].arguments[0], ['closed-pending']);
  });

  test('…and games from an open season are scored as before', async () => {
    addGame('open-live', 2099, { commence: justNow });
    await updateScores();
    assert.deepEqual(fetchLiveScores.mock.calls[0].arguments[0], ['open-live']);
  });
});

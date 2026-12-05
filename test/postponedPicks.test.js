import { after, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempDb } from './helpers/server.js';

const cleanupDb = useTempDb();
delete process.env.ODDS_API_KEY; // mock-odds mode: seeding makes no HTTP calls

// A Saturday 12:00 ET kickoff; picks lock at 11:30 AM ET = 15:30Z that day.
const KICKOFF = '2099-10-10T16:00:00Z';
const BEFORE_LOCK = Date.parse('2099-10-08T12:00:00Z');   // Thursday
const AFTER_LOCK = Date.parse('2099-10-10T17:00:00Z');    // Saturday, after 11:30 ET

let board;
const live = [];
mock.module('../src/services/espn.js', {
  namedExports: { getActiveWeekGames: async () => board, fetchLiveScores: async () => live, fetchLiveEvents: async () => [] },
});
const jobs = {};
mock.module('node-cron', { namedExports: { schedule: (expr, fn) => { jobs[expr] = fn; } } });

const { initDb, query } = await import('../src/db/index.js');
const { ensureGamesSeeded } = await import('../src/services/schedule.js');
const { startScoreUpdater } = await import('../src/jobs/scoreUpdater.js');
startScoreUpdater();
await initDb();
after(() => cleanupDb());

const evt = (id, statusNote = null) => ({
  espnId: id, homeTeam: `Home ${id}`, awayTeam: `Away ${id}`, homeAbbr: 'H', awayAbbr: 'A', commenceTime: KICKOFF,
  status: 'scheduled', statusNote, conference: 'SEC', homeRank: null, awayRank: null,
});
const gameId = (espnId) => query('SELECT id FROM games WHERE espn_id = $1', [espnId]).rows[0].id;
const pickers = () => query('SELECT u.username FROM picks p JOIN users u ON u.id = p.user_id ORDER BY u.username').rows.map(r => r.username);
const note = (espnId) => query('SELECT status_note FROM games WHERE espn_id = $1', [espnId]).rows[0].status_note;

beforeEach(() => {
  for (const t of ['picks', 'games', 'users', 'season_closures', 'app_state']) query(`DELETE FROM ${t}`);
  query(`INSERT INTO users (id, username, password_hash) VALUES (1, 'jimmy', 'x'), (2, 'ann', 'x')`);
  for (const id of ['sc', 'ou']) {
    query(`INSERT INTO games (espn_id, home_team, away_team, home_spread, total, commence_time, week_number, season, status)
           VALUES ($1, 'Home', 'Away', -3, 50, $2, 6, 2099, 'scheduled')`, [id, KICKOFF]);
  }
  // jimmy has South Carolina (sc); ann has the other game (ou)
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team) VALUES (1, $1, 6, 2099, 'home')`, [gameId('sc')]);
  query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team) VALUES (2, $1, 6, 2099, 'home')`, [gameId('ou')]);
});

const seed = (events, now) => { board = { season: 2099, week: 6, events }; return ensureGamesSeeded({ now }); };

describe('ESPN reports a postponement/cancellation while the seeding check runs', () => {
  test('postponed before the lock: that pick is removed, other picks stay', async () => {
    await seed([evt('sc', 'postponed'), evt('ou')], BEFORE_LOCK);
    assert.deepEqual(pickers(), ['ann']);
    assert.equal(note('sc'), 'postponed');
  });

  test('canceled before the lock: the pick is removed too', async () => {
    await seed([evt('sc', 'canceled'), evt('ou')], BEFORE_LOCK);
    assert.deepEqual(pickers(), ['ann']);
    assert.equal(note('sc'), 'canceled');
  });

  test('postponed AFTER the lock: the pick stays on the slip', async () => {
    await seed([evt('sc', 'postponed'), evt('ou')], AFTER_LOCK);
    assert.deepEqual(pickers(), ['ann', 'jimmy']);
    assert.equal(note('sc'), 'postponed', 'still labelled');
  });

  test('canceled AFTER the lock: the pick stays on the slip as a void', async () => {
    await seed([evt('sc', 'canceled'), evt('ou')], AFTER_LOCK);
    assert.deepEqual(pickers(), ['ann', 'jimmy']);
    assert.equal(note('sc'), 'canceled');
    const result = (id) => query('SELECT result FROM picks WHERE game_id = $1', [gameId(id)]).rows[0].result;
    assert.equal(result('sc'), 'void');
    assert.equal(result('ou'), 'pending', "other games' picks are untouched");
  });

  test('a rain delay (not a postponement) never removes a pick', async () => {
    await seed([evt('sc', 'delayed'), evt('ou')], BEFORE_LOCK);
    assert.deepEqual(pickers(), ['ann', 'jimmy']);
    assert.equal(note('sc'), 'delayed');
  });

  test('the label clears if ESPN stops reporting it (the removed pick is not restored)', async () => {
    await seed([evt('sc', 'postponed'), evt('ou')], BEFORE_LOCK);
    await seed([evt('sc'), evt('ou')], BEFORE_LOCK + 3600e3);
    assert.equal(note('sc'), null);
    assert.deepEqual(pickers(), ['ann']);
  });

  test('re-running with the same report changes nothing', async () => {
    await seed([evt('sc', 'postponed'), evt('ou')], BEFORE_LOCK);
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team) VALUES (1, $1, 6, 2099, 'home')`, [gameId('ou')]);
    await seed([evt('sc', 'postponed'), evt('ou')], BEFORE_LOCK + 3600e3); // jimmy re-picked a different game
    assert.deepEqual(pickers(), ['ann', 'jimmy']);
  });
});

describe('the score job covers a game postponed to Sunday', () => {
  test('it runs all day Sunday, not just until 7 AM, so a Sunday game is scored and graded that day', () => {
    assert.equal(typeof jobs['*/5 0-23 * * 0'], 'function');
    assert.equal(jobs['*/5 0-6 * * 0'], undefined);
  });
});

describe('the Saturday score job sees a postponement', () => {
  const runScoreJob = () => jobs['*/5 10-23 * * 6']();
  const report = (espnId, statusNote) => { live.length = 0; live.push({ espnId, status: 'scheduled', statusNote, homeScore: 0, awayScore: 0 }); };

  test('after the lock (Saturday 12:30 ET): the pick stays', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-10-10T16:30:00Z') });
    try { report('sc', 'postponed'); await runScoreJob(); } finally { mock.timers.reset(); }
    assert.deepEqual(pickers(), ['ann', 'jimmy']);
    assert.equal(note('sc'), 'postponed');
  });

  test('before the 11:30 lock (Saturday 10:30 ET): the pick is removed', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-10-10T14:30:00Z') });
    try {
      report('sc', 'postponed');
      await runScoreJob();
    } finally { mock.timers.reset(); }
    assert.deepEqual(pickers(), ['ann']);
    assert.equal(note('sc'), 'postponed');
  });
});

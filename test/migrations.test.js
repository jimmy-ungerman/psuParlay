import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { useTempDb } from './helpers/server.js';

// Build an "old" database — a schema from before the startup migrations — at the
// DB_PATH the app will open, then run initDb over it. The DB file must exist
// before src/db/index.js is imported, because that module opens DB_PATH at import
// time. useTempDb() only sets DB_PATH; it does not create the file.
const cleanupDb = useTempDb();
const dbPath = process.env.DB_PATH;

const old = new DatabaseSync(dbPath);
old.exec('PRAGMA journal_mode = WAL');
old.exec('PRAGMA foreign_keys = ON');
// users: no is_link_admin, no must_change_password
old.exec(`CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, is_admin INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
// games: no conference/total/home_rank/away_rank/low_confidence/status_note
old.exec(`CREATE TABLE games (
  id INTEGER PRIMARY KEY AUTOINCREMENT, espn_id TEXT UNIQUE, home_team TEXT NOT NULL,
  away_team TEXT NOT NULL, home_abbr TEXT, away_abbr TEXT, home_spread REAL,
  commence_time DATETIME NOT NULL, week_number INTEGER NOT NULL, season INTEGER NOT NULL,
  status TEXT DEFAULT 'scheduled', home_score INTEGER, away_score INTEGER,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
// picks: still carries the removed spread_at_pick, no added_by/note
old.exec(`CREATE TABLE picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  game_id INTEGER REFERENCES games(id), week_number INTEGER NOT NULL, season INTEGER NOT NULL,
  picked_team TEXT NOT NULL, result TEXT DEFAULT 'pending',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP, spread_at_pick REAL,
  UNIQUE(user_id, week_number, season))`);
// season_closures: no champion
old.exec(`CREATE TABLE season_closures (
  season INTEGER PRIMARY KEY, closed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL)`);
// odds_quota: no last_error_* / last_seed_attempt_at
old.exec(`CREATE TABLE odds_quota (
  id INTEGER PRIMARY KEY CHECK (id = 1), remaining INTEGER NOT NULL, used INTEGER,
  last_cost INTEGER, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);

old.prepare(`INSERT INTO users (id, username, password_hash, is_admin) VALUES (1, 'jimmy', 'x', 1)`).run();
// A scheduled game ESPN reported as a phantom 0-0: the scores must be cleared.
old.prepare(`INSERT INTO games (id, espn_id, home_team, away_team, home_spread, commence_time, week_number, season, status, home_score, away_score)
             VALUES (1, 'phantom', 'H', 'A', -3, '2026-10-03T19:00:00Z', 5, 2026, 'scheduled', 0, 0)`).run();
// A live game with a real score: must survive the phantom-score cleanup.
old.prepare(`INSERT INTO games (id, espn_id, home_team, away_team, home_spread, commence_time, week_number, season, status, home_score, away_score)
             VALUES (2, 'live', 'H', 'A', -3, '2026-10-03T19:00:00Z', 5, 2026, 'in_progress', 14, 10)`).run();
// A true week-0 game (before Aug 25) and a pick on it: both must be removed.
old.prepare(`INSERT INTO games (id, espn_id, home_team, away_team, home_spread, commence_time, week_number, season, status)
             VALUES (3, 'weekzero', 'H', 'A', -3, '2026-08-20T19:00:00Z', 0, 2026, 'scheduled')`).run();
old.prepare(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result, spread_at_pick)
             VALUES (1, 3, 0, 2026, 'home', 'pending', -3)`).run();
// A normal game and its pick: must survive.
old.prepare(`INSERT INTO games (id, espn_id, home_team, away_team, home_spread, commence_time, week_number, season, status)
             VALUES (4, 'normal', 'H', 'A', -3, '2026-09-05T19:00:00Z', 1, 2026, 'scheduled')`).run();
old.prepare(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result, spread_at_pick)
             VALUES (1, 4, 1, 2026, 'home', 'pending', -3)`).run();
// A season closed before champions were stored, and an odds_quota row.
old.prepare('INSERT INTO season_closures (season, closed_by) VALUES (2025, 1)').run();
old.prepare('INSERT INTO odds_quota (id, remaining, used, last_cost) VALUES (1, 480, 20, 4)').run();
old.close();

const { initDb, query } = await import('../src/db/index.js');
// query() only returns rows for SELECT, so read columns through the pragma
// table-valued function. Table names are fixed literals here, not input.
const hasColumn = (table, col) => query(`SELECT name FROM pragma_table_info('${table}')`).rows.some(c => c.name === col);
const hasTable = (name) => query(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=$1`, [name]).rows.length > 0;

after(() => cleanupDb());

test('the startup migrations bring an old database up to date', async () => {
  await initDb();

  // Columns added after the initial schema
  for (const col of ['conference', 'total', 'home_rank', 'away_rank', 'low_confidence', 'status_note']) {
    assert.ok(hasColumn('games', col), `games.${col}`);
  }
  assert.ok(hasColumn('picks', 'added_by'), 'picks.added_by');
  assert.ok(hasColumn('picks', 'note'), 'picks.note');
  assert.ok(!hasColumn('picks', 'spread_at_pick'), 'picks.spread_at_pick is dropped');
  assert.ok(hasColumn('users', 'is_link_admin'), 'users.is_link_admin');
  assert.ok(hasColumn('users', 'must_change_password'), 'users.must_change_password');
  assert.ok(hasColumn('season_closures', 'champion'), 'season_closures.champion');
  for (const col of ['last_error_code', 'last_error_message', 'last_error_at', 'last_seed_attempt_at']) {
    assert.ok(hasColumn('odds_quota', col), `odds_quota.${col}`);
  }
  // Tables that did not exist are created
  assert.ok(hasTable('historical_picks'), 'historical_picks');
  assert.ok(hasTable('consensus_votes'), 'consensus_votes');
});

test('the cleanup passes keep existing rows valid', async () => {
  // Phantom 0-0 on a scheduled game is cleared…
  const phantom = query(`SELECT home_score, away_score FROM games WHERE espn_id = 'phantom'`).rows[0];
  assert.equal(phantom.home_score, null);
  assert.equal(phantom.away_score, null);
  // …but a live game's real score is untouched.
  const live = query(`SELECT home_score, away_score FROM games WHERE espn_id = 'live'`).rows[0];
  assert.deepEqual([live.home_score, live.away_score], [14, 10]);
  // The true week-0 game and its pick are gone; the normal game and pick stay.
  assert.equal(query(`SELECT 1 FROM games WHERE espn_id = 'weekzero'`).rows.length, 0);
  assert.equal(query(`SELECT 1 FROM picks WHERE game_id = 3`).rows.length, 0);
  assert.equal(query(`SELECT 1 FROM games WHERE espn_id = 'normal'`).rows.length, 1);
  assert.equal(query(`SELECT 1 FROM picks WHERE game_id = 4`).rows.length, 1);
  // The pre-existing user, closure and quota row survive with their data.
  assert.equal(query(`SELECT username FROM users WHERE id = 1`).rows[0].username, 'jimmy');
  assert.equal(query('SELECT champion FROM season_closures WHERE season = 2025').rows[0].champion, null);
  assert.equal(query('SELECT remaining FROM odds_quota WHERE id = 1').rows[0].remaining, 480);
});

test('running the migrations twice is safe and changes nothing', async () => {
  const before = query('SELECT * FROM games ORDER BY id').rows;
  await initDb(); // a pod restart runs this again
  const after = query('SELECT * FROM games ORDER BY id').rows;
  assert.deepEqual(after, before);
  assert.ok(hasColumn('picks', 'note'), 'still migrated');
  assert.equal(query(`SELECT 1 FROM games WHERE espn_id = 'phantom' AND home_score IS NULL`).rows.length, 1);
});
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import bcrypt from 'bcryptjs';

const DB_PATH = process.env.DB_PATH || './data/psuparlay.db';

mkdirSync(dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// Thin wrapper that mimics the pg pool.query({ rows }) interface.
// Translates $1/$2/... positional params to SQLite's ? style.
export function query(sql, params = []) {
  const normalized = sql.replace(/\$(\d+)/g, '@p$1');
  const namedParams = {};
  params.forEach((val, i) => { namedParams[`p${i + 1}`] = val; });
  const stmt = db.prepare(normalized);
  const isRead = /^\s*SELECT\b/i.test(normalized) || /\bRETURNING\b/i.test(normalized);
  if (isRead) {
    const rows = stmt.all(namedParams);
    return { rows };
  }
  stmt.run(namedParams);
  return { rows: [] };
}

export async function initDb() {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf-8');
  db.exec(schema);

  // Usernames are unique ignoring case ("Jimmy" and "jimmy" are the same
  // account). If existing rows already collide the index can't be built; log it
  // and carry on rather than refusing to boot — login then takes the first match.
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE)`);
  } catch (err) {
    console.error('Could not enforce case-insensitive usernames — resolve case-colliding users:', err.message);
  }
  // Migrations for columns added after initial schema
  const cols = db.prepare(`PRAGMA table_info(games)`).all();
  if (!cols.some(c => c.name === 'conference')) {
    db.exec(`ALTER TABLE games ADD COLUMN conference TEXT`);
  }
  if (!cols.some(c => c.name === 'total')) {
    db.exec(`ALTER TABLE games ADD COLUMN total REAL`);
  }
  if (!cols.some(c => c.name === 'home_rank')) {
    db.exec(`ALTER TABLE games ADD COLUMN home_rank INTEGER`);
  }
  if (!cols.some(c => c.name === 'away_rank')) {
    db.exec(`ALTER TABLE games ADD COLUMN away_rank INTEGER`);
  }
  if (!cols.some(c => c.name === 'low_confidence')) {
    db.exec(`ALTER TABLE games ADD COLUMN low_confidence INTEGER DEFAULT 0`);
  }
  // 'postponed' | 'delayed' | 'suspended' | 'canceled' — a delay layered on the
  // lifecycle status (see services/gameState.js); NULL for a normal game.
  if (!cols.some(c => c.name === 'status_note')) {
    db.exec(`ALTER TABLE games ADD COLUMN status_note TEXT`);
  }

  // Migration: which admin added a pick on a player's behalf (NULL = the player's own)
  const pickColsEarly = db.prepare(`PRAGMA table_info(picks)`).all();
  if (!pickColsEarly.some(c => c.name === 'added_by')) {
    db.exec(`ALTER TABLE picks ADD COLUMN added_by INTEGER`);
  }

  // Migration: pick trash talk note
  const pickCols = db.prepare(`PRAGMA table_info(picks)`).all();
  if (!pickCols.some(c => c.name === 'note')) {
    db.exec(`ALTER TABLE picks ADD COLUMN note TEXT`);
  }

  // Migration: drop spread_at_pick — grading/display now read the game's own
  // line (games.home_spread/total), which is fluid until the pick deadline and
  // frozen after, instead of a value snapshotted at pick time.
  if (pickCols.some(c => c.name === 'spread_at_pick')) {
    db.exec(`ALTER TABLE picks DROP COLUMN spread_at_pick`);
  }

  // Clear phantom scores on games that haven't kicked off. ESPN's scoreboard
  // returns score "0" for scheduled games; older code stored that, making them
  // render as "Final 0-0". Only touch 'scheduled' — an 'in_progress' game has a
  // real score we don't want to blank on every restart (the slip shows it live).
  db.exec(`UPDATE games SET home_score = NULL, away_score = NULL WHERE status = 'scheduled'`);

  // Remove true week 0 games (before Aug 25 — week 1 can start as early as Aug 28)
  db.exec(`DELETE FROM picks WHERE game_id IN (SELECT id FROM games WHERE strftime('%m-%d', commence_time) < '08-25')`);
  db.exec(`DELETE FROM games WHERE strftime('%m-%d', commence_time) < '08-25'`);

  // Migration: historical_picks table
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='historical_picks'`).all();
  if (tables.length === 0) {
    db.exec(`CREATE TABLE IF NOT EXISTS historical_picks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season INTEGER NOT NULL,
      week_number INTEGER NOT NULL,
      display_name TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      result TEXT NOT NULL,
      spread_value REAL NOT NULL,
      picked_team TEXT,
      UNIQUE(season, week_number, display_name)
    )`);
  } else {
    const hpCols = db.prepare(`PRAGMA table_info(historical_picks)`).all();
    if (!hpCols.some(c => c.name === 'picked_team')) {
      db.exec(`ALTER TABLE historical_picks ADD COLUMN picked_team TEXT`);
    }
    if (!hpCols.some(c => c.name === 'canonical_team')) {
      db.exec(`ALTER TABLE historical_picks ADD COLUMN canonical_team TEXT`);
    }
    if (!hpCols.some(c => c.name === 'game_id')) {
      db.exec(`ALTER TABLE historical_picks ADD COLUMN game_id INTEGER REFERENCES games(id) ON DELETE SET NULL`);
    }
  }

  // Migration: is_link_admin on users
  const userCols = db.prepare(`PRAGMA table_info(users)`).all();
  if (!userCols.some(c => c.name === 'is_link_admin')) {
    db.exec(`ALTER TABLE users ADD COLUMN is_link_admin INTEGER DEFAULT 0`);
  }
  if (!userCols.some(c => c.name === 'must_change_password')) {
    db.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0`);
  }

  // Migration: track the Odds API's last failure (e.g. OUT_OF_USAGE_CREDITS)
  // so it can be surfaced in the admin panel instead of only a server log line.
  const oddsQuotaCols = db.prepare(`PRAGMA table_info(odds_quota)`).all();
  if (oddsQuotaCols.length > 0 && !oddsQuotaCols.some(c => c.name === 'last_error_code')) {
    db.exec(`ALTER TABLE odds_quota ADD COLUMN last_error_code TEXT`);
    db.exec(`ALTER TABLE odds_quota ADD COLUMN last_error_message TEXT`);
    db.exec(`ALTER TABLE odds_quota ADD COLUMN last_error_at DATETIME`);
  }
  if (oddsQuotaCols.length > 0 && !oddsQuotaCols.some(c => c.name === 'last_seed_attempt_at')) {
    db.exec(`ALTER TABLE odds_quota ADD COLUMN last_seed_attempt_at DATETIME`);
  }

  // Migration: the champion is frozen (as JSON) when a season is closed, so a
  // later change to the picks or the ranking rule can't change a crowned champion.
  const closureCols = db.prepare(`PRAGMA table_info(season_closures)`).all();
  if (closureCols.length > 0 && !closureCols.some(c => c.name === 'champion')) {
    db.exec(`ALTER TABLE season_closures ADD COLUMN champion TEXT`);
  }

  // Migration: consensus_votes table
  const cvTables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='consensus_votes'`).all();
  if (cvTables.length === 0) {
    db.exec(`CREATE TABLE IF NOT EXISTS consensus_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      week_number INTEGER NOT NULL,
      season INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      vote TEXT NOT NULL CHECK(vote IN ('yes', 'no')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(week_number, season, user_id)
    )`);
  }

  // Seed default admin user if configured and no users exist yet
  const seedUsername = process.env.SEED_ADMIN_USERNAME;
  const seedPassword = process.env.SEED_ADMIN_PASSWORD;
  if (seedUsername && seedPassword) {
    const existing = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(seedUsername);
    if (!existing) {
      const hash = await bcrypt.hash(seedPassword, 12);
      db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, 1)').run(seedUsername, hash);
      console.log(`Seeded admin user: ${seedUsername}`);
    }
  }

  console.log('Database initialized');
}

export default { query };

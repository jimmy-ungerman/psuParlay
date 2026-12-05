import pool from '../db/index.js';

// Keeping ESPN and The Odds API quiet when nothing is being played.
//
// "Offseason" = the newest games we have belong to a season that's been closed
// out. Then there's nothing to score or pick, so:
//   - ESPN is only asked what's next about once a week (and daily once the next
//     slate is within two weeks, so a weekly check can never skip past the week
//     before kickoff);
//   - a closed season's own late games (bowls, championship week) aren't seeded;
//   - the Odds API isn't used for a slate until its first kickoff is a week out.

const DAY = 24 * 3600 * 1000;
export const OFFSEASON_ESPN_INTERVAL_MS = 7 * DAY;
export const NEAR_SEASON_ESPN_INTERVAL_MS = 1 * DAY;
export const NEAR_SEASON_MS = 14 * DAY;
export const ODDS_WINDOW_MS = 7 * DAY;

const NEXT_CHECK_KEY = 'espn_offseason_next_check';

export async function isSeasonClosed(season) {
  const { rows } = await pool.query('SELECT 1 AS closed FROM season_closures WHERE season = $1', [season]);
  return rows.length > 0;
}

export async function isOffseason() {
  const { rows } = await pool.query(
    'SELECT 1 AS off FROM season_closures WHERE season = (SELECT MAX(season) FROM games)'
  );
  return rows.length > 0;
}

// The season/week the app last knew about, for when we skip asking ESPN.
export async function latestKnownWeek() {
  const { rows } = await pool.query(
    'SELECT season, week_number FROM games ORDER BY season DESC, week_number DESC LIMIT 1'
  );
  return rows[0] ? { season: rows[0].season, week: rows[0].week_number } : { season: null, week: null };
}

// Outside the offseason this is always true (ESPN is polled as before).
export async function espnCheckDue(now = Date.now()) {
  if (!(await isOffseason())) return true;
  const { rows } = await pool.query('SELECT value FROM app_state WHERE key = $1', [NEXT_CHECK_KEY]);
  return !rows[0] || now >= Date.parse(rows[0].value);
}

// Record that ESPN was just checked and when to look again. `events` are the
// eligible kickoffs ESPN returned; a slate within two weeks means check daily.
export async function recordEspnCheck(events, now = Date.now()) {
  if (!(await isOffseason())) return;
  const upcoming = events.map(e => Date.parse(e.commenceTime)).filter(t => t >= now);
  const next = upcoming.length ? Math.min(...upcoming) : null;
  const interval = next !== null && next - now <= NEAR_SEASON_MS
    ? NEAR_SEASON_ESPN_INTERVAL_MS
    : OFFSEASON_ESPN_INTERVAL_MS;
  await pool.query(
    `INSERT INTO app_state (key, value, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [NEXT_CHECK_KEY, new Date(now + interval).toISOString()]
  );
}

// True once the slate's first kickoff is within a week — the point at which it's
// worth spending Odds API credits on it.
export function withinOddsWindow(events, now = Date.now()) {
  if (events.length === 0) return false;
  return Math.min(...events.map(e => Date.parse(e.commenceTime))) - now <= ODDS_WINDOW_MS;
}

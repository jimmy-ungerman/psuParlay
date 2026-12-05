import pool from '../db/index.js';

// Where a past season's picks live. Seasons played in this app are in `picks`;
// seasons from before the app (imported) are in `historical_picks`. A season
// with live picks always reads from them — even once it's no longer the current
// season, and even if it was later imported too — so nothing is counted twice
// and no import step is needed when a season rolls over.
export async function seasonHasLivePicks(season) {
  const { rows } = await pool.query('SELECT 1 AS found FROM picks WHERE season = $1 LIMIT 1', [season]);
  return rows.length > 0;
}

// True when a season should be read from the imported table.
export async function isImportedSeason(season, currentSeason) {
  return season < currentSeason && !(await seasonHasLivePicks(season));
}

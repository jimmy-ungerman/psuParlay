import pool from '../db/index.js';
import { getPickDeadline } from './results.js';

// A game ESPN reports as postponed or canceled *before* picks lock can't be
// played on its slate, so anyone who picked it loses that pick and has to choose
// again. Once picks are locked the pick stays on the slip — a game postponed or
// canceled after that (say it moves from Saturday 3 PM to Sunday) is still the
// pick people made, and it grades whenever the game is played.
//
// A game canceled after the lock can never be played, so the pick is voided: the
// leg drops out of the week's parlay and out of the player's record.
//
// A rain/lightning *delay* is neither: the game is still being played.
const REMOVES_PICKS = new Set(['postponed', 'canceled']);

// Returns the picks that were removed ([{ user_id, week_number, season }]).
export async function dropPicksForPostponedGame(game, note, now = Date.now()) {
  if (!REMOVES_PICKS.has(note)) return [];
  const deadline = getPickDeadline(game.commence_time);
  if (!deadline || now >= deadline.getTime()) return [];

  const { rows } = await pool.query(
    `DELETE FROM picks WHERE game_id = $1 AND result = 'pending' RETURNING user_id, week_number, season`,
    [game.id]
  );
  if (rows.length > 0) {
    console.log(`${game.home_team} vs ${game.away_team} is ${note} before the lock — removed ${rows.length} pick${rows.length === 1 ? '' : 's'}`);
  }
  return rows;
}

// Returns the number of picks voided. Only a 'canceled' game after the lock
// qualifies; before the lock the pick was removed instead.
export async function voidPicksForCanceledGame(game, note, now = Date.now()) {
  if (note !== 'canceled') return 0;
  const deadline = getPickDeadline(game.commence_time);
  if (!deadline || now < deadline.getTime()) return 0;

  const { rows } = await pool.query(
    `UPDATE picks SET result = 'void' WHERE game_id = $1 AND result = 'pending' RETURNING id`,
    [game.id]
  );
  if (rows.length > 0) {
    console.log(`${game.home_team} vs ${game.away_team} is canceled after the lock — voided ${rows.length} pick${rows.length === 1 ? '' : 's'}`);
  }
  return rows.length;
}

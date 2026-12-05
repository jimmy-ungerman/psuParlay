import { Router } from 'express';
import pool from '../db/index.js';
import { requireAdmin } from '../middleware/auth.js';
import { calculateResult } from '../services/results.js';
import { isEtSaturday } from '../services/weekDates.js';

const router = Router();

// GET /api/admin/games?season=         -> { weeks: [14, 13, ...] }
// GET /api/admin/games?season=&week=   -> { games: [...] } the week's Saturday games,
//                                          with who (if anyone) already has each
// Feeds the "add a pick" form: choosing the game to attach a pick to.
router.get('/games', requireAdmin, async (req, res) => {
  const season = parseInt(req.query.season);
  if (!Number.isInteger(season)) return res.status(400).json({ error: 'season required' });

  try {
    if (!req.query.week) {
      const { rows } = await pool.query(
        'SELECT DISTINCT week_number FROM games WHERE season = $1 ORDER BY week_number DESC', [season]
      );
      return res.json({ weeks: rows.map(r => r.week_number) });
    }

    const week = parseInt(req.query.week);
    const { rows } = await pool.query(
      `SELECT g.id, g.home_team, g.away_team, g.home_abbr, g.away_abbr, g.home_spread, g.total, g.status,
              g.status_note, g.home_score, g.away_score, g.commence_time, u.username AS claimed_by
       FROM games g
       LEFT JOIN picks p ON p.game_id = g.id
       LEFT JOIN users u ON u.id = p.user_id
       WHERE g.season = $1 AND g.week_number = $2
       ORDER BY g.commence_time, g.id`,
      [season, week]
    );
    res.json({ games: rows.filter(g => isEtSaturday(g.commence_time)) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/admin/picks — add (or, with replace: true, replace) a pick on a
// player's behalf: a pick that was missed or couldn't be made in time. Admin only.
// Skips the pick deadline and closed-season checks (that's the point); keeps the
// rest of the rules: Saturday games, one pick per player per week, one player
// per game. A pick on a game that's already final is graded immediately.
router.post('/picks', requireAdmin, async (req, res) => {
  const { userId, gameId, pickedTeam, note, replace } = req.body;
  if (!['home', 'away', 'over', 'under'].includes(pickedTeam)) {
    return res.status(400).json({ error: 'pickedTeam (home|away|over|under) required' });
  }
  if (note && note.length > 100) return res.status(400).json({ error: 'Note must be 100 characters or less' });

  try {
    const { rows: userRows } = await pool.query('SELECT id, username FROM users WHERE id = $1', [userId]);
    if (userRows.length === 0) return res.status(404).json({ error: 'User not found' });
    const { rows: gameRows } = await pool.query('SELECT * FROM games WHERE id = $1', [gameId]);
    if (gameRows.length === 0) return res.status(404).json({ error: 'Game not found' });
    const game = gameRows[0];

    if (!isEtSaturday(game.commence_time)) {
      return res.status(400).json({ error: 'Only Saturday games are eligible for picks' });
    }
    if ((pickedTeam === 'over' || pickedTeam === 'under') && !game.total) {
      return res.status(400).json({ error: 'No total available for this game' });
    }

    const { rows: claimed } = await pool.query(
      `SELECT u.username FROM picks p JOIN users u ON u.id = p.user_id
       WHERE p.game_id = $1 AND p.user_id != $2`,
      [gameId, userId]
    );
    if (claimed.length > 0) return res.status(409).json({ error: `${claimed[0].username} already has this game` });

    const { rows: existing } = await pool.query(
      'SELECT id, game_id, picked_team, result FROM picks WHERE user_id = $1 AND week_number = $2 AND season = $3',
      [userId, game.week_number, game.season]
    );
    if (existing.length > 0 && replace !== true) {
      return res.status(409).json({
        error: `${userRows[0].username} already has a pick for week ${game.week_number}`,
        existing: existing[0],
      });
    }

    // Already played? Grade it now — the score job only grades a game as it finishes.
    const result = calculateResult({ picked_team: pickedTeam }, game);

    const { rows } = await pool.query(
      `INSERT INTO picks (user_id, game_id, week_number, season, picked_team, note, result, added_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, week_number, season)
       DO UPDATE SET game_id = $2, picked_team = $5, note = $6, result = $7, created_at = CURRENT_TIMESTAMP, added_by = $8
       RETURNING *`,
      [userId, gameId, game.week_number, game.season, pickedTeam, note?.trim() || null, result, req.user.userId]
    );
    res.status(201).json({ pick: rows[0], username: userRows[0].username });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;

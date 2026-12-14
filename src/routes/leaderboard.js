import { Router } from 'express';
import pool from '../db/index.js';
import { requireAuth } from '../middleware/auth.js';
import { coverMargin, currentLine } from '../services/results.js';
import { byStandingsWinsSpread, standingsComparator, rankingFor, missedWeeks, round1 } from '../services/standings.js';
import { applyWeekBadges } from '../services/weekBadges.js';
import { isImportedSeason } from '../services/seasonSource.js';

import { currentSeason } from '../services/season.js';

const router = Router();

const CURRENT_SEASON = currentSeason();

// Sum of cover margins for settled live picks, keyed by `keyExpr` (a column
// selectable from the picks/users join). Same scale as historical_picks.spread_value.
async function liveSpreadTotals({ keyExpr, joinUsers = false, whereSql = '', params = [] }) {
  const { rows } = await pool.query(
    `SELECT ${keyExpr} AS k, p.picked_team,
            g.home_score, g.away_score, g.home_spread, g.total
     FROM picks p
     JOIN games g ON g.id = p.game_id
     ${joinUsers ? 'JOIN users u ON u.id = p.user_id' : ''}
     WHERE p.result IN ('win', 'loss', 'push')
       AND g.status = 'complete'
       AND g.home_score IS NOT NULL AND g.away_score IS NOT NULL
       ${whereSql}`,
    params
  );
  const totals = {};
  for (const r of rows) {
    const m = coverMargin(r, r);
    if (m !== null) totals[r.k] = (totals[r.k] || 0) + m;
  }
  return totals;
}

// GET /api/leaderboard?season=  (season can be a year or 'all')
router.get('/', requireAuth, async (req, res) => {
  try {
    const seasonParam = req.query.season || CURRENT_SEASON;
    const isAllTime = seasonParam === 'all';

    let leaderboard;

    if (isAllTime) {
      // Aggregate live picks + historical picks across all time
      const { rows: liveRows } = await pool.query(
        `SELECT u.username as display_name,
                COUNT(p.id) FILTER (WHERE p.result = 'win')  as wins,
                COUNT(p.id) FILTER (WHERE p.result = 'loss') as losses,
                COUNT(p.id) FILTER (WHERE p.result = 'push') as pushes,
                SUM(CASE WHEN p.result = 'win' THEN 1 WHEN p.result = 'loss' THEN 1 ELSE 0 END) as total_picks
         FROM users u
         LEFT JOIN picks p ON p.user_id = u.id AND p.result != 'pending'
         GROUP BY u.username`,
        []
      );
      const { rows: histRows } = await pool.query(
        `SELECT display_name,
                COUNT(*) FILTER (WHERE result = 'win')  as wins,
                COUNT(*) FILTER (WHERE result = 'loss') as losses,
                COUNT(*) FILTER (WHERE result = 'push') as pushes,
                COUNT(*) as total_picks,
                SUM(spread_value) as spread_total
         FROM historical_picks
         WHERE season NOT IN (SELECT DISTINCT season FROM picks)
         GROUP BY display_name`,
        []
      );

      // Merge by display_name
      const map = {};
      for (const r of liveRows) {
        map[r.display_name] = {
          display_name: r.display_name,
          wins: parseInt(r.wins) || 0,
          losses: parseInt(r.losses) || 0,
          pushes: parseInt(r.pushes) || 0,
          spread_total: 0,
        };
      }
      for (const r of histRows) {
        if (map[r.display_name]) {
          map[r.display_name].wins += parseInt(r.wins) || 0;
          map[r.display_name].losses += parseInt(r.losses) || 0;
          map[r.display_name].pushes += parseInt(r.pushes) || 0;
          map[r.display_name].spread_total += parseFloat(r.spread_total) || 0;
        } else {
          map[r.display_name] = {
            display_name: r.display_name,
            wins: parseInt(r.wins) || 0,
            losses: parseInt(r.losses) || 0,
            pushes: parseInt(r.pushes) || 0,
            spread_total: parseFloat(r.spread_total) || 0,
          };
        }
      }

      // Add the differential from settled live picks (every such user is already
      // in the map via liveRows' LEFT JOIN on users).
      const liveSpreadByName = await liveSpreadTotals({ keyExpr: 'u.username', joinUsers: true });
      for (const [name, total] of Object.entries(liveSpreadByName)) {
        if (map[name]) map[name].spread_total += total;
      }

      leaderboard = Object.values(map)
        .filter(e => e.wins + e.losses + e.pushes > 0)
        .map(e => ({ ...e, spread_total: round1(e.spread_total), streak: null, pending: 0 }))
        .sort(byStandingsWinsSpread);

    } else if (await isImportedSeason(parseInt(seasonParam), CURRENT_SEASON)) {
      // Season from before the app: imported rows only
      const { rows } = await pool.query(
        `SELECT display_name, MAX(user_id) as id,
                COUNT(*) FILTER (WHERE result = 'win')  as wins,
                COUNT(*) FILTER (WHERE result = 'loss') as losses,
                COUNT(*) FILTER (WHERE result = 'push') as pushes,
                0 as pending,
                SUM(spread_value) as spread_total
         FROM historical_picks
         WHERE season = $1
         GROUP BY display_name`,
        [parseInt(seasonParam)]
      );
      const { rows: weekRows } = await pool.query(
        'SELECT display_name AS name, week_number AS week FROM historical_picks WHERE season = $1',
        [parseInt(seasonParam)]
      );
      const missed = missedWeeks(weekRows.map(r => ({ ...r, settled: true })));
      leaderboard = rows.map(r => ({
        ...r,
        wins: parseInt(r.wins) || 0,
        losses: parseInt(r.losses) || 0,
        pushes: parseInt(r.pushes) || 0,
        pending: 0,
        spread_total: round1(parseFloat(r.spread_total) || 0),
        streak: null,
        missed: missed[r.display_name] ?? 0,
      })).sort(standingsComparator(parseInt(seasonParam)));

    } else {
      // Played in the app: the current season, or a past one (live picks are read for any season)
      const season = parseInt(seasonParam);
      const { rows } = await pool.query(
        `SELECT
           u.id, u.username as display_name,
           COUNT(p.id) FILTER (WHERE p.result = 'win')    as wins,
           COUNT(p.id) FILTER (WHERE p.result = 'loss')   as losses,
           COUNT(p.id) FILTER (WHERE p.result = 'push')   as pushes,
           COUNT(p.id) FILTER (WHERE p.result = 'pending') as pending,
           COUNT(p.id) as total_picks
         FROM users u
         LEFT JOIN picks p ON p.user_id = u.id AND p.season = $1
         GROUP BY u.id, u.username`,
        [season]
      );

      const { rows: allPicks } = await pool.query(
        `SELECT user_id, result FROM picks
         WHERE result IN ('win', 'loss', 'push')
         ORDER BY user_id, season DESC, week_number DESC`
      );
      const picksByUser = {};
      for (const p of allPicks) {
        if (!picksByUser[p.user_id]) picksByUser[p.user_id] = [];
        picksByUser[p.user_id].push(p.result);
      }

      const spreadByUser = await liveSpreadTotals({
        keyExpr: 'p.user_id',
        whereSql: 'AND p.season = $1',
        params: [season],
      });

      const { rows: weekRows } = await pool.query(
        `SELECT u.username AS name, p.week_number AS week, p.result
         FROM picks p JOIN users u ON u.id = p.user_id WHERE p.season = $1`,
        [season]
      );
      const missed = missedWeeks(weekRows.map(r => ({ name: r.name, week: r.week, settled: r.result !== 'pending' })));

      leaderboard = rows.map(row => ({
        ...row,
        wins: parseInt(row.wins) || 0,
        losses: parseInt(row.losses) || 0,
        pushes: parseInt(row.pushes) || 0,
        pending: parseInt(row.pending) || 0,
        spread_total: spreadByUser[row.id] !== undefined ? round1(spreadByUser[row.id]) : null,
        streak: computeStreak(picksByUser[row.id] || []),
        missed: missed[row.display_name] ?? 0,
      })).sort(standingsComparator(season));
    }

    const ranking = isAllTime ? 'wins-spread' : rankingFor(parseInt(seasonParam));
    res.json({ leaderboard, season: seasonParam, ranking });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

function computeStreak(results) {
  if (results.length === 0) return null;
  const type = results[0];
  let count = 0;
  for (const r of results) {
    if (r === type) count++;
    else break;
  }
  if (count < 2) return null;
  return { type, count };
}

// GET /api/leaderboard/history?season=
router.get('/history', requireAuth, async (req, res) => {
  try {
    const seasonParam = req.query.season || CURRENT_SEASON;
    const season = parseInt(seasonParam);

    // One query for the whole season, bucketed by week (newest first).
    const byWeek = (rows) => {
      const weeks = new Map();
      for (const r of rows) {
        if (!weeks.has(r.week_number)) weeks.set(r.week_number, []);
        weeks.get(r.week_number).push(r);
      }
      return [...weeks.entries()];
    };

    if (await isImportedSeason(season, CURRENT_SEASON)) {
      // Imported season: return simplified weeks from historical_picks
      const { rows } = await pool.query(
        `SELECT hp.week_number, hp.display_name, hp.result, hp.spread_value, hp.picked_team, hp.canonical_team,
                g.home_team, g.away_team, g.home_abbr, g.away_abbr,
                g.home_score, g.away_score, g.home_spread, g.status as game_status
         FROM historical_picks hp
         LEFT JOIN games g ON hp.game_id = g.id
         WHERE hp.season = $1
         ORDER BY hp.week_number DESC, hp.display_name`,
        [season]
      );

      const history = byWeek(rows).map(([week_number, picks]) => {
        // historical spread_value is the cover margin, same scale as live
        for (const p of picks) {
          p.margin = p.spread_value;
          delete p.week_number; // only needed for bucketing; the week is on the parent
        }
        applyWeekBadges(picks);
        const wins = picks.filter(p => p.result === 'win').length;
        const losses = picks.filter(p => p.result === 'loss').length;
        const parlayResult = losses > 0 ? 'loss' : wins === picks.length ? 'win' : 'push';

        return { week_number, season, picks, parlay_result: parlayResult, is_historical: true };
      });

      return res.json({ history });
    }

    // Current season
    const { rows } = await pool.query(
      `SELECT p.*, u.username as display_name,
              g.home_team, g.away_team, g.home_score, g.away_score, g.home_spread, g.total,
              g.status as game_status
       FROM picks p
       JOIN users u ON p.user_id = u.id
       JOIN games g ON p.game_id = g.id
       WHERE p.season = $1
       ORDER BY p.week_number DESC, u.username`,
      [season]
    );
    for (const pick of rows) {
      pick.current_line = currentLine(pick, pick);
      pick.margin = coverMargin(pick, pick);
    }

    const history = byWeek(rows).map(([week_number, picks]) => {
      applyWeekBadges(picks);
      // A voided leg (canceled game) is out of the parlay.
      const legs = picks.filter(p => p.result !== 'void');
      const settled = legs.filter(p => p.result !== 'pending');
      const wins = legs.filter(p => p.result === 'win').length;
      const parlayResult =
        legs.length === 0 ? 'void'
        : settled.length === 0 ? 'pending'
        : legs.some(p => p.result === 'loss') ? 'loss'
        : settled.length < legs.length ? 'pending'
        : wins === legs.length ? 'win'
        : 'push';

      return { week_number, season, picks, parlay_result: parlayResult, is_historical: false };
    });

    res.json({ history });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/leaderboard/seasons — available season years
router.get('/seasons', requireAuth, async (req, res) => {
  try {
    const { rows: liveSeasons } = await pool.query(
      'SELECT DISTINCT season FROM picks ORDER BY season DESC', []
    );
    const { rows: histSeasons } = await pool.query(
      'SELECT DISTINCT season FROM historical_picks ORDER BY season DESC', []
    );
    const all = new Set([
      ...liveSeasons.map(r => r.season),
      ...histSeasons.map(r => r.season),
    ]);
    const seasons = [...all].sort((a, b) => b - a);
    res.json({ seasons });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;

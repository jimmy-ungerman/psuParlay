import { Router } from 'express';
import pool from '../db/index.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { freezeChampion, getClosure, getSeasonRecap } from '../services/seasonRecap.js';
import { closeCheck } from '../services/closeCheck.js';

const router = Router();

function parseSeason(req, res, next) {
  const season = parseInt(req.params.season);
  if (!Number.isInteger(season) || season < 2000 || season > 2100) {
    return res.status(400).json({ error: 'Invalid season' });
  }
  req.season = season;
  next();
}

// GET /api/seasons/:season/status — whether the season is closed, and who won it
router.get('/:season/status', requireAuth, parseSeason, async (req, res) => {
  try {
    const closure = await getClosure(req.season);
    if (!closure) return res.json({ season: req.season, closed: false });
    const champion = closure.champion ?? (await getSeasonRecap(req.season)).champion;
    res.json({ season: req.season, closed: true, closedAt: closure.closedAt, champion });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/seasons/:season/recap — the year-in-review. Everyone sees it once
// the season is closed; admins can preview it beforehand.
router.get('/:season/recap', requireAuth, parseSeason, async (req, res) => {
  try {
    const closure = await getClosure(req.season);
    if (!closure && !req.user.isAdmin) return res.status(404).json({ error: 'Season is not closed yet' });
    const recap = await getSeasonRecap(req.season);
    res.json({ ...recap, closed: !!closure, closedAt: closure?.closedAt ?? null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/seasons/:season/close-check — what to look at before closing a season:
// results that don't match their games, unfinished picks, picks added after a lock.
// Read-only and advisory; nothing here blocks closing.
router.get('/:season/close-check', requireAdmin, parseSeason, async (req, res) => {
  try {
    res.json(await closeCheck(req.season));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/seasons/:season/close — crown the leader and stop new picks.
// Refuses while picks are still unsettled unless `force` is passed.
router.post('/:season/close', requireAdmin, parseSeason, async (req, res) => {
  try {
    if (await getClosure(req.season)) return res.status(409).json({ error: 'Season is already closed' });

    const { rows } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE result = 'pending') AS pending,
              COUNT(*) FILTER (WHERE result IN ('win', 'loss', 'push')) AS settled
       FROM picks WHERE season = $1`,
      [req.season]
    );
    const pending = parseInt(rows[0].pending) || 0;
    const settled = parseInt(rows[0].settled) || 0;
    if (settled === 0 && !(await getSeasonRecap(req.season)).champion) {
      return res.status(400).json({ error: 'No settled picks for this season' });
    }
    if (pending > 0 && req.body?.force !== true) {
      return res.status(409).json({ error: `${pending} pick${pending === 1 ? ' is' : 's are'} still unsettled`, pending });
    }

    await pool.query(
      'INSERT INTO season_closures (season, closed_by) VALUES ($1, $2)',
      [req.season, req.user.userId]
    );
    const champion = await freezeChampion(req.season);
    res.status(201).json({ season: req.season, closed: true, closedAt: (await getClosure(req.season)).closedAt, champion });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/seasons/:season/close — reopen (e.g. closed too early)
router.delete('/:season/close', requireAdmin, parseSeason, async (req, res) => {
  try {
    await pool.query('DELETE FROM season_closures WHERE season = $1', [req.season]);
    res.json({ season: req.season, closed: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;

import pool from '../db/index.js';
import { calculateResult, currentLine, getPickDeadline } from './results.js';

// A season played in the app has rows in `picks`; an imported one only in historical_picks.
async function seasonHasLivePicks(season) {
  const { rows } = await pool.query('SELECT 1 AS found FROM picks WHERE season = $1 LIMIT 1', [season]);
  return rows.length > 0;
}

const signed = (n) => (n > 0 ? `+${n}` : `${n}`);

function pickLabel(p) {
  if (p.picked_team === 'over' || p.picked_team === 'under') {
    return `${p.picked_team === 'over' ? 'Over' : 'Under'} ${p.total ?? '?'}`;
  }
  const line = currentLine(p, p);
  return `${p.picked_team === 'home' ? p.home_team : p.away_team}${line == null ? '' : ` ${signed(line)}`}`;
}

// Things worth knowing before a season is closed out and a champion is crowned.
// Errors are results that don't match the games; warnings are unfinished business;
// notes are things that are fine but worth seeing (e.g. a pick added after the lock).
// Nothing here blocks closing — it's for the admin to read first.
export async function closeCheck(season) {
  const live = await seasonHasLivePicks(season);
  const result = live ? await checkLive(season) : await checkImported(season);
  const findings = result.findings.filter(f => f.items.length > 0);
  const count = (level) => findings.filter(f => f.level === level).reduce((n, f) => n + f.items.length, 0);
  return {
    season, source: live ? 'live' : 'imported', picks: result.picks, weeks: result.weeks,
    findings,
    summary: { errors: count('error'), warnings: count('warn'), notes: count('note') },
  };
}

async function checkLive(season) {
  const { rows } = await pool.query(
    `SELECT p.id, u.username, p.week_number, p.picked_team, p.result, p.created_at, p.added_by,
            g.home_team, g.away_team, g.home_score, g.away_score, g.home_spread, g.total, g.status, g.commence_time
     FROM picks p
     JOIN users u ON u.id = p.user_id
     JOIN games g ON g.id = p.game_id
     WHERE p.season = $1
     ORDER BY p.week_number, u.username`,
    [season]
  );

  const f = {
    grade_mismatch: { level: 'error', code: 'grade_mismatch', text: "The stored result differs from a regrade against the game's line", items: [] },
    pending_on_final: { level: 'error', code: 'pending_on_final', text: 'Still pending on a game that is final (it never graded)', items: [] },
    not_final: { level: 'error', code: 'not_final', text: 'Graded, but the game is not final', items: [] },
    no_line: { level: 'error', code: 'no_line', text: 'The game is final but has no line to grade against', items: [] },
    pending: { level: 'warn', code: 'pending', text: 'Still unsettled: the game has not been played', items: [] },
    after_lock: { level: 'note', code: 'after_lock', text: 'Created after the game locked (late or backfilled)', items: [] },
  };

  for (const p of rows) {
    const item = { id: p.id, who: p.username, week: p.week_number, pick: pickLabel(p) };
    const final = p.status === 'complete';
    const expected = final ? calculateResult(p, p) : null;

    if (p.result === 'void') {
      // A canceled game's pick is out of the record; nothing to regrade.
    } else if (p.result === 'pending') {
      if (final && expected !== 'pending') f.pending_on_final.items.push({ ...item, expected });
      else if (final) f.no_line.items.push(item);
      else f.pending.items.push(item);
    } else if (!final) {
      f.not_final.items.push({ ...item, stored: p.result });
    } else if (expected === 'pending') {
      f.no_line.items.push({ ...item, stored: p.result });
    } else if (expected !== p.result) {
      f.grade_mismatch.items.push({ ...item, stored: p.result, expected });
    }

    const lock = getPickDeadline(p.commence_time);
    if (lock && new Date(`${p.created_at.replace(' ', 'T')}Z`) >= lock) {
      f.after_lock.items.push({ ...item, created_at: p.created_at, by_admin_tool: p.added_by != null });
    }
  }

  return { picks: rows.length, weeks: new Set(rows.map(r => r.week_number)).size, findings: Object.values(f) };
}

// Imported seasons only keep a result and its margin, so the one check possible
// is that they agree: a win has a positive margin, a loss a negative one.
async function checkImported(season) {
  const { rows } = await pool.query(
    'SELECT id, display_name, week_number, picked_team, result, spread_value FROM historical_picks WHERE season = $1 ORDER BY week_number, display_name',
    [season]
  );
  const mismatch = { level: 'error', code: 'grade_mismatch', text: "The stored result contradicts its margin", items: [] };
  for (const r of rows) {
    const expected = r.spread_value > 0 ? 'win' : r.spread_value < 0 ? 'loss' : 'push';
    if (expected !== r.result) {
      mismatch.items.push({ id: r.id, who: r.display_name, week: r.week_number, pick: r.picked_team, stored: r.result, expected });
    }
  }
  return { picks: rows.length, weeks: new Set(rows.map(r => r.week_number)).size, findings: [mismatch] };
}

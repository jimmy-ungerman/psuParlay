import pool from '../db/index.js';
import { coverMargin, currentLine } from './results.js';
import { standingsComparator, round1 } from './standings.js';

const fmtLine = (n) => (n > 0 ? `+${n}` : `${n}`);

// Settled picks for a season, normalized to one shape whether they live in
// `picks` (the live season) or `historical_picks` (imported seasons). Live-first:
// a season with live rows is read from there. `margin` is the signed cover
// margin on the same scale as historical_picks.spread_value; `line` is the
// number from the pick's side (null when unknown, e.g. historical rows).
export async function loadSeasonPicks(season) {
  const { rows: live } = await pool.query(
    `SELECT p.user_id, u.username AS display_name, p.week_number, p.result, p.picked_team,
            g.home_team, g.away_team, g.home_score, g.away_score, g.home_spread, g.total
     FROM picks p
     JOIN users u ON u.id = p.user_id
     JOIN games g ON g.id = p.game_id
     WHERE p.season = $1 AND p.result IN ('win', 'loss', 'push')
     ORDER BY p.week_number`,
    [season]
  );
  if (live.length > 0) return live.map(normalizeLive);

  const { rows: hist } = await pool.query(
    `SELECT hp.user_id, hp.display_name, hp.week_number, hp.result, hp.spread_value,
            hp.picked_team, hp.canonical_team,
            g.home_team, g.away_team, g.home_score, g.away_score
     FROM historical_picks hp
     LEFT JOIN games g ON g.id = hp.game_id
     WHERE hp.season = $1
     ORDER BY hp.week_number`,
    [season]
  );
  return hist.map(normalizeHistorical);
}

function normalizeLive(r) {
  const margin = coverMargin(r, r);
  const line = currentLine(r, r);
  const isTotal = r.picked_team === 'over' || r.picked_team === 'under';
  const team = r.picked_team === 'home' ? r.home_team : r.away_team;
  const matchup = `${r.away_team} @ ${r.home_team}`;
  return {
    user_id: r.user_id,
    display_name: r.display_name,
    week: r.week_number,
    result: r.result,
    margin,
    line: isTotal ? null : line,
    team: isTotal ? null : team,
    label: isTotal
      ? `${r.picked_team === 'over' ? 'Over' : 'Under'} ${line ?? ''}`.trim()
      : `${team}${line === null ? '' : ` ${fmtLine(line)}`}`,
    matchup,
  };
}

function normalizeHistorical(r) {
  const team = r.canonical_team || r.picked_team;
  return {
    user_id: r.user_id,
    display_name: r.display_name,
    week: r.week_number,
    result: r.result,
    margin: r.spread_value,
    line: null,
    team,
    label: r.picked_team || team,
    matchup: r.home_team ? `${r.away_team} @ ${r.home_team}` : null,
  };
}

export function buildStandings(picks, season) {
  const byName = new Map();
  for (const p of picks) {
    if (!byName.has(p.display_name)) {
      byName.set(p.display_name, {
        id: p.user_id, display_name: p.display_name,
        wins: 0, losses: 0, pushes: 0, spread_total: 0,
      });
    }
    const e = byName.get(p.display_name);
    if (p.result === 'win') e.wins++;
    else if (p.result === 'loss') e.losses++;
    else e.pushes++;
    if (p.margin !== null && p.margin !== undefined) e.spread_total += p.margin;
  }
  return [...byName.values()]
    .map(e => ({ ...e, spread_total: round1(e.spread_total) }))
    .sort(standingsComparator(season))
    .map((e, i) => {
      const decided = e.wins + e.losses;
      return { ...e, rank: i + 1, pct: decided > 0 ? Math.round((e.wins / decided) * 100) : 0 };
    });
}

// A week's parlay result, same rule the History tab uses.
function parlayResult(picks) {
  const wins = picks.filter(p => p.result === 'win').length;
  if (picks.some(p => p.result === 'loss')) return 'loss';
  return wins === picks.length ? 'win' : 'push';
}

function groupByWeek(picks) {
  const weeks = new Map();
  for (const p of picks) {
    if (!weeks.has(p.week)) weeks.set(p.week, []);
    weeks.get(p.week).push(p);
  }
  return weeks;
}

function longestRun(picks, result) {
  let best = { count: 0, from: null, to: null };
  let cur = { count: 0, from: null, to: null };
  for (const p of picks) {
    if (p.result === result) {
      cur = cur.count === 0 ? { count: 1, from: p.week, to: p.week } : { count: cur.count + 1, from: cur.from, to: p.week };
      if (cur.count > best.count) best = cur;
    } else {
      cur = { count: 0, from: null, to: null };
    }
  }
  return best;
}

function groupStats(picks) {
  const weeks = [...groupByWeek(picks).entries()].sort((a, b) => a[0] - b[0]);
  const results = weeks.map(([, wp]) => parlayResult(wp));
  const wins = picks.filter(p => p.result === 'win').length;
  const losses = picks.filter(p => p.result === 'loss').length;

  let cashStreak = 0, run = 0;
  for (const r of results) {
    run = r === 'win' ? run + 1 : 0;
    cashStreak = Math.max(cashStreak, run);
  }
  return {
    weeks: weeks.length,
    cashed: results.filter(r => r === 'win').length,
    busted: results.filter(r => r === 'loss').length,
    pushed: results.filter(r => r === 'push').length,
    longestCashStreak: cashStreak,
    picks: picks.length,
    wins, losses,
    pushes: picks.length - wins - losses,
    coverPct: wins + losses > 0 ? Math.round((wins / (wins + losses)) * 100) : 0,
  };
}

// Pick the player(s) with the top score. Ties share the award; a score under
// `min` awards nothing, so a superlative never crowns a non-event.
function topPlayers(scores, { min = 1, lowest = false } = {}) {
  const entries = [...scores.entries()].filter(([, v]) => v !== null && v !== undefined);
  if (entries.length === 0) return null;
  const best = entries.reduce((a, [, v]) => (lowest ? Math.min(a, v) : Math.max(a, v)), lowest ? Infinity : -Infinity);
  if (lowest ? best > min : best < min) return null;
  return { value: best, names: entries.filter(([, v]) => v === best).map(([n]) => n) };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function buildSuperlatives(picks) {
  const out = [];
  const byPlayer = new Map();
  for (const p of picks) {
    if (!byPlayer.has(p.display_name)) byPlayer.set(p.display_name, []);
    byPlayer.get(p.display_name).push(p);
  }
  const weeks = groupByWeek(picks);
  const withMargin = picks.filter(p => p.margin !== null && p.margin !== undefined);

  // Longest win / loss streaks (by pick order, so a skipped week doesn't break one).
  for (const [result, key, title, blurb] of [
    ['win', 'hot-hand', 'Hot Hand', 'Longest streak of covers'],
    ['loss', 'cold-snap', 'Cold Snap', 'Longest streak of misses'],
  ]) {
    const runs = new Map();
    const detail = new Map();
    for (const [name, list] of byPlayer) {
      const run = longestRun(list, result);
      runs.set(name, run.count);
      detail.set(name, run);
    }
    const top = topPlayers(runs, { min: 3 });
    if (top) {
      const run = detail.get(top.names[0]);
      out.push({
        key, title, blurb, players: top.names,
        stat: `${top.value} in a row`,
        detail: run.from === run.to ? `Week ${run.from}` : `Weeks ${run.from}–${run.to}`,
      });
    }
  }

  // Parlay killer: the lone loser in an otherwise-live week.
  const kills = new Map([...byPlayer.keys()].map(n => [n, 0]));
  for (const wp of weeks.values()) {
    const losers = wp.filter(p => p.result === 'loss');
    if (losers.length === 1) kills.set(losers[0].display_name, kills.get(losers[0].display_name) + 1);
  }
  const killer = topPlayers(kills, { min: 2 });
  if (killer) {
    out.push({
      key: 'parlay-killer', title: 'Parlay Killer', players: killer.names,
      blurb: 'Busted the most parlays single-handedly',
      stat: plural(killer.value, 'solo bust'),
      detail: 'Everyone else covered',
    });
  }

  // Single-pick extremes, from the cover margin.
  const best = withMargin.reduce((a, p) => (!a || p.margin > a.margin ? p : a), null);
  if (best && best.margin > 0) {
    out.push({
      key: 'biggest-cover', title: 'Biggest Cover', players: [best.display_name],
      blurb: 'Beat the number by the most',
      stat: `by ${round1(best.margin)}`,
      detail: `Week ${best.week} · ${best.label}`,
    });
  }
  const worst = withMargin.reduce((a, p) => (!a || p.margin < a.margin ? p : a), null);
  if (worst && worst.margin < 0) {
    out.push({
      key: 'face-plant', title: 'Face Plant', players: [worst.display_name],
      blurb: 'Missed the number by the most',
      stat: `by ${round1(-worst.margin)}`,
      detail: `Week ${worst.week} · ${worst.label}`,
    });
  }
  const closest = withMargin
    .filter(p => p.result === 'loss' && p.margin < 0)
    .reduce((a, p) => (!a || p.margin > a.margin ? p : a), null);
  if (closest && closest.margin < 0 && closest.margin >= -3) {
    out.push({
      key: 'heartbreaker', title: 'Heartbreaker', players: [closest.display_name],
      blurb: 'Closest miss of the year',
      stat: `by ${round1(-closest.margin)}`,
      detail: `Week ${closest.week} · ${closest.label}`,
    });
  }

  // Underdog glory: biggest line carried to a win.
  const upset = picks
    .filter(p => p.result === 'win' && p.line !== null && p.line >= 7)
    .reduce((a, p) => (!a || p.line > a.line ? p : a), null);
  if (upset) {
    out.push({
      key: 'upset-special', title: 'Upset Special', players: [upset.display_name],
      blurb: 'Cashed the biggest underdog',
      stat: fmtLine(upset.line),
      detail: `Week ${upset.week} · ${upset.team}`,
    });
  }

  // Dog lover / chalk muncher: who leaned on underdogs vs. favorites.
  for (const [key, title, blurb, test] of [
    ['dog-lover', 'Dog Lover', 'Took the most underdogs', l => l > 0],
    ['chalk-muncher', 'Chalk Muncher', 'Laid the most points with favorites', l => l < 0],
  ]) {
    const counts = new Map();
    const record = new Map();
    for (const [name, list] of byPlayer) {
      const mine = list.filter(p => p.line !== null && test(p.line));
      counts.set(name, mine.length);
      record.set(name, `${mine.filter(p => p.result === 'win').length}–${mine.filter(p => p.result === 'loss').length}`);
    }
    const top = topPlayers(counts, { min: 3 });
    if (top) {
      out.push({
        key, title, blurb, players: top.names,
        stat: plural(top.value, 'pick'),
        detail: top.names.length === 1 ? `${record.get(top.names[0])} on them` : '',
      });
    }
  }

  // Penn State loyalty — it's in the name.
  const psu = new Map();
  const psuRecord = new Map();
  for (const [name, list] of byPlayer) {
    const mine = list.filter(p => /penn state/i.test(p.team || ''));
    psu.set(name, mine.length);
    psuRecord.set(name, `${mine.filter(p => p.result === 'win').length}–${mine.filter(p => p.result === 'loss').length}`);
  }
  const psuTop = topPlayers(psu, { min: 2 });
  if (psuTop) {
    out.push({
      key: 'psu-loyalist', title: 'Penn State Loyalist', players: psuTop.names,
      blurb: 'Picked the Nittany Lions most',
      stat: plural(psuTop.value, 'time'),
      detail: psuTop.names.length === 1 ? `${psuRecord.get(psuTop.names[0])} on Penn State` : '',
    });
  }

  // Iron man: picked every week. Skipped when everybody did — not a superlative then.
  if (weeks.size >= 3) {
    const everyWeek = [...byPlayer.entries()]
      .filter(([, list]) => new Set(list.map(p => p.week)).size === weeks.size)
      .map(([name]) => name);
    if (everyWeek.length > 0 && everyWeek.length < byPlayer.size) {
      out.push({
        key: 'iron-man', title: 'Iron Man', players: everyWeek,
        blurb: 'Never missed a week',
        stat: `${weeks.size} for ${weeks.size}`,
        detail: '',
      });
    }
  }

  return out;
}

export function buildRecap(picks, season) {
  const standings = buildStandings(picks, season);
  const bestOf = (name, dir) => {
    const mine = picks.filter(p => p.display_name === name && p.margin !== null && p.margin !== undefined);
    const pick = mine.reduce((a, p) => (!a || (dir > 0 ? p.margin > a.margin : p.margin < a.margin) ? p : a), null);
    return pick ? { week: pick.week, label: pick.label, margin: round1(pick.margin), result: pick.result } : null;
  };
  return {
    season,
    champion: standings[0] || null,
    standings: standings.map(s => ({ ...s, best: bestOf(s.display_name, 1), worst: bestOf(s.display_name, -1) })),
    group: groupStats(picks),
    superlatives: buildSuperlatives(picks),
  };
}

// The recap for a season. Once a season is closed its champion is the one frozen
// at close (see freezeChampion); the standings list still reflects the picks.
export async function getSeasonRecap(season) {
  const recap = buildRecap(await loadSeasonPicks(season), season);
  const closure = await getClosure(season);
  if (closure?.champion) recap.champion = closure.champion;
  return recap;
}

// The closure row, with closed_at normalized to ISO (SQLite stores UTC without a
// zone) and the frozen champion parsed. `champion` is null for a season closed
// before champions were stored (backfilled at startup).
export async function getClosure(season) {
  const { rows } = await pool.query('SELECT season, closed_at, champion FROM season_closures WHERE season = $1', [season]);
  if (rows.length === 0) return null;
  return {
    season,
    closedAt: `${rows[0].closed_at.replace(' ', 'T')}Z`,
    champion: rows[0].champion ? JSON.parse(rows[0].champion) : null,
  };
}

// Store the champion as of now, under the season's own ranking rule.
export async function freezeChampion(season) {
  const champion = buildRecap(await loadSeasonPicks(season), season).champion;
  await pool.query('UPDATE season_closures SET champion = $1 WHERE season = $2', [champion ? JSON.stringify(champion) : null, season]);
  return champion;
}

// Startup: freeze any closed season that predates stored champions, exactly as
// it stands today.
export async function backfillClosedChampions() {
  const { rows } = await pool.query('SELECT season FROM season_closures WHERE champion IS NULL');
  for (const { season } of rows) {
    const champion = await freezeChampion(season);
    if (champion) console.log(`Froze the ${season} champion: ${champion.display_name}`);
  }
}

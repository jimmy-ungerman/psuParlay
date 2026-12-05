export const round1 = (n) => Math.round(n * 10) / 10;

// Players with no settled picks always sit at the bottom, whatever the rule.
const played = (e) => e.wins + e.losses + e.pushes > 0;
const spread = (e) => (e.spread_total == null ? -Infinity : e.spread_total);
const tail = (a, b) => ((b.pushes || 0) - (a.pushes || 0)) || a.display_name.localeCompare(b.display_name);

// Original ranking (seasons through 2026): most wins, then FEWEST LOSSES, then
// best point differential (cumulative cover margin vs the number), then pushes.
// "Fewest losses" quietly rewards skipping weeks — a week you don't pick can't
// be a loss — which is why newer seasons don't use it.
export function byStandingsLegacy(a, b) {
  if (played(a) !== played(b)) return played(a) ? -1 : 1;
  return (b.wins - a.wins)
    || (a.losses - b.losses)
    || (spread(b) - spread(a) || 0)
    || tail(a, b);
}

// From 2027: most wins, then best point differential, then pushes. Everyone has
// the same weeks to win, so a skipped week simply costs you the chance to win it.
export function byStandingsWinsSpread(a, b) {
  if (played(a) !== played(b)) return played(a) ? -1 : 1;
  return (b.wins - a.wins)
    || (spread(b) - spread(a) || 0)
    || tail(a, b);
}

export const WINS_SPREAD_FROM_SEASON = 2027;

// The ranking rule is tied to the season so a rule change never rewrites the
// standings (or champion) of a season that's already been played.
export function standingsComparator(season) {
  return season >= WINS_SPREAD_FROM_SEASON ? byStandingsWinsSpread : byStandingsLegacy;
}

// Which rule a season uses, for the UI's footnote.
export function rankingFor(season) {
  return season >= WINS_SPREAD_FROM_SEASON ? 'wins-spread' : 'wins-losses-spread';
}

// Weeks each player skipped. Rows are { name, week, settled }, one per pick.
// A week only counts once it's finished (no pick in it is still pending), and
// only from the player's first pick onward, so someone who joined mid-season
// isn't charged for the weeks before they started.
export function missedWeeks(rows) {
  const byWeek = new Map();
  const first = {};
  for (const { name, week, settled } of rows) {
    if (!byWeek.has(week)) byWeek.set(week, { picked: new Set(), done: true });
    const w = byWeek.get(week);
    w.picked.add(name);
    if (!settled) w.done = false;
    if (first[name] === undefined || week < first[name]) first[name] = week;
  }
  const missed = Object.fromEntries(Object.keys(first).map(n => [n, 0]));
  for (const [week, { picked, done }] of byWeek) {
    if (!done) continue;
    for (const name of Object.keys(first)) {
      if (week > first[name] && !picked.has(name)) missed[name]++;
    }
  }
  return missed;
}

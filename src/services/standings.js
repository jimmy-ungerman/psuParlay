export const round1 = (n) => Math.round(n * 10) / 10;

// Standings order: players with no settled picks always sit at the bottom;
// above that, most wins, then fewest losses, then best point differential
// (cumulative cover margin vs the number), then most pushes.
export function byStandings(a, b) {
  const played = (e) => e.wins + e.losses + e.pushes > 0;
  if (played(a) !== played(b)) return played(a) ? -1 : 1;

  const spread = (e) => (e.spread_total == null ? -Infinity : e.spread_total);
  return (b.wins - a.wins)
    || (a.losses - b.losses)
    || (spread(b) - spread(a) || 0)
    || ((b.pushes || 0) - (a.pushes || 0))
    || a.display_name.localeCompare(b.display_name);
}

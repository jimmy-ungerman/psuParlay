// Weekly badges for a week's picks: 'mvp' for the biggest cover, 'miss' for the
// biggest miss. Needs `result` and `margin` on each pick (cover margin, > 0
// covered / < 0 missed; null when there's no line or score). Only awarded once
// the whole week is settled and at least two people picked, so a badge never
// moves as results come in. Ties share the badge.
export function weekBadges(picks) {
  const badges = picks.map(() => null);
  // A voided pick (canceled game) is out of the week, even if the game had a partial score.
  const legs = picks.filter(p => p.result !== 'void');
  if (legs.length < 2 || legs.some(p => p.result === 'pending')) return badges;

  const margins = picks.map(p => (p.result === 'void' || p.margin === null || p.margin === undefined ? null : p.margin));
  const best = Math.max(...margins.filter(m => m !== null && m > 0), -Infinity);
  const worst = Math.min(...margins.filter(m => m !== null && m < 0), Infinity);

  margins.forEach((m, i) => {
    if (m === null) return;
    if (m > 0 && m === best) badges[i] = 'mvp';
    else if (m < 0 && m === worst) badges[i] = 'miss';
  });
  return badges;
}

export function applyWeekBadges(picks) {
  weekBadges(picks).forEach((badge, i) => { picks[i].badge = badge; });
  return picks;
}

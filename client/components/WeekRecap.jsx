// Shown when all picks for a week are settled (no pending results)
export default function WeekRecap({ picks: allPicks, allTimeRecord }) {
  const picks = allPicks?.filter(p => p.result !== 'void'); // canceled game: the leg is out
  if (!picks || picks.length === 0) return null;
  if (picks.some(p => p.result === 'pending')) return null;

  const wins   = picks.filter(p => p.result === 'win').length;
  const losses = picks.filter(p => p.result === 'loss').length;
  const parlayWon = losses === 0 && wins === picks.length;
  const parlayLost = losses > 0;

  // MVP and biggest miss come from the server (same rule as the History badges).
  const pickLabel = (pick) => (
    pick.picked_team === 'over' ? 'Over'
    : pick.picked_team === 'under' ? 'Under'
    : pick.picked_team === 'home' ? pick.home_team : pick.away_team
  );
  const mvp = picks.find(p => p.badge === 'mvp');
  const crusher = picks.find(p => p.badge === 'miss');
  const marginOf = (pick) => Math.round(Math.abs(pick.margin) * 10) / 10;

  const { wins: atW, losses: atL, pushes: atP } = allTimeRecord || {};
  const atRecord = allTimeRecord ? `${atW}–${atL}${atP ? `–${atP}` : ''} all time` : null;

  const tone = parlayWon ? 'banner-info' : parlayLost ? 'banner-error' : 'banner-warn';
  const headline = parlayWon ? 'Parlay cashed' : parlayLost ? 'Parlay busted' : 'Parlay pushed';

  return (
    <div className={`banner ${tone} !p-4`}>
      <div className="flex items-baseline justify-between">
        <p className="font-display font-extrabold text-lg">{headline}</p>
        <p className="font-mono text-[0.66rem] tracking-wide opacity-80">
          {wins}/{picks.length} covered{atRecord ? ` · ${atRecord}` : ''}
        </p>
      </div>

      <div className="flex flex-col gap-1 mt-2 text-sm text-chalk">
        {mvp && (
          <div className="flex items-center gap-2">
            <span className="eyebrow !text-cash">MVP</span>
            <span>
              {mvp.display_name} — {pickLabel(mvp)}
              <span className="text-chalk-faint text-xs ml-1">covered by {marginOf(mvp).toFixed(1)}</span>
            </span>
          </div>
        )}
        {crusher && (
          <div className="flex items-center gap-2">
            <span className="eyebrow !text-bust">Biggest miss</span>
            <span>
              {crusher.display_name} — {pickLabel(crusher)}
              <span className="text-chalk-faint text-xs ml-1">missed by {marginOf(crusher).toFixed(1)}</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

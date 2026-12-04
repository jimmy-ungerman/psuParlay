// What to store for a game, given its current row and ESPN's latest read of it.
//
// ESPN reports a delay, postponement or suspension as its own status, with no
// "in progress but paused" state, so on its own it would look like the game
// hasn't started and the score would be wiped. Instead the game keeps the
// lifecycle status we last saw (a game that had started stays 'in_progress') and
// the delay is carried separately in `statusNote`.
export function nextGameState(game, live) {
  if (!live.statusNote) {
    return { status: live.status, statusNote: null, homeScore: live.homeScore, awayScore: live.awayScore };
  }

  if (game.status === 'in_progress') {
    // Hold the last score. ESPN may omit it, or blank it to 0-0, mid-delay; a
    // score doesn't go backwards, so only take ESPN's if it isn't lower.
    const fresh = live.homeScore != null && live.awayScore != null
      && live.homeScore + live.awayScore >= (game.home_score ?? 0) + (game.away_score ?? 0);
    return {
      status: 'in_progress',
      statusNote: live.statusNote,
      homeScore: fresh ? live.homeScore : game.home_score,
      awayScore: fresh ? live.awayScore : game.away_score,
    };
  }

  // Never seen it start: still scheduled, just labelled. No score (ESPN's "0"
  // for a game that hasn't kicked off would render as a phantom 0-0).
  return { status: 'scheduled', statusNote: live.statusNote, homeScore: null, awayScore: null };
}

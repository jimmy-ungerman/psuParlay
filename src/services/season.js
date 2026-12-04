// The season the app treats as "current". A season runs from August (week 0/1
// kickoff) through the following July, so 2026 stays current until August 2027 —
// bowls, the offseason, and January's new year don't roll it over.
export function currentSeason(now = new Date()) {
  return now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
}

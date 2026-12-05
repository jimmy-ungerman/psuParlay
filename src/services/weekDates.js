// Calendar day in America/New_York for a kickoff, as YYYY-MM-DD. Uses the real
// zone (EDT before the first Sunday of November, EST after), not a fixed offset.
const etDateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
const etDay = (commenceTime) => etDateFormat.format(new Date(commenceTime));

// The college-football "week Saturday" (YYYY-MM-DD, ET) that a kickoff belongs to:
// Thu–Sat map to that Saturday, Sun/Mon map back to the Saturday just before them.
export function weekSaturday(commenceTime) {
  const date = new Date(`${etDay(commenceTime)}T00:00:00Z`);
  const day = date.getUTCDay();
  const offset = day === 0 ? -1 : day === 1 ? -2 : 6 - day;
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

// True when the kickoff falls on a Saturday in real Eastern time (EDT/EST) — the
// only days games can be picked.
const etWeekdayName = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' });
export function isEtSaturday(commenceTime) {
  return etWeekdayName.format(new Date(commenceTime)) === 'Sat';
}

// Calendar day in America/New_York for a kickoff, as YYYY-MM-DD. Uses the real
// zone (EDT before the first Sunday of November, EST after), not a fixed offset.
const etDateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function etDay(commenceTime) {
  return etDateFormat.format(new Date(commenceTime));
}

// Day of the week of that ET date: 0 = Sunday … 6 = Saturday.
export function etWeekday(commenceTime) {
  return new Date(`${etDay(commenceTime)}T00:00:00Z`).getUTCDay();
}

// The college-football "week Saturday" (YYYY-MM-DD, ET) that a kickoff belongs to:
// Thu–Sat map to that Saturday, Sun/Mon map back to the Saturday just before them.
export function weekSaturday(commenceTime) {
  const date = new Date(`${etDay(commenceTime)}T00:00:00Z`);
  const day = date.getUTCDay();
  const offset = day === 0 ? -1 : day === 1 ? -2 : 6 - day;
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

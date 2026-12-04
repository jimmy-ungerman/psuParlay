// The college-football "week Saturday" (YYYY-MM-DD, ET) that a kickoff belongs to:
// Thu–Sat map to that Saturday, Sun/Mon map back to the Saturday just before them.
export function weekSaturday(commenceTime) {
  // ET is UTC-4 (EDT) for the whole Sep–Nov season.
  const et = new Date(new Date(commenceTime).getTime() - 4 * 3600 * 1000);
  const day = et.getUTCDay(); // 0=Sun … 6=Sat
  const offset = day === 0 ? -1 : day === 1 ? -2 : 6 - day;
  et.setUTCDate(et.getUTCDate() + offset);
  return et.toISOString().slice(0, 10);
}

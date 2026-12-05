// Eastern-time day logic, mirroring src/services/weekDates.js (isEtSaturday) and
// src/services/results.js (getPickDeadline). The server decides which games can be
// picked, and when picks lock, in real Eastern time (EDT/EST), so the client has to
// use the same clock — the viewer's own zone only agrees with it for viewers in ET.

const etWeekdayName = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' });

// True when the kickoff falls on a Saturday in Eastern time.
export function isEtSaturday(commenceTime) {
  return etWeekdayName.format(new Date(commenceTime)) === 'Sat';
}

// The pick deadline for a kickoff: 11:30 AM Eastern on its Eastern calendar day.
// Probes UTC-4 (EDT) and UTC-5 (EST) so it holds across the DST change.
export function etPickDeadline(commenceTime) {
  const dateStr = new Date(commenceTime).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const [year, month, day] = dateStr.split('-').map(Number);
  for (const offset of [4, 5]) {
    const candidate = new Date(Date.UTC(year, month - 1, day, 11 + offset, 30));
    const easternHour = parseInt(
      candidate.toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false })
    );
    if (easternHour === 11) return candidate;
  }
  return null;
}

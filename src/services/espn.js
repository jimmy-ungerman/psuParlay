import axios from 'axios';
import { weekSaturday } from './weekDates.js';
import { espnRequests, espnDuration } from './metricsRegistry.js';

export { weekSaturday };

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football';

// Every outbound ESPN call goes through here so request count, errors, and
// latency are recorded where the calls are made (not probed). `endpoint` is the
// ESPN path (scoreboard, summary) and doubles as the `target` metric label (not
// `endpoint`: the ServiceMonitor stamps its own `endpoint` on every series, which would
// push the app's value to `exported_endpoint`).
async function espnGet(endpoint, params) {
  const endTimer = espnDuration.startTimer({ target: endpoint });
  try {
    const res = await axios.get(`${ESPN_BASE}/${endpoint}`, { params, timeout: 10000 });
    espnRequests.inc({ target: endpoint, outcome: 'ok' });
    return res;
  } catch (err) {
    espnRequests.inc({ target: endpoint, outcome: 'error' });
    throw err;
  } finally {
    endTimer();
  }
}

const CONF_NAME_MAP = {
  'Southeastern Conference': 'SEC',
  'Big Ten Conference': 'Big Ten',
  'Big 12 Conference': 'Big 12',
  'Atlantic Coast Conference': 'ACC',
  'Mountain West Conference': 'Mtn West',
  'American Athletic Conference': 'AAC',
  'Mid-American Conference': 'MAC',
  'Sun Belt Conference': 'Sun Belt',
  'Conference USA': 'CUSA',
  'FBS Independents': 'Ind.',
  'Pac-12 Conference': 'Pac-12',
};

function normalizeConference(name) {
  if (!name) return null;
  return CONF_NAME_MAP[name] ?? name;
}

// groups=80 = FBS, limit=300 ensures we get every game in the week rather than
// ESPN's default "top 25-ish" scoreboard slate.
export async function getCurrentWeekGames() {
  const res = await espnGet('scoreboard', { groups: 80, limit: 300 });
  return parseScoreboard(res.data);
}

// The pick week rolls to the next one every Monday at 6 AM ET — ahead of ESPN's
// own scoreboard, which lingers on the just-played week until roughly Tuesday.
// Once we're past that Monday, return next week's slate instead of the current one.
const WEEK_ROLLOVER_HOUR_ET = 6;

export async function getActiveWeekGames() {
  const current = await getCurrentWeekGames();
  if (!pastWeekRollover(current.events)) return current;
  console.log(`Week rollover: past Monday cutoff for wk ${current.week}, advancing to wk ${current.week + 1}`);

  const nextWeek = current.week + 1;
  try {
    const next = await getWeekGames(current.season, nextWeek);
    if (next.events.length > 0) {
      return { season: current.season, week: nextWeek, events: next.events };
    }
  } catch (err) {
    console.error(`Week rollover: ${current.season} wk ${nextWeek} fetch failed:`, err.message);
  }
  return current;
}

// True once `now` is past 6 AM ET on the Monday after this slate's Saturday.
export function pastWeekRollover(events, now = Date.now()) {
  const sat = slateSaturday(events);
  if (!sat) return false;
  const monday = addDays(sat, 2);
  return now >= etCutoff(monday, WEEK_ROLLOVER_HOUR_ET);
}

// The Saturday most of a week's games belong to (most common; latest on a tie).
function slateSaturday(events) {
  if (!events?.length) return null;
  const counts = {};
  for (const e of events) {
    const s = weekSaturday(e.commenceTime);
    counts[s] = (counts[s] || 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0][0];
}

function addDays(dateStr, n) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

// Epoch ms for `YYYY-MM-DD` at `hour`:00 America/New_York (DST-aware).
function etCutoff(dateStr, hour) {
  const [y, m, d] = dateStr.split('-').map(Number);
  for (const tzOffset of [4, 5]) { // EDT, then EST
    const candidate = new Date(Date.UTC(y, m - 1, d, hour + tzOffset, 0));
    const etHour = parseInt(
      candidate.toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false })
    );
    if (etHour === hour) return candidate.getTime();
  }
  return Date.UTC(y, m - 1, d, hour + 4, 0);
}

export async function getWeekGames(season, week) {
  const res = await espnGet('scoreboard', { dates: season, week, seasontype: 2, groups: 80, limit: 300 });
  return parseScoreboard(res.data);
}

// Pull scores for the given espn ids. `weeks` is a list of { season, week } to
// query — needed because ESPN's default scoreboard only covers a rolling window,
// so games that kicked off on Sunday/Monday (or last week) drop off it and never
// get their final score. Falls back to the current scoreboard if no weeks given.
export async function fetchLiveScores(espnIds, weeks = []) {
  const ids = new Set(espnIds);
  const boards = weeks.length > 0
    ? weeks.map(w => getWeekGames(w.season, w.week).then(d => d.events).catch(err => {
        console.error(`ESPN score fetch failed (${w.season} wk ${w.week}):`, err.message);
        return [];
      }))
    : [getCurrentWeekGames().then(d => d.events).catch(err => {
        console.error('ESPN score fetch failed:', err.message);
        return [];
      })];

  const byId = new Map();
  for (const events of await Promise.all(boards)) {
    for (const event of events) {
      if (ids.has(event.espnId)) byId.set(event.espnId, event);
    }
  }
  return [...byId.values()];
}

// One game by ESPN id, from the summary endpoint. Unlike a week's scoreboard it finds
// the game wherever ESPN has it now, so a game that was moved to a later week (or has
// no week yet) is still reachable. The summary's header carries the same competition
// fields the scoreboard does (status, competitors with scores, conference group), so it
// goes through the same parser; it just has no rankings, which the score job doesn't use.
export async function getEventById(espnId) {
  const res = await espnGet('summary', { event: espnId });
  const header = res.data?.header;
  const comp = header?.competitions?.[0];
  if (!header?.id || !comp) return null;
  return parseEvent({ id: String(header.id), date: comp.date, competitions: header.competitions });
}

// Scores for games looked up one at a time (see getEventById). A failed lookup is
// logged and skipped, like a failed week board, so one bad id can't sink the rest.
export async function fetchLiveEvents(espnIds) {
  const events = await Promise.all(espnIds.map(id => getEventById(id).catch(err => {
    console.error(`ESPN event fetch failed (${id}):`, err.message);
    return null;
  })));
  return events.filter(Boolean);
}

function parseScoreboard(data) {
  const season = data.season?.year || new Date().getFullYear();
  const week = data.week?.number || 1;
  const events = (data.events || []).map(parseEvent);
  return { season, week, events };
}

// ESPN's curatedRank tracks the AP Poll all season (verified: doesn't switch to CFP
// committee rankings once those start in November - checked a week where the two
// disagreed on team order and curatedRank followed AP). 99 is the "unranked" sentinel.
function parseRank(competitor) {
  const rank = competitor?.curatedRank?.current;
  return rank && rank !== 99 ? rank : null;
}

export function parseEvent(event) {
  const comp = event.competitions?.[0];
  const home = comp?.competitors?.find(c => c.homeAway === 'home');
  const away = comp?.competitors?.find(c => c.homeAway === 'away');
  const { status, note } = mapStatus(comp?.status?.type);

  // ESPN returns score: "0" (a string) for games that haven't kicked off yet.
  // Only trust scores once the game is actually underway, otherwise a scheduled
  // game gets stored as 0-0 and renders as a phantom "Final". A delayed or
  // postponed game reports its score too, so the score job can hold onto it —
  // but it only keeps that score if it had already seen the game start.
  const hasLiveScore = status === 'in_progress' || status === 'complete' || note !== null;
  const parseScore = c =>
    hasLiveScore && c?.score !== undefined && c.score !== '' ? parseInt(c.score) : null;

  return {
    espnId: event.id,
    homeTeam: home?.team?.displayName || 'TBD',
    awayTeam: away?.team?.displayName || 'TBD',
    homeAbbr: home?.team?.abbreviation || '???',
    awayAbbr: away?.team?.abbreviation || '???',
    homeRank: parseRank(home),
    awayRank: parseRank(away),
    conference: normalizeConference(comp?.groups?.name),
    commenceTime: event.date,
    status,
    statusNote: note,
    homeScore: parseScore(home),
    awayScore: parseScore(away),
  };
}

// ESPN has no "in progress but paused" status: a rain/lightning delay, a
// postponement or a suspension arrives as its own status name. Those become a
// `note` ('delayed' | 'postponed' | 'suspended' | 'canceled') layered on the
// normal lifecycle status, which the score job decides from what it has already
// seen (a game that had started stays live, with its last score).
const NOTE_BY_STATUS = {
  STATUS_POSTPONED: 'postponed',
  STATUS_DELAYED: 'delayed',
  STATUS_RAIN_DELAY: 'delayed',
  STATUS_SUSPENDED: 'suspended',
  STATUS_CANCELED: 'canceled',
  STATUS_CANCELLED: 'canceled',
};
const KNOWN_STATUSES = new Set([
  'STATUS_SCHEDULED', 'STATUS_IN_PROGRESS', 'STATUS_HALFTIME', 'STATUS_END_PERIOD', 'STATUS_FINAL',
]);
const warnedStatuses = new Set();

// `type` is ESPN's competition.status.type ({ name, state, ... }).
export function mapStatus(type) {
  const name = type?.name;
  if (name === 'STATUS_FINAL') return { status: 'complete', note: null };
  if (name === 'STATUS_IN_PROGRESS' || name === 'STATUS_HALFTIME' || name === 'STATUS_END_PERIOD') {
    return { status: 'in_progress', note: null };
  }
  if (NOTE_BY_STATUS[name]) return { status: 'scheduled', note: NOTE_BY_STATUS[name] };

  // Anything else: log it once so a new ESPN status shows up in the logs, and
  // trust ESPN's own state — 'in' means the game is on, whatever it's called.
  if (name && !KNOWN_STATUSES.has(name) && !warnedStatuses.has(name)) {
    warnedStatuses.add(name);
    console.warn(`[espn] unrecognized game status ${name} (state=${type?.state}, detail="${type?.detail}")`);
  }
  return { status: type?.state === 'in' ? 'in_progress' : 'scheduled', note: null };
}

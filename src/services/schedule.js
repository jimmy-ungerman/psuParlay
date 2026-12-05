import pool from '../db/index.js';
import { getActiveWeekGames } from './espn.js';
import { weekSaturday } from './weekDates.js';
import {
  espnCheckDue,
  isSeasonClosed,
  latestKnownWeek,
  recordEspnCheck,
  withinOddsWindow,
} from './apiBudget.js';
import { dropPicksForPostponedGame, voidPicksForCanceledGame } from './postponement.js';
import {
  canAttemptOddsSeed,
  fetchOddsApiGames,
  generateMockSpread,
  generateMockTotal,
  isMockMode,
  recordOddsSeedAttempt,
  teamsMatch,
} from './odds.js';

// Cache the seeding result for 5 minutes so concurrent requests and rapid
// reloads don't hammer the ESPN or Odds APIs.
let seedCache = null; // { result, expiresAt }
let seedingPromise = null; // deduplicates concurrent in-flight calls

export async function ensureGamesSeededCached() {
  const now = Date.now();
  if (seedCache && now < seedCache.expiresAt) return seedCache.result;
  if (!seedingPromise) {
    // Page loads must never spend paid odds credits; the boot seed and the
    // cron do that.
    seedingPromise = ensureGamesSeeded({ fetchRealOdds: false })
      .then(result => {
        seedCache = { result, expiresAt: Date.now() + 5 * 60 * 1000 };
        seedingPromise = null;
        return result;
      })
      .catch(err => {
        seedingPromise = null;
        throw err;
      });
  }
  return seedingPromise;
}

// ESPN's "week 1" is really two slates: a handful of week-0 games the Saturday
// before (4–11 in 2022–2026) and the real opening slate (83–96). The real one
// can land before Sept 1 — Aug 31 in 2024, Aug 30 in 2025, Aug 28 in 2027 — so a
// date cutoff can't tell them apart. Before Sept 1, keep a Saturday's games only
// if that slate is big enough to be a full week; from Sept 1 on, keep everything.
export const MIN_OPENING_SLATE = 20;

export function eligibleSeasonEvents(events, season) {
  const septFirst = new Date(`${season}-09-01T00:00:00Z`);
  const slateSize = {};
  for (const e of events) {
    const sat = weekSaturday(e.commenceTime);
    slateSize[sat] = (slateSize[sat] || 0) + 1;
  }
  return events.filter(
    e => new Date(e.commenceTime) >= septFirst || slateSize[weekSaturday(e.commenceTime)] >= MIN_OPENING_SLATE
  );
}

export async function ensureGamesSeeded({ fetchRealOdds = true, now = Date.now() } = {}) {
  // In the offseason ESPN is only asked about once a week (see apiBudget.js);
  // in between, answer from what we already have.
  if (!(await espnCheckDue(now))) return latestKnownWeek();

  const { season, week, events } = await getActiveWeekGames();

  // A closed season is over: its bowl / championship-week games can't be picked,
  // so don't seed them or spend Odds API credits on them — and they aren't "the
  // next slate", so they don't speed up the offseason checks either.
  const closed = await isSeasonClosed(season);
  await recordEspnCheck(closed ? [] : eligibleSeasonEvents(events, season), now);
  if (events.length === 0 || closed) return { season, week };

  const { rows: existing } = await pool.query(
    'SELECT id, espn_id, status, status_note, commence_time, home_team, away_team FROM games WHERE week_number = $1 AND season = $2',
    [week, season]
  );
  const existingIds = new Set(existing.map(r => r.espn_id));

  const eligibleEvents = eligibleSeasonEvents(events, season);
  const newEvents = eligibleEvents.filter(e => !existingIds.has(e.espnId));

  // Backfill conference for any existing games that are missing it
  const needsConference = events.filter(e => existingIds.has(e.espnId) && e.conference);
  for (const e of needsConference) {
    await pool.query(
      `UPDATE games SET conference = $1 WHERE espn_id = $2 AND conference IS NULL`,
      [e.conference, e.espnId]
    );
  }

  // Backfill AP rank for any existing games that are missing it (e.g. a team was
  // unranked when first seeded but the poll has since updated)
  const needsRank = events.filter(e => existingIds.has(e.espnId) && (e.homeRank || e.awayRank));
  for (const e of needsRank) {
    await pool.query(
      `UPDATE games SET home_rank = $1, away_rank = $2 WHERE espn_id = $3 AND home_rank IS NULL AND away_rank IS NULL`,
      [e.homeRank, e.awayRank, e.espnId]
    );
  }

  await syncPreGameNotes(events, existing, now);

  if (newEvents.length === 0) return { season, week };

  if (isMockMode()) {
    await seedWithMockSpreads(newEvents, week, season);
  } else if (fetchRealOdds) {
    // Don't price a slate until it's a week out; the weekly/daily ESPN checks
    // will come back around to it.
    if (withinOddsWindow(newEvents, now)) {
      await seedWithRealOdds(newEvents, week, season);
    } else {
      console.log(`Not pricing wk ${week} yet — its first kickoff is more than a week away`);
    }
  }

  return { season, week };
}

// Games that haven't kicked off: keep their postponed/canceled/delayed label in
// step with ESPN, and if one is postponed or canceled before picks lock, drop the
// picks on it (or, if canceled after the lock, void them). This runs off the scoreboard the seeding check already fetches, so
// a Wednesday postponement is caught without waiting for the Saturday score job.
async function syncPreGameNotes(events, existing, now) {
  const byEspnId = new Map(existing.map(g => [g.espn_id, g]));
  for (const e of events) {
    const game = byEspnId.get(e.espnId);
    if (!game || game.status !== 'scheduled') continue; // started or finished: the score job owns it
    const note = e.statusNote ?? null;
    if (note === (game.status_note ?? null)) continue;
    await pool.query('UPDATE games SET status_note = $1 WHERE id = $2', [note, game.id]);
    await dropPicksForPostponedGame(game, note, now);
    await voidPicksForCanceledGame(game, note, now);
  }
}

async function seedWithMockSpreads(events, week, season) {
  for (const event of events) {
    const spread = generateMockSpread();
    const total = generateMockTotal();
    await pool.query(
      `INSERT INTO games (espn_id, home_team, away_team, home_abbr, away_abbr, home_spread, total, commence_time, week_number, season, status, conference, home_rank, away_rank)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (espn_id) DO UPDATE SET conference = excluded.conference WHERE games.conference IS NULL RETURNING id`,
      [event.espnId, event.homeTeam, event.awayTeam, event.homeAbbr, event.awayAbbr,
       spread, total, event.commenceTime, week, season, event.status, event.conference,
       event.homeRank, event.awayRank]
    );
  }
}

async function seedWithRealOdds(events, week, season) {
  // ensureGamesSeeded runs on every server start plus a 6h/Monday cron, none
  // of which coordinate with each other — without this, a single game with
  // no trusted-book line yet stays "new" forever and every one of those
  // triggers re-fetches the whole slate just to recheck it. Throttled
  // instead of per-call so it holds across restarts and replicas.
  if (!(await canAttemptOddsSeed())) {
    console.log('Skipping real-odds seed — checked recently, still waiting on the throttle window');
    return;
  }
  await recordOddsSeedAttempt();

  let oddsGames;
  try {
    oddsGames = await fetchOddsApiGames();
  } catch (err) {
    // Leave these events unseeded rather than falling back to mock spreads —
    // a mock spread for e.g. a P4 team vs. a buy-game opponent looks just as
    // plausible as a real line and would never get corrected (a game like
    // that legitimately has no trusted-book line, so refreshRealSpreads can
    // never match it back to a real one). They'll seed for real once the
    // API call succeeds again.
    console.error('Odds API failed, leaving new games unseeded until lines are available:', err.message);
    return;
  }

  for (const event of events) {
    const oddsGame = oddsGames.find(
      o => teamsMatch(o.homeTeam, event.homeTeam) && teamsMatch(o.awayTeam, event.awayTeam)
    );
    if (!oddsGame) {
      console.log(`No odds yet for ${event.homeTeam} vs ${event.awayTeam}, skipping until lines are posted`);
      continue;
    }
    const spread = oddsGame.homeSpread;
    const total = oddsGame.total ?? null;

    await pool.query(
      `INSERT INTO games (espn_id, home_team, away_team, home_abbr, away_abbr, home_spread, total, commence_time, week_number, season, status, conference, home_rank, away_rank)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (espn_id) DO UPDATE SET conference = excluded.conference WHERE games.conference IS NULL RETURNING id`,
      [event.espnId, event.homeTeam, event.awayTeam, event.homeAbbr, event.awayAbbr,
       spread, total, event.commenceTime, week, season, event.status, event.conference,
       event.homeRank, event.awayRank]
    );
  }
}

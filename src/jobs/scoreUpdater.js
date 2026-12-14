import { schedule } from 'node-cron';
import pool from '../db/index.js';
import { fetchLiveScores, fetchLiveEvents } from '../services/espn.js';
import { calculateResult, getPickDeadline } from '../services/results.js';
import { fetchOddsApiGames, fluctuateSpread, isMockMode, teamsMatch } from '../services/odds.js';
import { ensureGamesSeeded } from '../services/schedule.js';
import { nextGameState } from '../services/gameState.js';
import { dropPicksForPostponedGame, voidPicksForCanceledGame, voidPicksOnRecordedCancellations } from '../services/postponement.js';
import { recordJobFailure, recordJobSuccess } from '../services/healthState.js';
// Saturday 10 AM ET through the end of Sunday: update scores and resolve picks
// every 5 min (keeps the slip's live scores current). Games are Saturday-only
// (see CLAUDE.md), but a Saturday game postponed to Sunday is still its pick, so
// Sunday is covered all day. The job makes no ESPN request when nothing is left
// unfinished, so the extra hours are free on a normal weekend.
// Every 12 hours: refresh spreads from The Odds API (or simulate movement in mock mode)
// Saturday 11:29 AM ET: final spread snapshot just before picks close
// Spreads are never refreshed once a game's pick deadline has passed, so the
// line is frozen at lock.
//
// Cadence is tuned to stay well under the Odds API's 500 credits/month free
// tier (each call costs ~2 credits for spreads+totals @ 1 region) — running
// every 4 hours burned through the monthly quota before the season did.
export function startScoreUpdater() {
  const runScores = async () => {
    try {
      await updateScores();
      recordJobSuccess('scores');
    } catch (err) {
      recordJobFailure('scores', err);
      console.error('Score update error:', err.message);
    }
  };
  schedule('*/5 10-23 * * 6', runScores, { timezone: 'America/New_York' });
  schedule('*/5 0-23 * * 0', runScores, { timezone: 'America/New_York' });

  schedule('0 */12 * * *', async () => {
    try {
      if (isMockMode()) {
        await simulateLineMovement();
      } else {
        await refreshRealSpreads();
      }
      recordJobSuccess('spreads');
    } catch (err) {
      recordJobFailure('spreads', err);
      console.error('Spread update error:', err.message);
    }
  });

  // Final spread update at 11:29 AM ET every Saturday — the last refresh before
  // picks close at 11:30, so the slip shows the true closing line.
  schedule('29 11 * * 6', async () => {
    try {
      console.log('Running final Saturday spread update (11:29 AM ET)');
      if (isMockMode()) {
        await simulateLineMovement();
      } else {
        await refreshRealSpreads();
      }
      recordJobSuccess('spreads');
    } catch (err) {
      recordJobFailure('spreads', err);
      console.error('Final spread update error:', err.message);
    }
  }, { timezone: 'America/New_York' });

  // Advance the games table to the new week just after the Monday 6 AM ET
  // rollover, and keep it topped up through the day, so the app moves on to the
  // next slate without waiting for someone to open the Pick tab.
  schedule('15 6 * * 1', () => {
    runWeekSeed('Monday week-seed error:');
  }, { timezone: 'America/New_York' });

  schedule('0 */6 * * *', () => {
    runWeekSeed('Periodic week-seed error:');
  });

  console.log('Score updater scheduled (scores: every 5 min Sat 10 AM ET – end of Sun, spreads: every 12 hours + Saturday 11:29 AM ET; week seed: Monday 6:15 AM ET + every 6h)');
}

function runWeekSeed(label) {
  ensureGamesSeeded()
    .then(() => recordJobSuccess('seeding'))
    .catch(err => {
      recordJobFailure('seeding', err);
      console.error(label, err.message);
    });
}

// A spread should only move while the pick is still open. Once the deadline
// (11:30 AM ET on game day) has passed, the line the picker saw is locked in.
function pickStillOpen(game) {
  const deadline = getPickDeadline(game.commence_time);
  return deadline && Date.now() < deadline.getTime();
}

// How far back to look for games that still aren't final. The job only runs
// Saturday 10 AM through Sunday, so this has to reach last weekend's
// stragglers (a game finished or fixed after Sunday) and midweek games,
// then give up. Without a limit, a game that never reaches 'complete' (postponed,
// cancelled, an ESPN glitch) is re-requested — along with its whole week's
// scoreboard — on every tick, forever.
const SCORE_POLL_WINDOW_DAYS = 8;

// A game with a pick still pending is followed past that window: ESPN can move a game
// weeks later (it keeps its original `commence_time`, which drives the pick deadline and
// the Saturday check), and the pick can't grade until it is played. These are looked up
// by event id, since the original week's scoreboard no longer lists a moved game. The
// follow ends when the pick settles (graded, or voided if the game is canceled) or after
// this many days, so a game ESPN never resolves can't be polled forever.
const RESCHEDULE_FOLLOW_DAYS = 120;

export async function updateScores() {
  // Cancellations already on record settle without waiting on ESPN or the polling window.
  await voidPicksOnRecordedCancellations();

  const { rows: games } = await pool.query(
    // Games from a closed season only matter while a pick on them is still
    // pending (a season closed with unsettled picks) or voided (it regrades if the
    // canceled game turns out to have a real final); otherwise nothing depends
    // on their score, so don't ask ESPN about them.
    `SELECT g.*, EXISTS (SELECT 1 FROM picks p WHERE p.game_id = g.id AND p.result = 'pending') AS has_pending,
            datetime(g.commence_time) >= datetime('now', $1) AS in_window
     FROM games g
     WHERE g.status != 'complete' AND g.espn_id IS NOT NULL
       AND (datetime(g.commence_time) >= datetime('now', $1)
            OR (datetime(g.commence_time) >= datetime('now', $2)
                AND EXISTS (SELECT 1 FROM picks p WHERE p.game_id = g.id AND p.result = 'pending')))
       AND (g.season NOT IN (SELECT season FROM season_closures)
            OR g.id IN (SELECT game_id FROM picks WHERE result IN ('pending', 'void')))`,
    [`-${SCORE_POLL_WINDOW_DAYS} days`, `-${RESCHEDULE_FOLLOW_DAYS} days`]
  );
  if (games.length === 0) return;

  // Recent games come off their week's scoreboard (one request per week).
  const recent = games.filter(g => g.in_window);
  const weeks = [...new Map(
    recent.map(g => [`${g.season}-${g.week_number}`, { season: g.season, week: g.week_number }])
  ).values()];
  const liveData = recent.length > 0 ? await fetchLiveScores(recent.map(g => g.espn_id), weeks) : [];

  // Anything with a pick riding on it that the board didn't return (older than the window,
  // or moved off its original week) is looked up by event id.
  const found = new Set(liveData.map(l => l.espnId));
  const lookups = games.filter(g => g.has_pending && !found.has(g.espn_id));
  if (lookups.length > 0) liveData.push(...await fetchLiveEvents(lookups.map(g => g.espn_id)));

  for (const live of liveData) {
    const game = games.find(g => g.espn_id === live.espnId);
    if (!game) continue;

    // Guard against ESPN briefly reporting a not-yet-played game as FINAL with no
    // score (happens for postponed/cancelled games and transient feed glitches).
    // Marking it 'complete' here is a one-way door — updateScores never revisits
    // complete games — so it would stick as a phantom "0-0 Final". A future kickoff is not
    // the signal that the game hasn't been played: a rescheduled game keeps its original
    // commence_time, which is already in the past. What matters is whether we ever saw it
    // start, so a scoreless FINAL must not complete a game that is still scheduled. The same
    // goes for a game already recorded as canceled: a 0-0 "final" must not regrade its voided
    // picks, and the game has to stay pollable for a real final.
    const noScore = !live.homeScore && !live.awayScore;
    if (live.status === 'complete' && noScore &&
        (game.status !== 'in_progress' || game.status_note === 'canceled')) {
      continue;
    }

    // A delay/postponement keeps a started game live with its last score (see gameState.js).
    const next = nextGameState(game, live);
    await pool.query(
      `UPDATE games SET status = $1, status_note = $2, home_score = $3, away_score = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5`,
      [next.status, next.statusNote, next.homeScore, next.awayScore, game.id]
    );

    // Postponed/canceled before the lock (e.g. Saturday 10:30 AM): its picks come off.
    if (next.statusNote && next.statusNote !== game.status_note) {
      await dropPicksForPostponedGame(game, next.statusNote);
    }
    // Canceled after the lock: the pick can never grade, so void it.
    await voidPicksForCanceledGame(game, next.statusNote);

    const wasScheduled = game.status === 'scheduled';
    const updatedGame = { ...game, status: next.status, home_score: next.homeScore, away_score: next.awayScore };

    if (next.status === 'complete') {
      await resolvePicksForGame(updatedGame);
    }
  }
}

async function resolvePicksForGame(game) {
  const { rows: picks } = await pool.query(
    // A pick voided for a cancellation is regraded if the game turns out to have a real final.
    `SELECT * FROM picks WHERE game_id = $1 AND result IN ('pending', 'void')`,
    [game.id]
  );
  for (const pick of picks) {
    const result = calculateResult(pick, game);
    if (result !== 'pending') {
      await pool.query(`UPDATE picks SET result = $1 WHERE id = $2`, [result, pick.id]);
    }
  }

}

export async function refreshRealSpreads() {
  // Closed seasons can't be picked, so their lines aren't worth an API call.
  const { rows: allScheduled } = await pool.query(
    `SELECT * FROM games WHERE status = 'scheduled' AND season NOT IN (SELECT season FROM season_closures)`
  );
  const games = allScheduled.filter(pickStillOpen);
  if (games.length === 0) return { checked: 0, updated: 0 }; // nothing still open, don't burn an API call

  const oddsGames = await fetchOddsApiGames();
  let updated = 0;

  for (const game of games) {
    // The deadline can pass during the fetch above; re-check so a line never moves after the lock.
    if (!pickStillOpen(game)) continue;
    const match = oddsGames.find(
      o => teamsMatch(o.homeTeam, game.home_team) && teamsMatch(o.awayTeam, game.away_team)
    );
    if (!match) continue;

    const newSpread = match.homeSpread;
    const newTotal = match.total ?? null;
    const spreadChanged = parseFloat(newSpread) !== parseFloat(game.home_spread);
    const totalChanged = newTotal !== null && parseFloat(newTotal) !== parseFloat(game.total);

    if (!spreadChanged && !totalChanged) continue;

    // COALESCE: a refresh that returns a spread but no totals market must not wipe
    // the total we already have — a game with no total can't grade an over/under pick.
    await pool.query(
      `UPDATE games SET home_spread = $1, total = COALESCE($2, total), updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
      [newSpread, newTotal, game.id]
    );
    console.log(`Odds updated: ${game.home_team} vs ${game.away_team}: spread ${game.home_spread} → ${newSpread}, total ${game.total} → ${newTotal ?? game.total}`);
    updated++;
  }

  return { checked: games.length, updated };
}

// Mock mode only: simulate small spread movements for demo
async function simulateLineMovement() {
  const { rows: allScheduled } = await pool.query(
    `SELECT * FROM games WHERE status = 'scheduled' AND home_spread IS NOT NULL`
  );
  for (const game of allScheduled.filter(pickStillOpen)) {
    if (Math.random() > 0.2) continue;
    const newSpread = fluctuateSpread(parseFloat(game.home_spread));
    await pool.query(`UPDATE games SET home_spread = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [newSpread, game.id]);
  }
}

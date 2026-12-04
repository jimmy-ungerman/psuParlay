import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEvent } from '../src/services/espn.js';

// A minimal ESPN scoreboard event with the given status.
const event = (name, { state = 'in', scores = ['14', '7'] } = {}) => ({
  id: '1', date: '2026-10-03T16:00Z',
  competitions: [{
    status: { type: { name, state } },
    competitors: [
      { homeAway: 'home', score: scores[0], team: { displayName: 'Ohio State Buckeyes', abbreviation: 'OSU' } },
      { homeAway: 'away', score: scores[1], team: { displayName: 'Michigan Wolverines', abbreviation: 'MICH' } },
    ],
  }],
});

test('normal statuses carry no note', () => {
  assert.deepEqual(
    ['STATUS_SCHEDULED', 'STATUS_IN_PROGRESS', 'STATUS_HALFTIME', 'STATUS_END_PERIOD', 'STATUS_FINAL'].map(n => parseEvent(event(n)).statusNote),
    [null, null, null, null, null]
  );
  assert.equal(parseEvent(event('STATUS_IN_PROGRESS')).status, 'in_progress');
  assert.equal(parseEvent(event('STATUS_FINAL', { state: 'post' })).status, 'complete');
});

test('delay / postponement / suspension / cancellation become a note, not a lifecycle status', () => {
  const notes = {
    STATUS_POSTPONED: 'postponed',
    STATUS_DELAYED: 'delayed',
    STATUS_RAIN_DELAY: 'delayed',
    STATUS_SUSPENDED: 'suspended',
    STATUS_CANCELED: 'canceled',
    STATUS_CANCELLED: 'canceled',
  };
  for (const [name, note] of Object.entries(notes)) {
    const e = parseEvent(event(name));
    assert.equal(e.statusNote, note, name);
    assert.equal(e.status, 'scheduled', `${name}: the lifecycle status is decided by the score job`);
  }
});

test('a delayed game still reports its score, so the score job can keep it', () => {
  const e = parseEvent(event('STATUS_POSTPONED', { scores: ['14', '7'] }));
  assert.equal(e.homeScore, 14);
  assert.equal(e.awayScore, 7);
});

test('an unrecognized status that ESPN marks in-progress is treated as live', () => {
  const e = parseEvent(event('STATUS_SOME_NEW_THING', { state: 'in' }));
  assert.equal(e.status, 'in_progress');
  assert.equal(e.statusNote, null);
});

test('a scheduled game still has no score (no phantom 0-0)', () => {
  const e = parseEvent(event('STATUS_SCHEDULED', { state: 'pre', scores: ['0', '0'] }));
  assert.equal(e.status, 'scheduled');
  assert.equal(e.homeScore, null);
});

// ---- what the score job stores ----
const { nextGameState } = await import('../src/services/gameState.js');

const row = (over) => ({ status: 'in_progress', home_score: 14, away_score: 7, ...over });
const live = (over) => ({ status: 'scheduled', statusNote: null, homeScore: null, awayScore: null, ...over });

test('a live game that ESPN reports as delayed stays live and keeps its score', () => {
  assert.deepEqual(
    nextGameState(row(), live({ statusNote: 'delayed', homeScore: 14, awayScore: 7 })),
    { status: 'in_progress', statusNote: 'delayed', homeScore: 14, awayScore: 7 }
  );
});

test('…even when ESPN omits or blanks the score during the delay', () => {
  const kept = { status: 'in_progress', statusNote: 'postponed', homeScore: 14, awayScore: 7 };
  assert.deepEqual(nextGameState(row(), live({ statusNote: 'postponed' })), kept);
  // a 0-0 read mid-game is not a real score going backwards
  assert.deepEqual(nextGameState(row(), live({ statusNote: 'postponed', homeScore: 0, awayScore: 0 })), kept);
});

test('a delayed live game takes a newer score ESPN does report', () => {
  assert.deepEqual(
    nextGameState(row(), live({ statusNote: 'delayed', homeScore: 21, awayScore: 7 })),
    { status: 'in_progress', statusNote: 'delayed', homeScore: 21, awayScore: 7 }
  );
});

test('a game that never started stays scheduled, labelled, with no phantom score', () => {
  assert.deepEqual(
    nextGameState(row({ status: 'scheduled', home_score: null, away_score: null }), live({ statusNote: 'postponed', homeScore: 0, awayScore: 0 })),
    { status: 'scheduled', statusNote: 'postponed', homeScore: null, awayScore: null }
  );
});

test('the note clears when play resumes or the game ends', () => {
  assert.deepEqual(
    nextGameState(row({ status_note: 'delayed' }), live({ status: 'in_progress', homeScore: 17, awayScore: 7 })),
    { status: 'in_progress', statusNote: null, homeScore: 17, awayScore: 7 }
  );
  assert.deepEqual(
    nextGameState(row(), live({ status: 'complete', homeScore: 31, awayScore: 14 })),
    { status: 'complete', statusNote: null, homeScore: 31, awayScore: 14 }
  );
});

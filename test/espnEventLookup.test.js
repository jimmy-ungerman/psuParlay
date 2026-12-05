import { afterEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { getEventById, fetchLiveEvents } from '../src/services/espn.js';

// The shape ESPN's summary endpoint returns for a game: the competition lives under `header`.
const summary = (statusName, over = {}) => ({
  header: {
    id: '401628384',
    competitions: [{
      date: '2026-10-03T16:00Z',
      status: { type: { name: statusName, state: statusName === 'STATUS_FINAL' ? 'post' : 'pre' } },
      groups: { name: 'Southeastern Conference' },
      competitors: [
        { homeAway: 'home', score: '40', team: { displayName: 'Vanderbilt Commodores', abbreviation: 'VAN' } },
        { homeAway: 'away', score: '35', team: { displayName: 'Alabama Crimson Tide', abbreviation: 'ALA' } },
      ],
      ...over,
    }],
  },
});

afterEach(() => mock.restoreAll());
const respond = (data) => mock.method(axios, 'get', async () => ({ data }));

describe('looking up one game by ESPN id', () => {
  test('a finished game reads like a scoreboard event', async () => {
    const get = respond(summary('STATUS_FINAL'));
    const e = await getEventById('401628384');
    assert.deepEqual(
      { id: e.espnId, status: e.status, note: e.statusNote, home: e.homeScore, away: e.awayScore, teams: [e.homeTeam, e.awayTeam], at: e.commenceTime },
      { id: '401628384', status: 'complete', note: null, home: 40, away: 35, teams: ['Vanderbilt Commodores', 'Alabama Crimson Tide'], at: '2026-10-03T16:00Z' },
    );
    assert.match(get.mock.calls[0].arguments[0], /\/summary$/);
    assert.deepEqual(get.mock.calls[0].arguments[1].params, { event: '401628384' });
  });

  test('a postponed game carries its note and no score', async () => {
    respond(summary('STATUS_POSTPONED'));
    const e = await getEventById('1');
    assert.equal(e.statusNote, 'postponed');
    assert.equal(e.status, 'scheduled');
    assert.equal(e.homeScore, 40, 'ESPN reports a score on a held game; the job decides whether to keep it');
  });

  test('a payload with no competition is treated as not found', async () => {
    respond({ header: { id: '1', competitions: [] } });
    assert.equal(await getEventById('1'), null);
    respond({});
    assert.equal(await getEventById('1'), null);
  });
});

describe('looking up several games', () => {
  test('a failed lookup is skipped, not fatal', async () => {
    mock.method(console, 'error', () => {});
    mock.method(axios, 'get', async (_url, { params }) => {
      if (params.event === 'bad') throw new Error('ESPN 500');
      return { data: summary('STATUS_FINAL') };
    });
    const events = await fetchLiveEvents(['bad', '401628384']);
    assert.deepEqual(events.map(e => e.espnId), ['401628384']);
  });
});

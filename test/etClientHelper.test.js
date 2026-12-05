import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { isEtSaturday, etPickDeadline } from '../client/utils/etTime.js';
import { isEtSaturday as serverIsEtSaturday } from '../src/services/weekDates.js';
import { getPickDeadline } from '../src/services/results.js';

// The client has to agree with the server on which games are Saturday games and when
// picks lock, whatever time zone the viewer's browser is in. process.env.TZ takes
// effect immediately in Node, so run each case in several viewer zones.
const ORIGINAL_TZ = process.env.TZ;
afterEach(() => { if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ; });
const VIEWER_ZONES = ['America/New_York', 'America/Los_Angeles', 'Pacific/Honolulu', 'Europe/London', 'Pacific/Auckland'];

const KICKOFFS = [
  // [label, UTC kickoff, Saturday in ET?]
  ['Sat noon ET', '2026-10-03T16:00:00Z', true],
  ['Sat 11:30 PM ET: Sunday in UTC and in Europe/Asia', '2026-10-04T03:30:00Z', true],
  ['Sat 8 PM ET: already Sunday in Auckland', '2026-10-04T00:00:00Z', true],
  ['Sun 12:15 AM ET (Hawaii night game): Saturday evening in Los Angeles', '2026-10-04T04:15:00Z', false],
  ['Fri 11 PM ET: Saturday in Europe and Auckland', '2026-10-03T03:00:00Z', false],
  ['Sat 11 PM EST after the DST change', '2026-11-15T04:00:00Z', true],
  ['Sun 1 AM EST', '2026-11-15T06:00:00Z', false],
];

describe('Saturday in Eastern time, from any viewer zone', () => {
  for (const [label, kickoff, expected] of KICKOFFS) {
    test(label, () => {
      for (const tz of VIEWER_ZONES) {
        process.env.TZ = tz;
        assert.equal(isEtSaturday(kickoff), expected, `${tz}`);
        assert.equal(isEtSaturday(kickoff), serverIsEtSaturday(kickoff), `${tz}: matches the server`);
      }
    });
  }

  test('the viewer-zone weekday is what used to disagree', () => {
    process.env.TZ = 'America/Los_Angeles';
    // The Hawaii night game: local Saturday, but the server refuses it as a Sunday game.
    assert.equal(new Date('2026-10-04T04:15:00Z').getDay(), 6);
    assert.equal(isEtSaturday('2026-10-04T04:15:00Z'), false);
  });
});

describe('pick deadline matches the server, from any viewer zone', () => {
  for (const kickoff of ['2026-10-03T16:00:00Z', '2026-10-04T03:30:00Z', '2026-11-14T17:00:00Z', '2026-11-15T04:00:00Z', '2027-03-13T23:00:00Z']) {
    test(kickoff, () => {
      for (const tz of VIEWER_ZONES) {
        process.env.TZ = tz;
        assert.equal(etPickDeadline(kickoff).toISOString(), getPickDeadline(kickoff).toISOString(), tz);
      }
    });
  }

  test('11:30 AM ET on the ET calendar day, EDT and EST', () => {
    assert.equal(etPickDeadline('2026-10-03T16:00:00Z').toISOString(), '2026-10-03T15:30:00.000Z');
    assert.equal(etPickDeadline('2026-11-14T17:00:00Z').toISOString(), '2026-11-14T16:30:00.000Z');
  });
});

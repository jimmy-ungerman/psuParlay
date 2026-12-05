import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoginLimiter } from '../src/services/loginLimiter.js';

// A limiter with a clock the test controls.
function limiter(opts) {
  const clock = { t: 1_000_000 };
  const l = createLoginLimiter({ maxPerUser: 3, maxPerIp: 5, windowMs: 60_000, lockoutMs: 120_000, now: () => clock.t, ...opts });
  return { l, clock };
}
const who = (username, ip = '1.1.1.1') => ({ username, ip });
const failTimes = (l, n, w) => { for (let i = 0; i < n; i++) l.recordFailure(w); };
// Whether an attempt may go ahead right now (seconds to wait, 0 = yes), without holding its slot.
// A full failed login as the route performs it: claim a slot, fail, release.
const attempt = (l, w) => { l.beginAttempt(w); l.recordFailure(w); l.endAttempt(w); };
const wait = (l, w) => { const r = l.beginAttempt(w); if (r === 0) l.endAttempt(w); return r; };

describe('per-username limit', () => {
  test('locks after the limit, for the lockout period, then lets the user back in', () => {
    const { l, clock } = limiter();
    failTimes(l, 2, who('ann'));
    assert.equal(wait(l, who('ann')), 0, 'still under the limit');
    l.recordFailure(who('ann'));
    assert.equal(wait(l, who('ann')), 120);

    clock.t += 30_000;
    assert.equal(wait(l, who('ann')), 90, 'counts down');
    clock.t += 90_000;
    assert.equal(wait(l, who('ann')), 0, 'lockout over');
  });

  test('is per username, ignoring case and surrounding spaces; other users are untouched', () => {
    const { l } = limiter();
    failTimes(l, 3, who(' ANN '));
    assert.ok(wait(l, who('ann', '9.9.9.9')) > 0, 'same account from a different IP is locked');
    assert.equal(wait(l, who('bob', '9.9.9.9')), 0);
  });

  test('failures spread over more than the window never add up', () => {
    const { l, clock } = limiter();
    for (let i = 0; i < 10; i++) { l.recordFailure(who('ann', `10.0.0.${i}`)); clock.t += 40_000; }
    assert.equal(wait(l, who('ann', '8.8.8.8')), 0);
  });

  test('a good login clears the username counter', () => {
    const { l } = limiter();
    failTimes(l, 2, who('ann'));
    l.recordSuccess(who('ann'));
    failTimes(l, 2, who('ann'));
    assert.equal(wait(l, who('ann')), 0, 'two fresh failures, not four');
  });
});

describe('per-IP limit', () => {
  test('locks an address that guesses across many usernames', () => {
    const { l } = limiter();
    for (let i = 0; i < 5; i++) l.recordFailure(who(`user${i}`, '2.2.2.2'));
    assert.ok(wait(l, who('someone-new', '2.2.2.2')) > 0);
    assert.equal(wait(l, who('someone-new', '3.3.3.3')), 0, 'other addresses are fine');
  });

  test('a good login does not clear the IP counter', () => {
    const { l } = limiter();
    for (let i = 0; i < 4; i++) { l.recordFailure(who(`user${i}`, '2.2.2.2')); l.recordSuccess(who('mine', '2.2.2.2')); }
    l.recordFailure(who('user9', '2.2.2.2'));
    assert.ok(wait(l, who('anyone', '2.2.2.2')) > 0);
  });
});

test('memory stays bounded when usernames are sprayed', () => {
  const { l } = limiter({ maxPerIp: 1e9, maxPerUser: 1e9 });
  for (let i = 0; i < 25_000; i++) attempt(l, who(`spray${i}`, '4.4.4.4'));
  assert.ok(l.size <= 10_002, `tracked ${l.size} keys`);
  assert.equal(wait(l, who('spray24999', '4.4.4.4')), 0);
});

describe('concurrent attempts', () => {
  test('in-flight attempts count toward the limit, so a burst cannot out-guess it', () => {
    const { l } = limiter(); // 3 per user
    // Three attempts claim slots before any of them has failed or finished...
    for (let i = 0; i < 3; i++) assert.equal(l.beginAttempt(who('ann')), 0);
    // ...so a fourth is refused straight away, with nothing recorded yet.
    assert.equal(l.beginAttempt(who('ann')), 1);
    assert.equal(l.beginAttempt(who('bob', '5.5.5.5')), 0, 'other accounts are unaffected');
  });

  test('in-flight attempts count toward the IP limit too', () => {
    const { l } = limiter(); // 5 per IP
    for (let i = 0; i < 5; i++) assert.equal(l.beginAttempt(who(`user${i}`, '2.2.2.2')), 0);
    assert.equal(l.beginAttempt(who('another', '2.2.2.2')), 1);
  });

  test('finishing an attempt frees its slot; a failure keeps counting', () => {
    const { l } = limiter();
    for (let i = 0; i < 2; i++) { l.beginAttempt(who('ann')); l.endAttempt(who('ann')); }
    assert.equal(l.beginAttempt(who('ann')), 0, 'nothing failed, nothing is held');
    l.recordFailure(who('ann')); l.endAttempt(who('ann'));
    l.recordFailure(who('ann')); l.recordFailure(who('ann'));
    assert.ok(wait(l, who('ann')) > 120 - 1, 'three failures lock it');
  });

  test('a success while other attempts are in flight does not lose their slots', () => {
    const { l } = limiter();
    l.beginAttempt(who('ann')); l.beginAttempt(who('ann'));
    l.recordSuccess(who('ann')); l.endAttempt(who('ann'));
    // the success cleared the failures, and one attempt is still in flight
    assert.equal(l.beginAttempt(who('ann')), 0); // 1 in flight, now 2
    assert.equal(l.beginAttempt(who('ann')), 0); // 2 in flight, now 3
    assert.equal(l.beginAttempt(who('ann')), 1); // 3 in flight is the limit
  });
});

describe('eviction under a spray', () => {
  test('a live lockout survives more than the cap of newer keys', () => {
    const { l } = limiter({ maxPerIp: 1e9 });
    failTimes(l, 3, who('victim', '7.7.7.7'));
    assert.ok(wait(l, who('victim', '8.8.8.8')) > 0, 'locked');
    for (let i = 0; i < 12_000; i++) attempt(l, who(`spray${i}`, `10.${i % 250}.${Math.floor(i / 250)}.1`));
    assert.ok(l.size <= 10_002, `tracked ${l.size} keys`);
    assert.equal(wait(l, who('victim', '9.9.9.9')), 120, 'still locked for the full period');
  });
});

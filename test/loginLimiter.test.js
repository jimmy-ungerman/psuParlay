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

describe('per-username limit', () => {
  test('locks after the limit, for the lockout period, then lets the user back in', () => {
    const { l, clock } = limiter();
    failTimes(l, 2, who('ann'));
    assert.equal(l.retryAfter(who('ann')), 0, 'still under the limit');
    l.recordFailure(who('ann'));
    assert.equal(l.retryAfter(who('ann')), 120);

    clock.t += 30_000;
    assert.equal(l.retryAfter(who('ann')), 90, 'counts down');
    clock.t += 90_000;
    assert.equal(l.retryAfter(who('ann')), 0, 'lockout over');
  });

  test('is per username, ignoring case and surrounding spaces; other users are untouched', () => {
    const { l } = limiter();
    failTimes(l, 3, who(' ANN '));
    assert.ok(l.retryAfter(who('ann', '9.9.9.9')) > 0, 'same account from a different IP is locked');
    assert.equal(l.retryAfter(who('bob', '9.9.9.9')), 0);
  });

  test('failures spread over more than the window never add up', () => {
    const { l, clock } = limiter();
    for (let i = 0; i < 10; i++) { l.recordFailure(who('ann', `10.0.0.${i}`)); clock.t += 40_000; }
    assert.equal(l.retryAfter(who('ann', '8.8.8.8')), 0);
  });

  test('a good login clears the username counter', () => {
    const { l } = limiter();
    failTimes(l, 2, who('ann'));
    l.recordSuccess(who('ann'));
    failTimes(l, 2, who('ann'));
    assert.equal(l.retryAfter(who('ann')), 0, 'two fresh failures, not four');
  });
});

describe('per-IP limit', () => {
  test('locks an address that guesses across many usernames', () => {
    const { l } = limiter();
    for (let i = 0; i < 5; i++) l.recordFailure(who(`user${i}`, '2.2.2.2'));
    assert.ok(l.retryAfter(who('someone-new', '2.2.2.2')) > 0);
    assert.equal(l.retryAfter(who('someone-new', '3.3.3.3')), 0, 'other addresses are fine');
  });

  test('a good login does not clear the IP counter', () => {
    const { l } = limiter();
    for (let i = 0; i < 4; i++) { l.recordFailure(who(`user${i}`, '2.2.2.2')); l.recordSuccess(who('mine', '2.2.2.2')); }
    l.recordFailure(who('user9', '2.2.2.2'));
    assert.ok(l.retryAfter(who('anyone', '2.2.2.2')) > 0);
  });
});

test('memory stays bounded when usernames are sprayed', () => {
  const { l } = limiter({ maxPerIp: 1e9, maxPerUser: 1e9 });
  for (let i = 0; i < 25_000; i++) l.recordFailure(who(`spray${i}`, '4.4.4.4'));
  assert.ok(l.size <= 10_002, `tracked ${l.size} keys`);
  assert.equal(l.retryAfter(who('spray24999', '4.4.4.4')), 0);
});

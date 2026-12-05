// Throttle for failed logins. bcrypt slows each guess, but nothing else stops
// someone from trying a guessable username over and over.
//
// Two counters, each over a sliding window: failures per client IP and failures
// per username. Hitting either limit locks that key out for a while (HTTP 429).
// The IP limit is looser because a household shares one address; the username
// limit is what protects an account. A good login clears the username counter
// only, so signing in to your own account can't be used to reset the IP counter.
//
// An attempt takes a slot (`beginAttempt`) *before* its bcrypt compare and gives it
// back (`endAttempt`) after, and in-flight attempts count toward the limit. Without
// that, a burst of concurrent requests would all pass the check before the first
// failure was recorded and get as many guesses as the process could run.
//
// Kept in memory: prod runs a single replica, and a restart just forgets the
// lockouts. If it ever scales out, this is the thing to move into the DB.

const MAX_KEY_LENGTH = 64;
const MAX_ENTRIES = 10_000; // bounds memory when someone sprays random usernames

export function createLoginLimiter({
  maxPerUser = 5,
  maxPerIp = 20,
  windowMs = 5 * 60_000,
  lockoutMs = 5 * 60_000,
  now = Date.now,
} = {}) {
  // key -> { fails: [timestamps within the window], lockedUntil, inflight }
  const entries = new Map();

  const keyFor = {
    user: (username) => `u:${String(username).trim().toLowerCase().slice(0, MAX_KEY_LENGTH)}`,
    ip: (ip) => `i:${ip}`,
  };

  function fresh(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    const t = now();
    entry.fails = entry.fails.filter(ts => t - ts < windowMs);
    if (entry.fails.length === 0 && entry.lockedUntil <= t && entry.inflight === 0) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  function sweep() {
    for (const key of [...entries.keys()]) fresh(key);
    // Still over the cap (a flood of live entries): drop the oldest ones that aren't
    // holding a lockout or an in-flight attempt, so spraying usernames can't push a
    // locked account out of the map. Only if everything left is live, drop the oldest.
    const t = now();
    for (const [key, entry] of entries) {
      if (entries.size <= MAX_ENTRIES) break;
      if (entry.lockedUntil <= t && entry.inflight === 0) entries.delete(key);
    }
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  }

  function entryFor(key) {
    let entry = fresh(key);
    if (!entry) {
      entry = { fails: [], lockedUntil: 0, inflight: 0 };
      entries.set(key, entry);
    }
    return entry;
  }

  function fail(key, max) {
    const entry = entryFor(key);
    const t = now();
    entry.fails.push(t);
    if (entry.fails.length >= max) {
      entry.lockedUntil = t + lockoutMs;
      entry.fails = [];
    }
    entries.delete(key); // re-insert so the Map stays ordered oldest-first
    entries.set(key, entry);
  }

  const keysFor = ({ ip, username }) => [[keyFor.ip(ip), maxPerIp], [keyFor.user(username), maxPerUser]];

  return {
    // Claims a slot for one login attempt. Synchronous, so concurrent requests can't
    // all slip past the check. Returns the seconds to wait (the attempt is refused), or 0
    // when it may go ahead, in which case the caller must call `endAttempt` when done.
    beginAttempt(who) {
      if (entries.size > MAX_ENTRIES) sweep();
      const t = now();
      let wait = 0;
      let full = false;
      for (const [key, max] of keysFor(who)) {
        const entry = fresh(key);
        if (!entry) continue;
        if (entry.lockedUntil > t) wait = Math.max(wait, entry.lockedUntil - t);
        else if (entry.fails.length + entry.inflight >= max) full = true; // would reach the limit if these all fail
      }
      if (wait > 0) return Math.ceil(wait / 1000);
      if (full) return 1;
      for (const [key] of keysFor(who)) entryFor(key).inflight++;
      return 0;
    },

    endAttempt(who) {
      for (const [key] of keysFor(who)) {
        const entry = entries.get(key);
        if (entry) entry.inflight = Math.max(0, entry.inflight - 1);
      }
    },

    recordFailure(who) {
      for (const [key, max] of keysFor(who)) fail(key, max);
    },

    // Only the username's failures clear; the IP counter keeps counting.
    recordSuccess({ username }) {
      const entry = entries.get(keyFor.user(username));
      if (entry) { entry.fails = []; entry.lockedUntil = 0; }
    },

    reset() {
      entries.clear();
    },

    get size() {
      return entries.size;
    },
  };
}

export const loginLimiter = createLoginLimiter();

// Throttle for failed logins. bcrypt slows each guess, but nothing else stops
// someone from trying a guessable username over and over.
//
// Two counters, each over a sliding window: failures per client IP and failures
// per username. Hitting either limit locks that key out for a while (HTTP 429).
// The IP limit is looser because a household shares one address; the username
// limit is what protects an account. A good login clears the username counter
// only, so signing in to your own account can't be used to reset the IP counter.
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
  // key -> { fails: [timestamps within the window], lockedUntil }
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
    if (entry.fails.length === 0 && entry.lockedUntil <= t) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  function sweep() {
    for (const key of entries.keys()) fresh(key);
    // Still over the cap (a flood of live entries): drop the oldest rather than grow.
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  }

  function fail(key, max) {
    const entry = fresh(key) ?? { fails: [], lockedUntil: 0 };
    const t = now();
    entry.fails.push(t);
    if (entry.fails.length >= max) {
      entry.lockedUntil = t + lockoutMs;
      entry.fails = [];
    }
    entries.delete(key); // re-insert so the Map stays ordered oldest-first
    entries.set(key, entry);
  }

  return {
    // Seconds until this attempt may go ahead, or 0 if it can.
    retryAfter({ ip, username }) {
      const t = now();
      let wait = 0;
      for (const key of [keyFor.ip(ip), keyFor.user(username)]) {
        const entry = fresh(key);
        if (entry && entry.lockedUntil > t) wait = Math.max(wait, entry.lockedUntil - t);
      }
      return Math.ceil(wait / 1000);
    },

    recordFailure({ ip, username }) {
      if (entries.size > MAX_ENTRIES) sweep();
      fail(keyFor.ip(ip), maxPerIp);
      fail(keyFor.user(username), maxPerUser);
    },

    recordSuccess({ username }) {
      entries.delete(keyFor.user(username));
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

---
name: reviewing-pull-requests
description: How to review pull requests on psuParlay, a college football spread-pick tracker for a friend group (Node ESM, Express 5, node:sqlite, React 19, Vite, Tailwind v4). Covers the pick and grading rules a change must not break, the invariants the code relies on, what tests a change needs, and what to ignore.
---

# Reviewing pull requests on psuParlay

Report only problems that would break real behavior for the group or the admin. Skip style, naming and formatting. Every finding should name the file and line, the input or state that triggers it, and the wrong result.

## The rules (a change must not weaken these)

- Spread picks on college football. A user gets one pick per week and season. The first user to claim a game locks it for everyone else.
- Picks must be Saturday games. A pick locks at 11:30 AM Eastern on that Saturday, decided in Eastern time (DST-aware) by `getPickDeadline` in `src/services/results.js`. The client mirrors this for display only.
- Spread grading: `diff = (picked_team_score - opponent_score) + spread`, and a push is `diff = 0`. Totals: `diff = total_scored - line` for over, `diff = line - total_scored` for under.
- Standings rank by wins, then point differential (cumulative cover margin), then pushes. Seasons through 2026 keep the older rule that also ranks fewest losses before spread. The rule is chosen per season by `standingsComparator` in `src/services/standings.js`.
- Closing a season freezes its champion in `season_closures.champion`. Later pick fixes or rule changes must not change a crowned champion.
- Registration is invite-only except for the first user, who becomes admin.

## Invariants to check against

1. **The line lives on the game, not the pick.** Grading and display read `games.home_spread` or `games.total` through `currentLine` and `coverMargin`. `picks.spread_at_pick` was removed on purpose. Flag any change that stores or reads a per-pick line.
2. **The line freezes at the deadline.** `pickStillOpen` in `src/jobs/scoreUpdater.js` gates every write to `home_spread` and `total`, for real and mock spreads. Flag any new write to those columns that skips the gate, and any change that lets a live or in-game odds value in. Grading depends on this gate alone.
3. **One rules path for picks.** Deadline, Saturday, first-to-claim, one-per-week, closed-season and consensus rules are enforced server-side. The client may mirror them for display. Flag a new route or script that writes to `picks` without the same checks. The admin "Add a pick" route (`POST /api/admin/picks`) skips the deadline and closed-season checks on purpose and must stay admin-only.
4. **Check-then-write races.** A rule check followed by an `INSERT` can be raced by two requests (two users claiming one game). Look for a unique constraint or an atomic statement backing every claim. The invite code path has a race test (`test/inviteRace.test.js`).
5. **ESPN is not trusted.** Look for assumptions that a field exists, that a game ends `complete`, or that ESPN is reachable. A failed fetch must not wipe or corrupt rows in `games`. A postponed or rescheduled game with a pending pick keeps being followed by event id until the pick settles or voids. Unrelated unfinished games must not be polled forever.
6. **The Odds API budget.** The free tier is 500 credits a month. Flag any new call site. Seeding is throttled, and the admin refresh route is the only on-demand call. Mock mode (empty `ODDS_API_KEY`) is a supported configuration; do not flag it.
7. **Probes stay local.** `/healthz`, `/readyz`, `/api/health` and `/api/status` are public on purpose and must not call ESPN or The Odds API. Liveness never depends on a feed. Readiness fails only on the SQLite check. `/api/status` must not leak odds quota or exception text.
8. **Auth.** Routes that read or write user data need `requireAuth`. Admin actions (invites, password reset, odds refresh, odds quota, link-admin, Add a pick) need `requireAdmin`. Auth is a JWT in an httpOnly cookie. Do not ask for Authorization headers or localStorage tokens. Do not log passwords, hashes, JWTs or `ODDS_API_KEY`. In production the app must refuse to start without a real `JWT_SECRET`.
9. **Login throttle and proxy.** The throttle keys on client IP, so it depends on `TRUST_PROXY`. A change to proxy handling can turn every user into one IP or let a client spoof one.
10. **Schema changes.** `src/db/schema.sql` runs on an existing production database at boot, and `CREATE TABLE IF NOT EXISTS` adds no columns. A new column needs a startup migration in `src/db/index.js` that is safe to run twice, keeps existing rows valid, and does not fail startup silently. New `NOT NULL` columns need a default. SQL must use `query()` with `$1` placeholders, never string concatenation.
11. **Seasons.** Data is keyed by `season`. A query that drops the season filter mixes years, and a rule change must not rewrite a played season. Check leaderboard, history and recap queries especially.
12. **Admin-only data.** Flag any response that exposes another user's data beyond what the app already shows, or lets a normal user change admin state.

## Tests

- A bug fix needs a test that fails without the fix. Ask whether the test would still pass if the fix were reverted. A test that passes either way is a finding.
- Server tests live in `test/*.test.js` (`node:test`). Call `useTempDb()` from `test/helpers/server.js` before importing anything that opens the database, so the test gets a throwaway SQLite file. Use `startServer` and `guardNetwork` for HTTP tests. Component tests are in `client/tests/*.test.jsx` (vitest, jsdom). `npm test` runs both.
- Tests must not call the real ESPN or Odds API, and must not depend on the current date or time zone. Tests that can hang need a timeout.

## Commits and release

- Releases run through semantic-release from commit messages. `feat:` releases a minor, `fix:`, `perf:`, `revert:` and `chore(deps):` a patch, and a `!` or `BREAKING CHANGE:` a major. Flag a PR whose type does not match what it changes, for example a bug fix titled `chore:` that would ship no release.
- Only changes under `src/**`, `client/**`, `package.json`, `package-lock.json` and `Dockerfile` trigger a release (the `paths` filter in `release.yml`). The `Dockerfile` also copies `index.html`, `vite.config.js`, `postcss.config.js` and `public/`, which are not in that filter; flag a change that matters at runtime but touches only those.
- Changes to `.releaserc.json` and to the release or CI workflows need extra care: a mistake can stop releases without any error. Do not "tidy" the `chore(deps)` release rule or the release-notes type list.
- Nobody writes `chore(release):` commits, and releases no longer add one: the tag points at the merged squash commit.

## Dependency PRs (Renovate)

- Read the diff against the PR body. A grouped PR that lists npm updates but only changes a workflow file means the lockfile update failed.
- A bump that changes a major version needs evidence the code was checked against the breaking changes. Express 5, Vite and vitest are the usual trouble spots, and the production-only static and catch-all route code in `src/app.js` is where Express has broken before.
- `@vitejs/plugin-react` and `vite` are peer-linked. They must move together.
- Lockfile-only churn in the top-level `version` field is not a finding.

## Do not flag

- Formatting, comment wording, naming, or the choice between equivalent patterns.
- Missing JSDoc or TypeScript types. The project is plain JavaScript.
- Hand-written SQL with `$1` placeholders. That is the project's pattern and it is parameterized.
- Missing tests, unless a change breaks an existing one or is a bug fix with no regression test.
- Pre-existing problems in code the PR does not touch, unless the PR makes them worse.

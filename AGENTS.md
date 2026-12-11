# Notes for agents

This file is for any coding agent or contributor. It is tool-neutral. Tool-specific files, if any, should only point here.

## What this is

A full-stack Node.js app for a friend group's weekly college football spread picks. Each person claims one game against the spread per week, the picks form a parlay card, and a season leaderboard tracks results.

- **Backend:** `src/`. Express 5 API, SQLite (`node:sqlite`), cron jobs. ESM, plain JavaScript, no TypeScript, no lint script.
- **Frontend:** `client/`. React 19, Vite, Tailwind v4. Built to `dist/` and served as an SPA by Express in production.
- **Scripts:** `scripts/`. One-off ESPN import and repair scripts (`import-2023.js`, `import-2024.js`, `import-2025.js`, `repair-picks.js`).

## Commands

```sh
npm run dev          # API with --watch on :3001 (run Vite separately for the UI, see below)
npm run build        # build the frontend to dist/
npm start            # production server (serves dist/)
npm test             # server tests (node:test, test/) then component tests (vitest, client/tests/)
npm run import-2025  # import a season's games from ESPN
npm run smoke        # build the Docker image, boot it, check probes, SPA and an authed route (needs Docker)
npm run smoke:prod   # same, on a read-only copy of the production database (needs kubectl access)
```

Copy `.env.example` to `.env` first. Leave `ODDS_API_KEY` empty to use mock spreads.

Vite serves the UI on `:5173` and proxies `/api` to Express on `:3001`. Neither port falls back to a free one, so a second checkout running at the same time needs its own `PORT` (in `.env`) and its own Vite port and proxy target (`vite.config.js`).

### Container user

The image runs as uid/gid 1000 (`USER 1000:1000`) with no entrypoint, and `/app/data` is created owned by 1000. That is the cluster standard (pod `runAsUser`/`fsGroup` 1000). An existing volume keeps its ownership and must be writable by uid 1000: in the cluster the pod's `fsGroup` does that, and running the image by hand on a root-owned volume needs a one-time `chown -R 1000:1000` on it (the directory and the database files inside it).

### Deploy smoke tests

`scripts/smoke.sh` is the check that the image works as deployed (the image's own uid 1000, read-only root filesystem, no capabilities, only `/app/data` writable, matching the HelmRelease; it passes no `--user`, so a missing `USER` shows up as the app running as root), which `npm test` cannot tell you because it imports `src/` directly. CI runs it on every PR (the `Smoke test image` job). Run `npm run smoke:prod` before merging anything that touches `src/db/`, the Dockerfile or startup: it streams the live SQLite files out of `psu-parlay-0` with a read-only `tar`, then boots the new image on that copy and checks the migrated database with `integrity_check`. It is local only; production data does not go into CI. Seed copies with `docker cp`, not a bind mount: Docker Desktop on macOS does not share `/var/folders`, so a bind mount there is an empty directory and the app would quietly create a fresh database.

## How it works

### Database

SQLite at `./data/psuparlay.db` (WAL mode), set by `DB_PATH`. The schema is `src/db/schema.sql`. New columns on an existing database come from the startup migrations in `src/db/index.js`, because `CREATE TABLE IF NOT EXISTS` never adds a column. A migration must be safe to run twice and must keep existing rows valid.

SQL goes through `query()` in `src/db/index.js` with `$1` placeholders (it rewrites them to named SQLite parameters). Never concatenate values into SQL.

Key tables: `users` (the first registered user becomes admin), `games`, `picks` (one per user per week and season), `historical_picks` (legacy seasons), `consensus_votes`, `reactions`, `comments`, `parlay_links`, `odds_snapshots`, `push_subscriptions`, `season_closures`.

### Auth

A JWT in an httpOnly cookie, 7-day expiry. `requireAuth` and `requireAdmin` are in `src/middleware/auth.js`. Registration is invite-only except for the first user. In production the app refuses to start without a real `JWT_SECRET`. Login attempts are throttled per client IP (`src/services/loginLimiter.js`), which depends on `TRUST_PROXY` (`src/middleware/trustProxy.js`).

### Picks and grading

- A user claims one game per week. The first to pick a game locks it for everyone else.
- Picks must be Saturday games and lock at 11:30 AM Eastern on that Saturday (`getPickDeadline` in `src/services/results.js`). The server decides this in Eastern time, DST-aware.
- **The line is not stored on the pick.** Grading and display read `games.home_spread` or `games.total` through `currentLine` and `coverMargin` in `src/services/results.js`. The line moves freely until the deadline, then freezes. `pickStillOpen` in `src/jobs/scoreUpdater.js` gates every write to the line, so once the deadline passes nothing may write `home_spread` or `total` for that game. That gate is the only thing protecting grading. `picks.spread_at_pick` was removed on purpose; do not bring back a per-pick line.
- Spread: `diff = (picked_team_score - opponent_score) + spread`. A push is `diff = 0`.
- Totals: `diff = total_scored - line` for over, `diff = line - total_scored` for under.
- Results resolve automatically in `src/services/results.js`.
- A postponed or rescheduled game with a pending pick keeps being followed by ESPN event id until the pick settles or a cutoff passes. Unrelated unfinished games stop being polled after a short window.

### Standings

Ranked by wins, then point differential (cumulative cover margin against the number), then pushes (`src/services/standings.js`). Seasons through 2026 keep the original rule, which also ranked by fewest losses before spread. The rule is chosen per season (`standingsComparator`), so a rule change never rewrites a played season. All-time uses the newer rule. Closing a season freezes its champion in `season_closures.champion`; reopening and closing again re-freezes it.

### Background jobs (`src/jobs/scoreUpdater.js`)

- Every 15 minutes: pull live scores from ESPN and grade completed picks.
- Every 6 hours: refresh spreads from The Odds API, or drift mock spreads when `ODDS_API_KEY` is empty.

The Odds API free tier is 500 credits a month. Seeding is throttled, and the admin refresh route is the only on-demand call. Don't add another call site.

### Health probes

`/healthz` and `/api/health` (liveness), `/readyz` (readiness) and `/api/status` are public on purpose. They must not call ESPN or The Odds API. A failed external feed must not fail liveness, and must not fail readiness except for the SQLite `SELECT 1` check.

### ESPN import scripts

`scripts/` pulls from ESPN's unofficial API:

```
https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?dates=YEAR&week=N&seasontype=2&groups=80&limit=300
```

Games group into weeks by the Saturday of the game (`getWeekSaturday`). `seasonStart` excludes early neutral-site games that ESPN lists in week 1. Don't trust ESPN: a field may be missing, and a fetch may fail.

## Production

- **Where:** the pork3s Kubernetes cluster (the default kubeconfig context, `admin@main`). Namespace `default`, StatefulSet `psu-parlay`, pod `psu-parlay-0`, Service on port 3001. Public at https://psuparlay.porkboi.io through Envoy Gateway (`envoy-external`).
- **Config:** `kubernetes/apps/default/psu-parlay/app/helmrelease.yaml` in the `jimmy-ungerman/pork3s` repo (cloned at `~/code/projects/pork3s`). Flux applies it. Secrets come from the ExternalSecret next to it.
- **Data:** SQLite at `/app/data/psuparlay.db`, on the PVC `config-psu-parlay-0` (`ceph-block`, ReadWriteOnce). The older PVC named `psu-parlay` is not the live one.
- **Image:** `ghcr.io/jimmy-ungerman/psu-parlay`, built and released from `main` by semantic-release.

## Rules for prod

- **Read only.** `kubectl get`, `describe` and `logs` are fine. Use `exec` only for commands that read (`ls`, `cat`), never ones that write.
- **Never change the cluster directly:** no `apply`, `edit`, `patch`, `delete`, `scale` or `rollout restart`, and never write to the prod database with SQL. The kubeconfig has admin rights, so nothing but these rules stops you.
- **Fix data through the app.** To add or backfill a pick, use the admin "Add a pick" form (`POST /api/admin/picks`). It skips the deadline and closed-season checks, grades a pick on a final game immediately, and records `picks.added_by`. A pick inserted by SQL on an already-final game stays `pending` forever, because the score job only grades a game as it finishes. A data fix that has no admin tool needs Jimmy's explicit go-ahead first.
- **Deploys** are a PR in pork3s that bumps the image tag (with its digest) in the helmrelease. Leave the merge to Jimmy.
- **Don't guess about prod.** Read it from the cluster before stating it.

## Reading the prod database

The image has no `sqlite3`. Don't install it in the pod, and don't start a debug pod to mount the PVC: both change prod, and the `ceph-block` volume is already attached to the app's node. Stream the files out instead, then query the copy locally:

```sh
mkdir -p /tmp/prod && kubectl -n default exec psu-parlay-0 -- \
  tar cf - -C /app/data psuparlay.db psuparlay.db-wal | tar xf - -C /tmp/prod
sqlite3 /tmp/prod/psuparlay.db 'PRAGMA integrity_check'
```

- **Take the `-wal` file too.** The app runs SQLite in WAL mode, so recent writes may exist only there. The `.db` file alone can be days behind.
- **The copy isn't atomic.** If `integrity_check` reports anything but `ok`, run it again.
- **Don't write anything in the pod,** not even a backup to `/tmp`.

## Testing against real data

`data/prod-snapshot.db` is a local copy of prod (gitignored). Refresh it with the copy above. The app migrates any database it opens, so copy the snapshot and point `DB_PATH` at the copy rather than at the snapshot itself.

## Working on the code

- **Rules to keep:** the pick rules and the invariants behind them are in `.agents/skills/reviewing-pull-requests/SKILL.md`. Read it before changing picks, games, grading, standings or seasons.
- **Tests:** `npm test` runs the server tests (`node:test`, `test/`) and then the component tests (vitest, `client/tests/`). Each server test calls `useTempDb()` from `test/helpers/server.js` before importing the app, which gives it a throwaway SQLite file. `guardNetwork()` fails a test that reaches ESPN or The Odds API. Give any test that can hang a timeout, so it fails instead.
- **Fixes come with tests.** Write the failing test first, then the fix. Then break the fix on purpose and confirm a test fails.
- **Commit before breaking code on purpose.** Restoring with `git checkout -- src client` also throws away uncommitted real edits.
- **Commits** use Conventional Commits (`type(scope): subject`, imperative, lowercase, no trailing period), because semantic-release reads them to pick the version. `feat` is minor. `fix`, `perf`, `revert` and `chore(deps)` are patch. `docs`, `style`, `refactor`, `test`, `build`, `ci` and other `chore` commits ship nothing. Mark a breaking change with `!` and a `BREAKING CHANGE:` footer. Never write `chore(release):` commits; semantic-release makes them.
- **Release paths:** only changes under `src/**`, `client/**`, `package.json`, `package-lock.json` and `Dockerfile` trigger a release. A fix that only touches `scripts/` or docs ships nothing.
- **Release identity:** the Release workflow pushes the `chore(release)` commit and tag with a GitHub App installation token, minted by `actions/create-github-app-token` from credentials loaded out of 1Password with the `OP_SERVICE_ACCOUNT_TOKEN` repository secret (`op://kube-secrets/github-bot`), the same app and pattern pork3s's Tag workflow uses. `main` is protected by a ruleset that `github-actions[bot]` cannot bypass on a user-owned repo, so releases need all of: the app installed on this repo with Contents, Issues and Pull requests write; the secret; and the app listed as a bypass actor on `main`'s ruleset. If one is missing, the Release run fails at Load Secrets, Generate Token or the semantic-release push check. Run `gh workflow run Release --repo jimmy-ungerman/psuParlay` to test it: with nothing to release it still checks the push. The release commit ends in `[skip ci]`, so it does not start another run.

- **PRs:** branch from `main` and open a PR. Jimmy merges.
- **Review findings** (from Kritika or anyone else): check each one against real behavior, using the prod database or live ESPN data where it matters. Fix the valid ones, say plainly which ones you skip and why, and reply on the PR.

## Tool-specific files

- `.agents/skills/` holds skills in the open `SKILL.md` format. `.kritika.yaml` loads `reviewing-pull-requests` for Kritika reviews.

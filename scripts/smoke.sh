#!/usr/bin/env bash
# Boot the production image the way the cluster does and check that it comes up healthy.
#
#   scripts/smoke.sh                  build the image, run it on an empty database
#   SMOKE_DB=path/to/psuparlay.db scripts/smoke.sh
#                                     run it on a copy of that database (migrations, real rows)
#   SMOKE_IMAGE=ghcr.io/... scripts/smoke.sh
#                                     test an already-built image instead of building one
#
# Unit tests import src/ directly, so they never see a Dockerfile that forgot to COPY a file,
# a probe path that no longer exists, or a migration that fails on real data. This does.
#
# Needs docker, curl and openssl. SMOKE_DB runs also need the sqlite3 CLI on the host (it is
# preinstalled on macOS and on GitHub's ubuntu runners).
set -euo pipefail

cd "$(dirname "$0")/.."

image="${SMOKE_IMAGE:-psu-parlay:smoke}"
name="psu-parlay-smoke-$$"
port="${SMOKE_PORT:-3101}"
metrics_port="${SMOKE_METRICS_PORT:-9191}"
secret="$(openssl rand -hex 24)"
vol="$name-data"
base="http://127.0.0.1:${port}"

cleanup() {
  docker rm -f "$name" "$name-seed" >/dev/null 2>&1 || true
  docker volume rm "$vol" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  echo "--- container logs ---" >&2
  docker logs "$name" >&2 2>&1 || true
  exit 1
}

if [[ -z "${SMOKE_IMAGE:-}" ]]; then
  docker build -q -t "$image" . >/dev/null
fi

docker volume create "$vol" >/dev/null

# The app migrates any database it opens, so it only ever sees a copy. The copy goes in with
# `docker cp`, not a bind mount: Docker Desktop on macOS does not share temp dirs like
# /var/folders, and a bind mount of one is an empty directory the app quietly fills with a
# brand-new database, so the run would test nothing.
if [[ -n "${SMOKE_DB:-}" ]]; then
  docker create --name "$name-seed" -v "$vol:/app/data" "$image" >/dev/null
  docker cp "$SMOKE_DB" "$name-seed:/app/data/psuparlay.db"
  [[ -f "${SMOKE_DB}-wal" ]] && docker cp "${SMOKE_DB}-wal" "$name-seed:/app/data/psuparlay.db-wal"
  docker rm "$name-seed" >/dev/null
fi

# Match the live volume: /app/data is root:1000 mode 2775 and the DB files belong to uid 1000
# (the pod's fsGroup). Without this a root-owned volume would make the hardened run fail.
docker run --rm --user 0 -v "$vol:/app/data" --entrypoint sh "$image" -c \
  'chown 0:1000 /app/data && chmod 2775 /app/data && find /app/data -mindepth 1 -exec chown 1000:1000 {} +'

# NODE_ENV=production comes from the image, so a missing or placeholder JWT_SECRET fails
# the boot here exactly as it would in the cluster.
# Hardened the way the cluster runs it: read-only root filesystem, no capabilities. No --user flag:
# the image's own USER must put the app on uid 1000, so a missing USER shows up as root below.
# Only /app/data is writable, so anything that writes elsewhere fails here and not in the pod.
docker run -d --name "$name" \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -p "127.0.0.1:${port}:3001" \
  -p "127.0.0.1:${metrics_port}:9090" \
  -v "$vol:/app/data" \
  -e JWT_SECRET="$secret" \
  -e DB_PATH=/app/data/psuparlay.db \
  -e CORS_ORIGIN="$base" \
  "$image" >/dev/null

# Same probe the kubelet uses: readiness is the SQLite SELECT 1.
ready=""
for _ in $(seq 1 60); do
  [[ "$(docker inspect -f '{{.State.Running}}' "$name")" == "true" ]] || fail "container exited during boot"
  if curl -fsS "$base/readyz" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ -n "$ready" ]] || fail "/readyz never returned 200"

check() { # check <description> <expected status> <path> [curl args...]
  local desc="$1" want="$2" path="$3"; shift 3
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' "$@" "$base$path")"
  [[ "$got" == "$want" ]] || fail "$desc: GET $path returned $got, wanted $want"
  echo "ok   $desc"
}

app_uid="$(docker exec "$name" sh -c 'sed -n "s/^Uid:[[:space:]]*\([0-9]*\).*/\1/p" /proc/1/status')"
[[ "$app_uid" == "1000" ]] || fail "the app runs as uid $app_uid, wanted 1000 (the image's USER)"
echo "ok   app runs as uid 1000"

check "liveness probe" 200 /healthz
check "readiness probe" 200 /readyz
check "status" 200 /api/status
check "frontend bundle is served" 200 /
check "unknown API path is a JSON 404, not the SPA" 404 /api/nope
check "auth is enforced" 401 /api/leaderboard

# Prometheus scrapes its own port; the public port must not serve it.
curl -fsS "http://127.0.0.1:${metrics_port}/metrics" | grep -q '^# TYPE' || fail "the metrics port returned no Prometheus metrics"
if curl -s "$base/metrics" | grep -q '^# TYPE'; then fail "/metrics is served on the public port"; fi
echo "ok   metrics are on their own port, not the public one"
curl -fsS "$base/" | grep -q '<div id="root"' || fail "/ did not return the built index.html"

# An authenticated read, so a broken query or schema surfaces too.
if [[ -n "${SMOKE_DB:-}" ]]; then
  # Real database: its users already exist, so sign a token for one with this run's secret.
  # First prove the app is on the copy we seeded and not a fresh empty file.
  want_users="$(sqlite3 "$SMOKE_DB" 'SELECT COUNT(*) FROM users')"
  have_users="$(docker exec "$name" node -e \
    "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync(process.env.DB_PATH).prepare('SELECT COUNT(*) c FROM users').get().c)")"
  [[ "$want_users" -gt 0 && "$have_users" == "$want_users" ]] \
    || fail "app sees $have_users users, snapshot has $want_users (a snapshot with no users, or the copy was not seeded)"
  echo "ok   app is running on the seeded database ($have_users users)"
  uid="$(docker exec "$name" node -e \
    "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync(process.env.DB_PATH).prepare('SELECT id FROM users ORDER BY is_admin DESC, id LIMIT 1').get().id)")"
  token="$(docker exec -e UID_="$uid" "$name" node -e \
    "const j=require('jsonwebtoken');console.log(j.sign({userId:Number(process.env.UID_),username:'smoke',isAdmin:true},process.env.JWT_SECRET))")"
  # The newest season with real picks, so the season routes below read real rows.
  season="$(docker exec "$name" node -e \
    "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync(process.env.DB_PATH).prepare('SELECT MAX(season) s FROM picks').get().s ?? 2025)")"
else
  season=2025
  # Empty database: the first registration needs no invite and becomes admin.
  headers="$(curl -fsS -D - -o /dev/null -X POST "$base/api/auth/register" \
    -H 'Content-Type: application/json' \
    -d '{"username":"smoke","password":"smoke-test-pw"}')"
  token="$(sed -n 's/^[Ss]et-[Cc]ookie: token=\([^;]*\).*/\1/p' <<<"$headers" | tr -d '\r')"
  [[ -n "$token" ]] || fail "register did not set an auth cookie"
  echo "ok   register sets a session cookie"
  # Registration is covered above. Now the path players use every day: sign in with the real
  # password (bcrypt.compare, the login route, the cookie). One wrong password first, which
  # is well under the failed-login throttle and is cleared by the good login after it.
  check "authenticated /api/auth/me with the registration cookie" 200 /api/auth/me -H "Cookie: token=$token"
  bad="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$base/api/auth/login" \
    -H 'Content-Type: application/json' -d '{"username":"smoke","password":"not-the-password"}')"
  [[ "$bad" == "401" ]] || fail "login with a wrong password returned $bad, wanted 401"
  echo "ok   login rejects a wrong password"
  headers="$(curl -fsS -D - -o /dev/null -X POST "$base/api/auth/login" \
    -H 'Content-Type: application/json' \
    -d '{"username":"smoke","password":"smoke-test-pw"}')" || fail "POST /api/auth/login with the right password failed"
  token="$(sed -n 's/^[Ss]et-[Cc]ookie: token=\([^;]*\).*/\1/p' <<<"$headers" | tr -d '\r')"
  [[ -n "$token" ]] || fail "login did not set an auth cookie"
  echo "ok   login with a real password"
fi
# Sent by hand: the cookie is Secure in production and curl's jar would withhold it over http.
check "authenticated /api/auth/me" 200 /api/auth/me -H "Cookie: token=$token"
check "authenticated /api/leaderboard" 200 /api/leaderboard -H "Cookie: token=$token"
check "authenticated /api/leaderboard/seasons" 200 /api/leaderboard/seasons -H "Cookie: token=$token"
check "authenticated /api/seasons/$season/status" 200 "/api/seasons/$season/status" -H "Cookie: token=$token"
# These read columns the startup migrations add (picks.added_by, games.status_note, season_closures.champion,
# historical_picks.canonical_team), so a migration that stopped running fails here on real data.
check "season close-check (admin)" 200 "/api/seasons/$season/close-check" -H "Cookie: token=$token"
check "season recap" 200 "/api/seasons/$season/recap" -H "Cookie: token=$token"

# Still serving after all of that, and nothing crashed on the way.
[[ "$(docker inspect -f '{{.State.Running}}' "$name")" == "true" ]] || fail "container died during the checks"
if docker logs "$name" 2>&1 | grep -Eq 'Failed to start|UnhandledPromiseRejection|Uncaught'; then
  fail "container logged a fatal error"
fi

if [[ -n "${SMOKE_DB:-}" ]]; then
  # Stop first so the WAL is checkpointed, then pull the migrated copy back out and check it.
  out="$(mktemp -d)"
  docker stop "$name" >/dev/null
  docker cp "$name:/app/data/psuparlay.db" "$out/psuparlay.db"
  # Migrations may still sit in the WAL; without it the check would read the pre-migration file.
  docker cp "$name:/app/data/psuparlay.db-wal" "$out/psuparlay.db-wal" 2>/dev/null || true
  # Replay the WAL into the main file first so the check judges the committed state.
  # It prints busy|log|checkpointed and exits 0 even when a reader blocked it, so read the busy flag.
  cp_row="$(sqlite3 "$out/psuparlay.db" 'PRAGMA wal_checkpoint(TRUNCATE)')" \
    || { rm -rf "$out"; fail "could not checkpoint the WAL into the copied database"; }
  [[ "${cp_row%%|*}" == "0" ]] || { rm -rf "$out"; fail "the WAL checkpoint was blocked ($cp_row), so the copy was not checked"; }
  [[ "$(sqlite3 "$out/psuparlay.db" 'PRAGMA integrity_check')" == "ok" ]] \
    || { rm -rf "$out"; fail "database copy failed integrity_check after migration"; }
  rm -rf "$out"
  echo "ok   migrated database passes integrity_check"
fi

echo "smoke test passed ($image)"

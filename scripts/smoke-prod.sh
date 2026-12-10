#!/usr/bin/env bash
# Run the smoke test against a copy of the production database.
#
# Streams the live SQLite files out of the pod with a read-only `tar` (nothing is written in
# the cluster), then boots the image you are about to ship on that copy. Local only: production
# data never goes into CI.
set -euo pipefail

cd "$(dirname "$0")/.."

snap="$(mktemp -d)"
trap 'rm -rf "$snap"' EXIT

# The -wal file holds recent writes that the .db file does not have yet.
kubectl -n default exec psu-parlay-0 -- \
  tar cf - -C /app/data psuparlay.db psuparlay.db-wal | tar xf - -C "$snap"

# The copy is not atomic; a torn read shows up here, so retry once before blaming the image.
check() { [[ "$(sqlite3 "$snap/psuparlay.db" 'PRAGMA integrity_check')" == "ok" ]]; }
check || { sleep 2; kubectl -n default exec psu-parlay-0 -- \
  tar cf - -C /app/data psuparlay.db psuparlay.db-wal | tar xf - -C "$snap"; check; } \
  || { echo "snapshot failed integrity_check twice" >&2; exit 1; }

SMOKE_DB="$snap/psuparlay.db" exec scripts/smoke.sh

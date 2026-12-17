#!/usr/bin/env bash
# Starts the indexer from apps/indexer, so relative DB_PATH, DEPLOYMENT_MANIFEST
# and MONITORING_CONFIG resolve as they do for `node dist/main.js` there.
# With LITESTREAM_R2_BUCKET set, restores SQLite history from R2 first and runs
# the indexer under `litestream replicate`, which passes SIGTERM on and makes a
# final sync at shutdown. Without it, runs plain node.
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -z "${LITESTREAM_R2_BUCKET:-}" ]]; then
  exec node dist/main.js
fi

# Litestream needs an absolute path; main.ts reads the same variable.
DB_PATH="${DB_PATH:-mgk-indexer.db}"
[[ "$DB_PATH" = /* ]] || DB_PATH="$PWD/$DB_PATH"
export DB_PATH

# One replica per manifest: a new deployment starts fresh instead of restoring
# history that store.ts would refuse, which would crash-loop the service.
MANIFEST="${DEPLOYMENT_MANIFEST:-../../../deployments/devnet.json}"
export LITESTREAM_REPLICA_PATH="indexer/$(sha256sum "$MANIFEST" | cut -c1-16)"

# History is replayable from chain, so a failed restore must not keep the
# indexer down: drop any partial file and fall back to a full replay.
if ! bin/litestream restore -config litestream.yml -if-db-not-exists -if-replica-exists "$DB_PATH"; then
  echo "litestream restore failed; starting with an empty history" >&2
  rm -f "$DB_PATH" "$DB_PATH-wal" "$DB_PATH-shm"
fi

exec bin/litestream replicate -config litestream.yml -exec "node dist/main.js"

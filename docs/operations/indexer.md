# Read-only indexer and status

Build the SDK and indexer with `pnpm --dir mgk-frontend -F @mgk/sdk build` and
`pnpm --dir mgk-frontend -F indexer build`. Start with
`pnpm --dir mgk-frontend -F indexer start`. No signing keys or trading workers run
in this service.

`DEPLOYMENT_MANIFEST` selects a shared deployment manifest (default:
`deployments/devnet.json`). Every account and `start_slot` must be deployed/set;
pending manifests stop startup. The start slot is inclusive and must precede the
first deployment transaction. `RPC_URL` selects the confirmed RPC endpoint,
`DB_PATH` the persistent SQLite path, and `PORT` defaults to 4000. A database is
bound to its manifest; use a new database for a different deployment.

An empty database replays core-program transactions from the deployment start
slot. On restart the indexer replays from the durable slot cursor. It checks
that RPC retention covers the missing interval before advancing. Unavailable
transactions, timestamps, and invalid settlement receipts hold the cursor for
retry. For a closed settlement the indexer records a gap if neither the database
nor the account data can supply the fills.

The core emits `mgk-settlement-v1` receipts with effective quantities after
reduce-only clipping. The Results account supplies each fill's order identity,
participant, side, and clearing price. Schema upgrades preserve existing rows
and the replay cursor. The indexer serves those rows through existing endpoints
and includes a fill in Arena source history once replay verifies its order ID
and settlement block time.

## Back up and restore Arena history

Render's blueprint mounts `indexer-data` at `/var/data` and sets the production
`DB_PATH` to `/var/data/mgk-indexer.db`. Confirm the running service has that
disk attached and is opening the database on it. Confirm the history and cursor
persist across a controlled restart.

Run the backup command on the running service with a new destination path on
the mounted disk. SQLite's online backup copies committed fills, capture gaps,
and the cursor in one consistent snapshot, including commits in the WAL.

```sh
DB_PATH=/var/data/mgk-indexer.db node mgk-frontend/apps/indexer/dist/backupHistory.js /var/data/mgk-indexer-backup.sqlite
```

After the command exits successfully, copy the snapshot to durable storage
outside the service disk. Record the deployment manifest, snapshot checksum,
and cursor. Keep backups frequent enough that the next interval's transaction
history and settled account data can still be replayed.

Restore a copy of the snapshot to an isolated persistent mount with the indexer
stopped. Use a new database path so it has no old SQLite journal files. Start
the same indexer version with the snapshot's deployment manifest and the
restored database as `DB_PATH`. Save the coverage response and compare the
fills and cursor with the uninterrupted service at the same replay head.
Restart or retry the restored service and confirm the results agree again.

`GET /api/arena/coverage` reports the first captured slot and processed cursor,
the observed RPC head, and the head verified by replay in the current process.
A restored cursor needs a successful replay through the observed head. An RPC
retention or availability failure keeps that interval recoverable while a
provider or newer backup can supply the missing source history.

Settlement gaps carry slot, block time when known, signature, and batch ID. A
recoverable gap holds the cursor for retry. Finalized absence of both settlement
accounts and missing verified source fills makes the gap permanent in replay.
Use each gap's position when assessing a season. Keep finalized weeks before the
gap. The affected week, later weeks in that season, and its season standings
remain unavailable. The next season can qualify from its own verified interval.

Before official scoring, record the running mount and successful restore drill
as release evidence. The blueprint, process health, and replay cursor alone do
not prove that source history survived or that a scoring interval is complete.

`MONITORING_CONFIG` defaults to `deployments/monitoring.json`. Set each keeper,
oracle and maker fee-payer public key before deployment. Null roles report a
critical pending configuration. Floors are decimal lamports: the checked-in fee
floor is 10,000,000 (0.01 SOL) per role; insurance is 1,000,000,000 (1 SOL).

Poll `GET /api/status` externally and alert on its JSON `severity` (`ok`, `warn`,
`critical`), not just HTTP 200. Alert separately when the endpoint cannot be
reached. The response includes `chainTip`, `lastIndexedSlot`, and named `checks`
for `rpc`, `oracle`, `batch`, `makerDepth`, `fees`, `insurance`, `pause`, `indexer`.
Each includes severity and chain-derived details; unavailable checks fail closed.
`GET /health` remains a separate process/storage diagnostic.

Oracle age over 30 seconds warns and over 60 is critical; invalid, future or
high-confidence-error prices are critical. Collecting beyond deadline plus 30
seconds warns. Cleared longer than 120 seconds is critical, measured from the
successful clear transaction. Missing either maker side, fee balances below the
floor, and active pause flags are critical. Insurance below its floor and replay
lag over 150 slots warn. The status route performs only RPC reads and does not
pause, trade, fund, settle, or resolve incidents. The external uptime monitor
and alert channel are configured in the `uptime` block of
`deployments/monitoring.json` (UptimeRobot, 60 s polls of `/api/status`,
email + Slack #mgk-ops). Incident response lives in `docs/runbooks/`.

import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import bs58 from 'bs58';
import type { ArenaAttribution, Liquidation, PortfolioCreation } from './arenaAttribution.js';
import { createPilotStore, type PilotStore } from './arena/pilotStore.js';
import { createFillHistory, FILL_HISTORY_SCHEMA, type FillHistory } from './fillHistory.js';

export interface SyncState {
  processedThroughSlot: number | null;
  lastSuccessfulSyncAt: number | null;
  lastSyncErrorAt: number | null;
  /** Sanitized reason for the last failed sync; cleared by the next committed sync. */
  lastSyncError: string | null;
  /**
   * Highest batch id whose settlement the indexer has committed (null until one is
   * seen). Safe-to-close cursor: a batch at or below it can be closed without the
   * indexer losing its fills.
   */
  settledThroughBatchId: bigint | null;
}

export interface ArenaReferral {
  wallet: string;
  portfolio: string;
  referrer: string;
  slot: number;
}

export interface AttributionCapture {
  capturedFromSlot: number;
  capturedThroughSlot: number;
}

export interface Store {
  db: DB;
  insertFill: ReturnType<DB['prepare']>;
  fillHistory: FillHistory;
  pilot: PilotStore;
  upsertCandle: Record<string, ReturnType<DB['prepare']>>;
  insertBatchEvent: ReturnType<DB['prepare']>;
  upsertMarketState: ReturnType<DB['prepare']>;
  getLatestSlot: ReturnType<DB['prepare']>;
  recompute24hVolume: ReturnType<DB['prepare']>;
  insertPortfolio: ReturnType<DB['prepare']>;
  getPortfolio: ReturnType<DB['prepare']>;
  recordArenaAttribution: (attribution: ArenaAttribution) => void;
  recordAttributionCapture: (fromSlot: number, throughSlot: number) => void;
  getAttributionCapture: () => AttributionCapture | null;
  getArenaAttribution: () => { portfolioCreations: Omit<PortfolioCreation, 'referrer'>[]; referrals: ArenaReferral[]; liquidations: Liquidation[] };
  getWalletAttributionCoverage: (fromSlot?: number, throughSlot?: number) => { complete: boolean; unmatchedPortfolios: string[] };
  getSyncState: () => SyncState;
  updateSyncSuccess: (slot: number, timestampMs: number, settledBatchId?: bigint) => void;
  updateSyncError: (timestampMs: number, message?: string | null) => void;
  setSyncCursor: (slot: number) => void;
  isWritable: () => boolean;
  close: () => void;
}

const FILL_SCHEMA = `
CREATE TABLE IF NOT EXISTS fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fill_index INTEGER NOT NULL DEFAULT 0,
  slot INTEGER NOT NULL,
  batch_id INTEGER NOT NULL,
  instrument_id INTEGER NOT NULL,
  taker_side INTEGER NOT NULL,
  price INTEGER NOT NULL,
  qty INTEGER NOT NULL,
  taker_pubkey BLOB NOT NULL,
  maker_pubkey BLOB NOT NULL,
  tx_signature BLOB NOT NULL,
  is_maker INTEGER NOT NULL DEFAULT 0,
  order_id TEXT,
  block_time INTEGER,
  tx_position INTEGER,
  ix_position INTEGER,
  UNIQUE (tx_signature, slot, batch_id, fill_index)
);
CREATE INDEX IF NOT EXISTS idx_fills_instrument_slot
  ON fills(instrument_id, slot DESC);
`;

const SCHEMA = `
${FILL_SCHEMA}
${FILL_HISTORY_SCHEMA}
CREATE TABLE IF NOT EXISTS candles_1m (
  instrument_id INTEGER NOT NULL,
  open_ts INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  PRIMARY KEY (instrument_id, open_ts)
);

CREATE TABLE IF NOT EXISTS candles_5m (
  instrument_id INTEGER NOT NULL,
  open_ts INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  PRIMARY KEY (instrument_id, open_ts)
);

CREATE TABLE IF NOT EXISTS candles_1h (
  instrument_id INTEGER NOT NULL,
  open_ts INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  PRIMARY KEY (instrument_id, open_ts)
);

CREATE TABLE IF NOT EXISTS batch_events (
  batch_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  phase INTEGER NOT NULL,
  num_commitments INTEGER DEFAULT 0,
  close_slot INTEGER DEFAULT 0,
  vwap REAL DEFAULT 0.0,
  PRIMARY KEY (batch_id, phase)
);

CREATE TABLE IF NOT EXISTS market_state (
  instrument_id INTEGER PRIMARY KEY,
  last_price REAL DEFAULT 0.0,
  mark_price REAL DEFAULT 0.0,
  open_interest_long REAL DEFAULT 0.0,
  open_interest_short REAL DEFAULT 0.0,
  funding_rate REAL DEFAULT 0.0,
  volume_24h REAL DEFAULT 0.0,
  updated_ts INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS portfolios (
  user_pubkey TEXT PRIMARY KEY,
  portfolio_pubkey TEXT NOT NULL,
  created_slot INTEGER NOT NULL,
  created_tx TEXT NOT NULL,
  created_block_time INTEGER
);

CREATE TABLE IF NOT EXISTS arena_referrals (
  wallet TEXT PRIMARY KEY REFERENCES portfolios(user_pubkey),
  referrer TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS arena_attribution_capture (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  captured_from_slot INTEGER NOT NULL,
  captured_through_slot INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS arena_liquidations (
  signature TEXT NOT NULL,
  invocation_index INTEGER NOT NULL,
  victim_portfolio TEXT NOT NULL,
  recipient_portfolio TEXT NOT NULL,
  slot INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  PRIMARY KEY (signature, invocation_index)
);

CREATE TABLE IF NOT EXISTS sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  processed_through_slot INTEGER,
  last_successful_sync_at INTEGER,
  last_sync_error_at INTEGER,
  settled_through_batch_id INTEGER,
  last_sync_error TEXT
);

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
`;

export function createStore(dbPath = ':memory:', deploymentIdentity?: string): Store {
  const db = new Database(dbPath);
  // Bind before migrations or seed rows can erase evidence of unscoped history.
  if (deploymentIdentity !== undefined) {
    try {
      db.transaction(() => {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name: string}[];
        const existing = tables.some(table => table.name === 'deployment_identity')
          ? db.prepare('SELECT manifest FROM deployment_identity WHERE id=1').get() as {manifest: string} | undefined
          : undefined;
        if (existing && existing.manifest !== deploymentIdentity) {
          throw new Error('History disk belongs to a different deployment; use a fresh DB_PATH');
        }
        if (!existing) {
          const nonempty = tables.filter(table => !table.name.startsWith('sqlite_')).some(table =>
            db.prepare(`SELECT 1 FROM "${table.name.replaceAll('"', '""')}" LIMIT 1`).get() !== undefined);
          if (nonempty) throw new Error('Unbound history disk contains data; use a fresh DB_PATH');
          db.exec('CREATE TABLE IF NOT EXISTS deployment_identity (id INTEGER PRIMARY KEY CHECK(id=1), manifest TEXT NOT NULL)');
          db.prepare('INSERT INTO deployment_identity VALUES (1, ?)').run(deploymentIdentity);
        }
      })();
    } catch (error) { db.close(); throw error; }
  }
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  // Rebuild older unique keys without discarding fills or the replay cursor.
  db.transaction(() => {
    const fillSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fills'").get() as {sql: string};
    const columns = new Set((db.prepare('PRAGMA table_info(fills)').all() as {name: string}[]).map(column => column.name));
    if (!/UNIQUE\s*\(tx_signature,\s*slot,\s*batch_id,\s*fill_index\)/.test(fillSchema.sql)) {
      db.exec('ALTER TABLE fills RENAME TO legacy_fills; DROP INDEX IF EXISTS idx_fills_instrument_slot;');
      db.exec(FILL_SCHEMA);
      const sharedColumns = ['id', 'fill_index', 'slot', 'batch_id', 'instrument_id', 'taker_side', 'price', 'qty',
        'taker_pubkey', 'maker_pubkey', 'tx_signature', 'is_maker', 'order_id', 'block_time', 'tx_position', 'ix_position']
        .filter(column => columns.has(column)).join(', ');
      db.exec(`INSERT INTO fills (${sharedColumns}) SELECT ${sharedColumns} FROM legacy_fills; DROP TABLE legacy_fills;`);
    } else {
      if (!columns.has('order_id')) db.exec('ALTER TABLE fills ADD COLUMN order_id TEXT');
      if (!columns.has('block_time')) db.exec('ALTER TABLE fills ADD COLUMN block_time INTEGER');
      // Additive: legacy rows keep their ids and a NULL position until a replay re-derives it.
      if (!columns.has('tx_position')) db.exec('ALTER TABLE fills ADD COLUMN tx_position INTEGER');
      if (!columns.has('ix_position')) db.exec('ALTER TABLE fills ADD COLUMN ix_position INTEGER');
    }
  })();

  // Stores created before CloseSettledBatch lack the safe-to-close cursor.
  const syncColumns = db.prepare('PRAGMA table_info(sync_state)').all() as {name: string}[];
  if (!syncColumns.some(column => column.name === 'settled_through_batch_id')) {
    db.exec('ALTER TABLE sync_state ADD COLUMN settled_through_batch_id INTEGER');
  }
  // Stores created before the failure reason was persisted.
  if (!syncColumns.some(column => column.name === 'last_sync_error')) {
    db.exec('ALTER TABLE sync_state ADD COLUMN last_sync_error TEXT');
  }

  // Keep the configured SOL market queryable before the first fill. The
  // frontend treats this route as a live market-state contract, so an empty
  // market is a valid zero-valued state rather than a 404/error loop.
  db.prepare(`
    INSERT OR IGNORE INTO market_state
      (instrument_id, last_price, mark_price, open_interest_long,
       open_interest_short, funding_rate, volume_24h, updated_ts)
    VALUES (0, 0, 0, 0, 0, 0, 0, 0)
  `).run();

  db.prepare(`
    INSERT OR IGNORE INTO sync_state (id, processed_through_slot, last_successful_sync_at, last_sync_error_at)
    VALUES (1, NULL, NULL, NULL)
  `).run();

  const insertFill = db.prepare(`
    INSERT OR IGNORE INTO fills (slot, batch_id, instrument_id, taker_side, price, qty, taker_pubkey, maker_pubkey, tx_signature, is_maker, fill_index)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertCandle: Record<string, ReturnType<DB['prepare']>> = {};
  for (const resolution of ['1m', '5m', '1h']) {
    upsertCandle[resolution] = db.prepare(`
      INSERT INTO candles_${resolution} (instrument_id, open_ts, open, high, low, close, volume)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(instrument_id, open_ts) DO UPDATE SET
        high = MAX(high, excluded.high),
        low = MIN(low, excluded.low),
        close = excluded.close,
        volume = volume + excluded.volume
    `);
  }

  const insertBatchEvent = db.prepare(`
    INSERT OR IGNORE INTO batch_events (batch_id, ts, phase, num_commitments, close_slot, vwap)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const upsertMarketState = db.prepare(`
    INSERT INTO market_state (instrument_id, last_price, mark_price, open_interest_long, open_interest_short, funding_rate, volume_24h, updated_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(instrument_id) DO UPDATE SET
      last_price = excluded.last_price,
      mark_price = excluded.mark_price,
      open_interest_long = excluded.open_interest_long,
      open_interest_short = excluded.open_interest_short,
      funding_rate = excluded.funding_rate,
      volume_24h = excluded.volume_24h,
      updated_ts = excluded.updated_ts
  `);

  const getLatestSlot = db.prepare(`
    SELECT MAX(slot) as slot FROM fills
  `);

  const recompute24hVolume = db.prepare(`
    UPDATE market_state
    SET volume_24h = COALESCE((
      SELECT SUM(volume) FROM candles_1m
      WHERE instrument_id = market_state.instrument_id
        AND open_ts >= ?
    ), 0)
  `);

  const insertPortfolio = db.prepare(`
    INSERT OR IGNORE INTO portfolios (user_pubkey, portfolio_pubkey, created_slot, created_tx)
    VALUES (?, ?, ?, ?)
  `);

  const portfolioColumns = db.pragma('table_info(portfolios)') as { name: string }[];
  if (!portfolioColumns.some(column => column.name === 'created_block_time')) {
    db.exec('ALTER TABLE portfolios ADD COLUMN created_block_time INTEGER');
  }
  const setPortfolioCreatedTime = db.prepare('UPDATE portfolios SET created_block_time = ? WHERE user_pubkey = ?');
  const insertReferral = db.prepare('INSERT INTO arena_referrals (wallet, referrer) VALUES (?, ?)');
  const insertLiquidation = db.prepare(`
    INSERT INTO arena_liquidations (signature, invocation_index, victim_portfolio, recipient_portfolio, slot, block_time)
    VALUES (@signature, @invocationIndex, @victimPortfolio, @recipientPortfolio, @slot, @blockTime)
    ON CONFLICT (signature, invocation_index) DO NOTHING
  `);
  const upsertAttributionCapture = db.prepare<[number, number]>(`
    INSERT INTO arena_attribution_capture (id, captured_from_slot, captured_through_slot) VALUES (1, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      captured_from_slot = MIN(captured_from_slot, excluded.captured_from_slot),
      captured_through_slot = MAX(captured_through_slot, excluded.captured_through_slot)
    WHERE excluded.captured_from_slot <= captured_through_slot + 1
      AND excluded.captured_through_slot >= captured_from_slot - 1
  `);
  const selectAttributionCapture = db.prepare<[], AttributionCapture>(`
    SELECT captured_from_slot AS capturedFromSlot, captured_through_slot AS capturedThroughSlot
    FROM arena_attribution_capture WHERE id = 1
  `);
  const selectPortfolioCreations = db.prepare<[], Omit<PortfolioCreation, 'referrer'>>(`
    SELECT user_pubkey AS wallet, portfolio_pubkey AS portfolio, created_slot AS slot,
      created_block_time AS blockTime, created_tx AS signature
    FROM portfolios ORDER BY created_slot, rowid
  `);
  const selectReferrals = db.prepare<[], ArenaReferral>(`
    SELECT referrals.wallet, portfolios.portfolio_pubkey AS portfolio, referrals.referrer, portfolios.created_slot AS slot
    FROM arena_referrals AS referrals JOIN portfolios ON portfolios.user_pubkey = referrals.wallet
    ORDER BY portfolios.created_slot, portfolios.rowid
  `);
  const selectLiquidations = db.prepare<[], Liquidation>(`
    SELECT victim_portfolio AS victimPortfolio, recipient_portfolio AS recipientPortfolio,
      slot, block_time AS blockTime, signature, invocation_index AS invocationIndex
    FROM arena_liquidations ORDER BY slot, rowid
  `);
  // Each DFBA result stores the same participant in both legacy role columns.
  const selectFillParticipants = db.prepare<[number, number], { portfolio: Buffer }>(`
    SELECT DISTINCT taker_pubkey AS portfolio FROM fills WHERE slot BETWEEN ? AND ?
  `);
  const selectAttributedPortfolios = db.prepare<[], { portfolio: string }>('SELECT portfolio_pubkey AS portfolio FROM portfolios');

  const getPortfolio = db.prepare(`
    SELECT portfolio_pubkey FROM portfolios WHERE user_pubkey = ?
  `);

  const selectSyncState = db.prepare(`
    SELECT processed_through_slot, last_successful_sync_at, last_sync_error_at, settled_through_batch_id, last_sync_error
    FROM sync_state WHERE id = 1
  `);

  const updateSuccessStmt = db.prepare(`
    UPDATE sync_state
    SET processed_through_slot = CASE
          WHEN processed_through_slot IS NULL THEN ?
          WHEN ? > processed_through_slot THEN ?
          ELSE processed_through_slot
        END,
        last_successful_sync_at = ?,
        last_sync_error = NULL,
        settled_through_batch_id = CASE
          WHEN ? IS NULL THEN settled_through_batch_id
          WHEN settled_through_batch_id IS NULL OR ? > settled_through_batch_id THEN ?
          ELSE settled_through_batch_id
        END
    WHERE id = 1
  `);

  const updateErrorStmt = db.prepare(`
    UPDATE sync_state
    SET last_sync_error_at = ?, last_sync_error = ?
    WHERE id = 1
  `);

  const setCursorStmt = db.prepare(`
    UPDATE sync_state
    SET processed_through_slot = ?
    WHERE id = 1
  `);

  return {
    db,
    insertFill,
    fillHistory: createFillHistory(db),
    upsertCandle,
    insertBatchEvent,
    upsertMarketState,
    getLatestSlot,
    recompute24hVolume,
    pilot: createPilotStore(db),
    insertPortfolio,
    getPortfolio,
    recordArenaAttribution: db.transaction(({ portfolioCreations, liquidations }: ArenaAttribution) => {
      for (const creation of portfolioCreations) {
        const { wallet, portfolio, slot, signature, blockTime, referrer } = creation;
        if (!insertPortfolio.run(wallet, portfolio, slot, signature).changes) continue;
        setPortfolioCreatedTime.run(blockTime, wallet);
        if (referrer) insertReferral.run(wallet, referrer);
      }
      for (const liquidation of liquidations) insertLiquidation.run(liquidation);
    }),
    recordAttributionCapture: (fromSlot, throughSlot) => {
      if (throughSlot >= fromSlot) upsertAttributionCapture.run(fromSlot, throughSlot);
    },
    getAttributionCapture: () => selectAttributionCapture.get() ?? null,
    getArenaAttribution: () => ({ portfolioCreations: selectPortfolioCreations.all(), referrals: selectReferrals.all(), liquidations: selectLiquidations.all() }),
    getWalletAttributionCoverage: (fromSlot = 0, throughSlot = Number.MAX_SAFE_INTEGER) => {
      const attributed = new Set(selectAttributedPortfolios.all().map(row => row.portfolio));
      const unmatchedPortfolios = selectFillParticipants.all(fromSlot, throughSlot)
        .map(row => bs58.encode(row.portfolio)).filter(portfolio => !attributed.has(portfolio)).sort();
      return { complete: unmatchedPortfolios.length === 0, unmatchedPortfolios };
    },
    getSyncState: () => {
      const row = selectSyncState.get() as {
        processed_through_slot: number | null;
        last_successful_sync_at: number | null;
        last_sync_error_at: number | null;
        settled_through_batch_id: number | null;
        last_sync_error: string | null;
      } | undefined;
      return {
        processedThroughSlot: row?.processed_through_slot ?? null,
        lastSuccessfulSyncAt: row?.last_successful_sync_at ?? null,
        lastSyncErrorAt: row?.last_sync_error_at ?? null,
        lastSyncError: row?.last_sync_error ?? null,
        settledThroughBatchId: row?.settled_through_batch_id == null ? null : BigInt(row.settled_through_batch_id),
      };
    },
    updateSyncSuccess: (slot: number, timestampMs: number, settledBatchId?: bigint) => {
      const settled = settledBatchId ?? null;
      updateSuccessStmt.run(slot, slot, slot, timestampMs, settled, settled, settled);
    },
    updateSyncError: (timestampMs: number, message?: string | null) => {
      updateErrorStmt.run(timestampMs, message ?? null);
    },
    setSyncCursor: (slot: number) => {
      setCursorStmt.run(slot);
    },
    isWritable: () => {
      try {
        const test = db.prepare('SELECT 1').get();
        return test !== undefined;
      } catch {
        return false;
      }
    },
    close: () => db.close(),
  };
}

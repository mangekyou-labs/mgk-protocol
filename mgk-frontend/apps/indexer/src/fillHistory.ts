import type { Database } from 'better-sqlite3';
import type { DecodedFill } from './decoder.js';

export interface SettlementGap {
  batchId: string;
  signature: string;
  slot: number;
  blockTime: number | null;
  status: 'recoverable' | 'permanent';
}

export interface VerifiedFill {
  slot: number;
  batch_id: number;
  fill_index: number;
  instrument_id: number;
  taker_side: number;
  price: number;
  qty: number;
  taker_pubkey: Buffer;
  maker_pubkey: Buffer;
  tx_signature: Buffer;
  is_maker: number;
  order_id: string;
  block_time: number;
  /** Canonical position of the settlement within its slot; null for rows stored before it was captured. */
  tx_position: number | null;
  ix_position: number | null;
}

interface ReplayTime {
  slot: number;
  blockTime: number;
}

export const FILL_HISTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS replay_block_times (
  slot INTEGER PRIMARY KEY,
  block_time INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fill_capture (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  captured_from_slot INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settlement_gaps (
  batch_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  slot INTEGER NOT NULL,
  block_time INTEGER,
  status TEXT NOT NULL CHECK (status IN ('recoverable', 'permanent')),
  PRIMARY KEY (batch_id, signature)
);
`;

export function createFillHistory(db: Database) {
  const recordReplayTime = db.prepare('INSERT OR IGNORE INTO replay_block_times VALUES (?, ?)');
  const firstReplayTime = db.prepare('SELECT slot, block_time AS blockTime FROM replay_block_times WHERE slot BETWEEN ? AND ? ORDER BY slot LIMIT 1');
  const lastReplayTime = db.prepare('SELECT slot, block_time AS blockTime FROM replay_block_times WHERE slot BETWEEN ? AND ? ORDER BY slot DESC LIMIT 1');
  const start = db.prepare('INSERT OR IGNORE INTO fill_capture VALUES (1, ?)');
  const coverage = db.prepare('SELECT captured_from_slot AS capturedFromSlot FROM fill_capture WHERE id = 1');
  const record = db.prepare(`
    INSERT INTO settlement_gaps VALUES (@batchId, @signature, @slot, @blockTime, @status)
    ON CONFLICT(batch_id, signature) DO UPDATE SET status = excluded.status, block_time = excluded.block_time
  `);
  const resolve = db.prepare('DELETE FROM settlement_gaps WHERE signature = ? AND batch_id = ?');
  const gaps = db.prepare(`
    SELECT batch_id AS batchId, signature, slot, block_time AS blockTime, status
    FROM settlement_gaps ORDER BY slot, signature, batch_id
  `);
  const insert = db.prepare(`
    INSERT INTO fills (slot, batch_id, instrument_id, taker_side, price, qty, taker_pubkey, maker_pubkey,
      tx_signature, is_maker, fill_index, order_id, block_time, tx_position, ix_position)
    VALUES (@slot, @batchId, @instrumentId, @takerSide, @price, @qty, @takerPubkey, @makerPubkey, @signature,
      @isMaker, @fillIndex, @orderId, @blockTime, @txPosition, @ixPosition)
    ON CONFLICT(tx_signature, slot, batch_id, fill_index) DO NOTHING
  `);
  const verifyExisting = db.prepare(`
    UPDATE fills SET order_id = @orderId, block_time = @blockTime,
      tx_position = COALESCE(tx_position, @txPosition), ix_position = COALESCE(ix_position, @ixPosition)
    WHERE tx_signature = @signature AND slot = @slot AND batch_id = @batchId AND fill_index = @fillIndex
      AND instrument_id = @instrumentId AND taker_side = @takerSide AND price = @price AND qty = @qty
      AND taker_pubkey = @takerPubkey AND maker_pubkey = @makerPubkey AND is_maker = @isMaker
      AND (order_id IS NULL OR order_id = @orderId) AND (block_time IS NULL OR block_time = @blockTime)
      AND (tx_position IS NULL OR @txPosition IS NULL OR tx_position = @txPosition)
      AND (ix_position IS NULL OR @ixPosition IS NULL OR ix_position = @ixPosition)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_fills_verified_time ON fills(block_time)
      WHERE order_id IS NOT NULL AND block_time IS NOT NULL
  `);
  const verifiedFills = db.prepare(`
    SELECT slot, batch_id, fill_index, instrument_id, taker_side, price, qty, taker_pubkey, maker_pubkey,
      tx_signature, is_maker, order_id, block_time, tx_position, ix_position
    FROM fills
    WHERE order_id IS NOT NULL AND block_time >= ? AND block_time < ?
    ORDER BY slot, tx_position, ix_position, fill_index, id
  `);
  // A slot with two or more settlements is ordered only when every row carries its position.
  const unorderedSlots = db.prepare(`
    SELECT slot FROM fills
    WHERE order_id IS NOT NULL AND block_time >= ? AND block_time < ?
    GROUP BY slot
    HAVING COUNT(DISTINCT hex(tx_signature) || ':' || batch_id) > 1
      AND SUM(tx_position IS NULL OR ix_position IS NULL) > 0
    ORDER BY slot
  `).pluck();
  const settlementFills = db.prepare(`
    SELECT fill_index AS fillIndex, qty FROM fills
    WHERE tx_signature = ? AND slot = ? AND batch_id = ?
      AND order_id IS NOT NULL AND block_time IS NOT NULL
    ORDER BY fill_index
  `).safeIntegers();

  return {
    captureFill(fill: DecodedFill): boolean {
      const row = {
        ...fill,
        batchId: Number(fill.batchId),
        price: Number(fill.price),
        qty: Number(fill.qty),
        takerPubkey: Buffer.from(fill.takerPubkey),
        makerPubkey: Buffer.from(fill.makerPubkey),
        signature: Buffer.from(fill.txSignature),
        isMaker: Number(fill.isMaker),
        orderId: fill.orderId.toString(),
        txPosition: fill.txPosition ?? null,
        ixPosition: fill.ixPosition ?? null,
      };
      if (insert.run(row).changes > 0) return true;
      // A restart can revisit fills from an earlier segment of the same slot.
      if (verifyExisting.run(row).changes === 0) throw new Error('Settlement history conflicts with a retained fill');
      return false;
    },
    getVerifiedFills: (fromBlockTime: number, toBlockTime: number) =>
      verifiedFills.all(fromBlockTime, toBlockTime) as VerifiedFill[],
    getUnorderedSlots: (fromBlockTime: number, toBlockTime: number) =>
      unorderedSlots.all(fromBlockTime, toBlockTime) as number[],
    recordReplayTimes(blockTimesMs: ReadonlyMap<number, number>) {
      for (const [slot, timeMs] of blockTimesMs) recordReplayTime.run(slot, timeMs / 1000);
    },
    getReplayTimeBounds(fromSlot: number, throughSlot: number) {
      return {
        first: (firstReplayTime.get(fromSlot, throughSlot) as ReplayTime | undefined) ?? null,
        last: (lastReplayTime.get(fromSlot, throughSlot) as ReplayTime | undefined) ?? null,
      };
    },
    startCapture: (slot: number) => start.run(slot),
    getCoverage: () => ({
      capturedFromSlot: (coverage.get() as {capturedFromSlot: number} | undefined)?.capturedFromSlot ?? null,
      gaps: gaps.all() as SettlementGap[],
    }),
    recordGap: (gap: SettlementGap) => record.run(gap),
    resolveGap: (signature: string, batchId: bigint) => resolve.run(signature, batchId.toString()),
    hasSettlementFills(signature: string, slot: number, batchId: bigint, quantities: bigint[]): boolean {
      const expected = quantities.flatMap((qty, index) => qty > 0n ? [{fillIndex: BigInt(index), qty}] : []);
      const rows = settlementFills.all(Buffer.from(signature), slot, batchId) as {fillIndex: bigint; qty: bigint}[];
      return rows.length === expected.length && rows.every(({fillIndex, qty}, index) =>
        fillIndex === expected[index]!.fillIndex && qty === expected[index]!.qty);
    },
  };
}

export type FillHistory = ReturnType<typeof createFillHistory>;

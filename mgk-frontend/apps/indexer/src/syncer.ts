import { Connection, PublicKey, type ConfirmedSignatureInfo, type VersionedTransactionResponse } from '@solana/web3.js';
import { coreInvocations } from './coreInvocations.js';
import { capturePilotOrders, pilotBook, type PilotBookEvent } from './arena/pilotCapture.js';
import { decodeArenaAttribution, type ArenaAttribution } from './arenaAttribution.js';
import { instructions } from '../../../packages/layout/instructions.js';
import * as sdk from '@mgk/sdk';
import type { Store } from './store.js';
import { decodeBatchEvent, decodeDfbaFills, type BatchEvent, type BatchReading, type DecodedFill as DecodedFillItem } from './decoder.js';
import { aggregateCandles } from './aggregator.js';
import { resultsLayout, decodeAccount } from '../../../packages/layout/index.js';
import type { SettlementGap } from './fillHistory.js';
import { closedSettlementReceipt, settlementQuantities } from './settlementReceipt.js';
import { createHealthTracker, type HealthTracker } from './healthTracker.js';

/** Provider maximum for one getSignaturesForAddress page. */
const SIGNATURE_PAGE_LIMIT = 1000;
/** Concurrent getTransaction requests during replay. */
const TRANSACTION_FETCH_CONCURRENCY = 4;
/** Longest a cached retention floor is trusted before it is re-read. */
const FLOOR_TTL_MS = 5 * 60_000;
/**
 * A cached floor is trusted only while the cursor is at least this far above it.
 * Devnet produces ~2.5 slots/s, so steady pruning cannot advance the floor this far
 * within the TTL; closer than this, the floor is re-read every tick.
 */
const FLOOR_MARGIN_SLOTS = 1_000;

export interface SyncHistoryParams {
  connection: Connection;
  store: Store;
  marketSeed?: string | null;
  corePk: PublicKey;
  matcherPk: PublicKey;
  /** Highest committed slot. Without `untilSignature`, signatures at or below it count as replayed. */
  cursorSlot: number;
  /** Newest signature already replayed by this process; only newer signatures are scanned. */
  untilSignature?: string | null;
  /** Confirmed slot read before the scan; the cursor advances to it once history is caught up. */
  confirmedSlot: number;
  /** Signatures replayed per atomic commit, so progress survives a later failure. */
  segmentSize?: number;
  /**
   * Work held from an earlier failed run. When given, listing resumes after its
   * last listed page and replay continues from its first uncommitted signature;
   * `cursorSlot`, `untilSignature` and `confirmedSlot` are taken from it.
   */
  backlog?: ReplayBacklog | null;
  onFill?: (fill: Record<string, unknown>) => void;
}

/**
 * Replay work that survives a failed run, so a retry neither re-lists pages nor
 * re-fetches committed segments. Held in memory only: a restart lists again from
 * the persisted cursor.
 */
export interface ReplayBacklog {
  /** `untilSignature` the listing started with. */
  until: string | null;
  /** Committed cursor; the backlog is valid only while the store still holds it. */
  cursorSlot: number;
  /** Confirmed slot read before the listing began. Kept, so the final commit cannot pass unlisted signatures. */
  confirmedSlot: number;
  /** Signatures listed so far, newest first. */
  listed: ConfirmedSignatureInfo[];
  /** Pagination point for the next listing page. */
  before?: string;
  newestSeen: string | null;
  listingDone: boolean;
  /** Uncommitted signatures, oldest first; filled when listing is done. */
  pending: ConfirmedSignatureInfo[];
  /** In-slot position of each pending signature, from the oldest-first listing (the canonical settlement order). */
  txPositions: Map<string, number>;
  /**
   * Transactions fetched for the uncommitted segment, by signature. A retry after a
   * failure (usually a 429) fetches only what is missing instead of the whole segment.
   */
  fetched: Map<string, FetchedTransaction>;
}

type FetchedTransaction = NonNullable<Awaited<ReturnType<Connection['getTransaction']>>>;

export function newBacklog(cursorSlot: number, until: string | null, confirmedSlot: number): ReplayBacklog {
  return {until, cursorSlot, confirmedSlot, listed: [], newestSeen: null, listingDone: false, pending: [], txPositions: new Map(), fetched: new Map()};
}

export interface SyncHistoryResult {
  success: boolean;
  txsProcessed: number;
  fillsInserted: number;
  /** Newest signature known to be replayed (committed or already below the cursor), if any. */
  newestSignature: string | null;
  /** Highest slot committed by this run, or null if it committed nothing. */
  committedSlot: number | null;
  /** Work left after a failure, to pass back on retry; null once caught up. */
  backlog: ReplayBacklog | null;
  error?: unknown;
}

/**
 * List core signatures not yet replayed, oldest first (slot order, then in-block order).
 *
 * Gap soundness: a short page is NOT treated as the end of history. Providers may
 * return fewer than `limit` signatures before their history is exhausted, so the
 * walk ends only on positive evidence:
 * - slot mode (`until` null): a signature at or below `cursorSlot` was seen, or
 * - any mode: a page came back empty (nothing older is retained).
 * An empty page alone cannot distinguish "the program has no older signatures" from
 * "the provider pruned them"; the caller closes that hole by proving, before the
 * scan, that the provider's retention floor (`getFirstAvailableBlock`) is at or
 * below `cursorSlot + 1`. Together: every retained signature newer than the cursor
 * was listed, and retention reaches the cursor, so nothing between was lost. (A
 * pruned `until` is harmless under that proof: the provider then ignores it and
 * returns retained history, all of it newer than `until`.)
 *
 * Cost: one extra (empty) page per scan that lists new signatures. An idle tick
 * with `until` set is already a single empty page, so it costs nothing extra.
 */
async function listNewSignatures(connection: Connection, corePk: PublicKey, backlog: ReplayBacklog): Promise<void> {
  const {until, cursorSlot} = backlog;
  // Each page is recorded before the next request, so a failure resumes after it.
  while (!backlog.listingDone) {
    const page = await connection.getSignaturesForAddress(
      corePk, {before: backlog.before, until: until ?? undefined, limit: SIGNATURE_PAGE_LIMIT}, 'confirmed');
    if (page.length === 0) break;
    backlog.newestSeen ??= page[0]!.signature;
    let reachedCursor = false;
    for (const entry of page) {
      if (until === null && entry.slot <= cursorSlot) { reachedCursor = true; break; }
      backlog.listed.push(entry);
    }
    if (reachedCursor) break;
    const next = page.at(-1)!.signature;
    if (next === backlog.before) throw new Error('Signature history did not progress');
    backlog.before = next;
  }
  if (!backlog.listingDone) {
    backlog.listingDone = true;
    backlog.pending = backlog.listed.slice().reverse();
    const perSlot = new Map<number, number>();
    for (const {signature, slot} of backlog.pending) {
      const position = perSlot.get(slot) ?? 0;
      backlog.txPositions.set(signature, position);
      perSlot.set(slot, position + 1);
    }
  }
}

/**
 * Map with bounded concurrency, preserving input order. The first failure stops
 * every worker from starting new calls; in-flight calls drain before rethrowing,
 * so no request outlives the failed tick.
 */
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failure: {error: unknown} | null = null;
  const worker = async () => {
    while (failure === null && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (error) {
        failure ??= {error};
      }
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
  if (failure !== null) throw (failure as {error: unknown}).error;
  return out;
}

/**
 * Whether a settlement whose Batch account is gone was closed by CloseSettledBatch.
 * Its own receipt names the batch it settled; the gone Batch account must be that
 * batch's PDA, and that batch's Results PDA must be one of the instruction's accounts
 * and gone too. Both PDAs are derived for the selected market, or with legacy seeds
 * when none is selected. Returns null when the Results account still exists.
 */
async function closedSettlement(
  params: SyncHistoryParams, ix: {logs: string[]; accountKeyIndexes: number[]}, staticKeys: PublicKey[], batchPk: PublicKey,
): Promise<{batchId: bigint; resultsPk: PublicKey; quantities: bigint[]} | null> {
  const { connection, corePk, matcherPk, marketSeed } = params;
  const {batchId, quantities} = closedSettlementReceipt(ix.logs, corePk.toBase58());
  const context = {marketSeed: marketSeed ?? undefined, coreProgramId: corePk};
  if (!sdk.deriveBatchPda(batchId, corePk, context)[0].equals(batchPk)) throw new Error('Settlement batch does not match its receipt');
  const resultsPk = sdk.deriveResultsPda(batchId, matcherPk, context)[0];
  if (!ix.accountKeyIndexes.some(i => staticKeys[i]?.equals(resultsPk))) throw new Error('Settlement missing results address');
  if (await connection.getAccountInfo(resultsPk, 'confirmed')) return null;
  return {batchId, resultsPk, quantities};
}

interface SettlementCapture {
  batchId: bigint;
  signature: string;
  gap?: SettlementGap;
}

/**
 * Decode the effective settlement fills of one committed core transaction. The id of
 * every batch it settled (closed or not) is appended to `settled`.
 */
async function decodeTransaction(
  params: SyncHistoryParams, txResp: VersionedTransactionResponse, slot: number, signature: string, settled: SettlementCapture[],
  attribution: ArenaAttribution, pilotEvents: PilotBookEvent[], txPosition: number,
): Promise<DecodedFillItem[]> {
  const { connection, corePk, matcherPk } = params;
  if (!txResp.meta) throw new Error('Transaction metadata unavailable');
  if (txResp.meta.err) return [];
  const decoded: DecodedFillItem[] = [];
  const msg = txResp.transaction.message;
  const invocations = coreInvocations(msg, txResp.meta, corePk, params.marketSeed);
  decodeArenaAttribution(invocations, msg, corePk, params.marketSeed, slot, txResp.blockTime ?? null, signature, attribution);
  capturePilotOrders(pilotBook(corePk, matcherPk, params.marketSeed), txResp, signature, invocations, pilotEvents);
  for (const [ixPosition, ix] of invocations.entries()) {
    if (!ix.success || ix.data[0] !== instructions.core.SettleBatch.disc) continue;
    const staticKeys = Array.from({length: ix.keys.length}, (_, i) => ix.keys.get(i)!);

    const batchIdx = ix.accountKeyIndexes[0];
    const batchPk = batchIdx === undefined ? undefined : staticKeys[batchIdx];
    if (!batchPk) throw new Error('Settlement missing batch address');
    const batchInfo = await connection.getAccountInfo(batchPk, 'confirmed');
    if (!batchInfo) {
      // CloseSettledBatch closes a settled Batch together with its Results.
      // Only that pair counts as closed; the fills are no longer readable on
      // chain (the receipt carries quantities only), so the settle is skipped.
      const closed = await closedSettlement(params, ix, staticKeys, batchPk);
      if (closed === null) throw new Error('Settlement batch unavailable');
      const {batchId, resultsPk, quantities} = closed;
      if (params.store.fillHistory.hasSettlementFills(signature, slot, batchId, quantities)) {
        settled.push({batchId, signature});
        continue;
      }
      const gap: SettlementGap = {batchId: batchId.toString(), signature, slot, blockTime: txResp.blockTime ?? null, status: 'recoverable'};
      // A confirmed read can land before account closure is finalized. Until
      // finalized absence is established, hold this segment for another read.
      const finalized = await connection.getMultipleAccountsInfo(
        [batchPk, resultsPk], {commitment: 'finalized', minContextSlot: slot},
      ).catch(() => null);
      if (finalized?.length !== 2 || !finalized.every(account => account === null)) {
        params.store.fillHistory.recordGap(gap);
        throw new Error('Settlement account closure is not yet verified; cursor held for retry');
      }
      settled.push({batchId, signature, gap: {...gap, status: 'permanent'}});
      continue;
    }
    if (!batchInfo.owner.equals(corePk)) throw new Error('Settlement batch unavailable or wrong owner');
    const batch = decodeAccount('Batch', batchInfo.data);
    if (params.marketSeed && !sdk.deriveBatchPda(batch.batchId, corePk, {marketSeed: params.marketSeed})[0].equals(batchPk)) throw new Error('Settlement batch outside selected market');
    if (batch.status !== 3) throw new Error('Settlement batch not settled');
    const resultsIdx = ix.accountKeyIndexes[3];
    const resultsPk = resultsIdx === undefined ? undefined : staticKeys[resultsIdx];
    if (!resultsPk) throw new Error('Settlement missing results address');
    if (params.marketSeed) {
      const expected = sdk.deriveResultsPda(batch.batchId, matcherPk, {marketSeed: params.marketSeed, coreProgramId: corePk})[0];
      if (!expected.equals(resultsPk)) throw new Error('Settlement results outside selected market');
    }
    const accInfo = await connection.getAccountInfo(resultsPk, 'confirmed');
    if (!accInfo || !accInfo.owner.equals(matcherPk)) throw new Error('Settlement results unavailable or wrong owner');
    const results = sdk.state.decodeResults(accInfo.data);
    if (!results.spent || results.batchId !== batch.batchId) throw new Error('Settlement results not spent or batch mismatch');
    const quantities = settlementQuantities(ix.logs, corePk.toBase58(), batch.batchId, results.fills.map(f => f.qty));
    const adjusted = Uint8Array.from(accInfo.data);
    // Wire offsets come from the frozen shared results contract.
    const view = new DataView(adjusted.buffer);
    for (let i = 0; i < quantities.length; i++) view.setBigUint64(resultsLayout.headerSize + i * resultsLayout.fillSize + 40, quantities[i]!, true);
    if (txResp.blockTime == null || !Number.isSafeInteger(txResp.blockTime)) throw new Error('Settlement block time unavailable');
    decoded.push(...decodeDfbaFills(adjusted, slot, batch.batchId, 0, signature, txResp.blockTime)
      .map(fill => ({...fill, txPosition, ixPosition})));
    settled.push({batchId: batch.batchId, signature});
  }
  return decoded;
}

/** Commit fills, candles, attribution and both cursors atomically; broadcast only newly inserted fills. */
function commitSegment(
  store: Store, fills: DecodedFillItem[], blockTimes: Map<number, number>, cursorSlot: number, captureFromSlot: number,
  onFill?: (fill: Record<string, unknown>) => void, settled: SettlementCapture[] = [], attribution?: ArenaAttribution, pilotEvents: PilotBookEvent[] = [],
): number {
  const settledThrough = settled.reduce<bigint | undefined>((max, {batchId}) => max === undefined || batchId > max ? batchId : max, undefined);
  const newlyInsertedFills: DecodedFillItem[] = [];
  const now = Date.now();
  store.db.transaction(() => {
    for (const fill of fills) {
      if (store.fillHistory.captureFill(fill)) {
        newlyInsertedFills.push(fill);
        aggregateCandles(store, [{
          instrumentId: fill.instrumentId,
          timestampMs: blockTimes.get(fill.slot)!,
          price: fill.price,
          qty: fill.qty,
        }]);
      }
    }
    if (attribution) store.recordArenaAttribution(attribution);
    store.pilot.record(pilotEvents, blockTimes.size ? Math.max(...blockTimes.values()) / 1000 : null);
    store.recordAttributionCapture(captureFromSlot, cursorSlot);
    for (const {batchId, signature, gap} of settled) {
      if (gap) store.fillHistory.recordGap(gap);
      else store.fillHistory.resolveGap(signature, batchId);
    }
    store.fillHistory.recordReplayTimes(blockTimes);
    if (cursorSlot >= captureFromSlot) store.fillHistory.startCapture(captureFromSlot);
    store.updateSyncSuccess(cursorSlot, now, settledThrough);
  })();

  // Retries cannot duplicate broadcasts: only rows this commit inserted are sent.
  if (onFill) {
    for (const fill of newlyInsertedFills) {
      onFill({
        slot: fill.slot,
        batch_id: Number(fill.batchId),
        instrument_id: fill.instrumentId,
        taker_side: fill.takerSide,
        price: Number(fill.price),
        qty: Number(fill.qty),
        taker_pubkey: Buffer.from(fill.takerPubkey),
        maker_pubkey: Buffer.from(fill.makerPubkey),
        tx_signature: Buffer.from(fill.txSignature, 'utf-8'),
        is_maker: fill.isMaker ? 1 : 0,
      });
    }
  }
  return newlyInsertedFills.length;
}

/**
 * Replay core-program history by signature: list signatures newer than the
 * cursor, fetch each committed transaction, decode settlements oldest first and
 * commit fills + candles + cursor atomically per segment. Any RPC failure,
 * missing transaction or decode fault holds the cursor at the last committed
 * segment, so a gap never looks like replayed history.
 */
export async function syncHistory(params: SyncHistoryParams): Promise<SyncHistoryResult> {
  const { connection, store, corePk, onFill } = params;
  const segmentSize = Math.max(1, params.segmentSize ?? SIGNATURE_PAGE_LIMIT);
  const backlog = params.backlog ?? newBacklog(params.cursorSlot, params.untilSignature ?? null, params.confirmedSlot);
  const {confirmedSlot} = backlog;
  const captureFromSlot = backlog.cursorSlot + 1;
  let cursorSlot = backlog.cursorSlot;
  let newestSignature = params.untilSignature ?? backlog.until;
  let committedSlot: number | null = null;
  let txsProcessed = 0;
  let fillsInserted = 0;

  try {
    await listNewSignatures(connection, corePk, backlog);
    const {pending} = backlog;
    if (pending.length === 0) {
      newestSignature = backlog.newestSeen ?? newestSignature;
      cursorSlot = Math.max(cursorSlot, confirmedSlot);
      commitSegment(store, [], new Map(), cursorSlot, captureFromSlot);
      return {success: true, txsProcessed, fillsInserted, newestSignature, committedSlot: cursorSlot, backlog: null};
    }

    while (pending.length > 0) {
      const segment = pending.slice(0, segmentSize);
      const committed = segment.filter(entry => entry.err === null);
      const {fetched} = backlog;
      const txs = await mapBounded(committed, TRANSACTION_FETCH_CONCURRENCY, async entry => {
        const cached = fetched.get(entry.signature);
        if (cached) return cached;
        const tx = await connection.getTransaction(entry.signature, {
          commitment: 'confirmed', maxSupportedTransactionVersion: 1, ...{encoding: 'json'},
        });
        if (tx) fetched.set(entry.signature, tx);
        return tx;
      });

      const fills: DecodedFillItem[] = [];
      const settled: SettlementCapture[] = [];
      const blockTimes = new Map<number, number>();
      const attribution: ArenaAttribution = { portfolioCreations: [], liquidations: [] };
      const pilotEvents: PilotBookEvent[] = [];
      for (let i = 0; i < committed.length; i++) {
        const entry = committed[i]!;
        const tx = txs[i];
        if (!tx) throw new Error(`Transaction ${entry.signature} unavailable; cursor held for retry`);
        if (tx.slot !== entry.slot) throw new Error(`Transaction ${entry.signature} slot mismatch`);
        if (tx.blockTime != null && Number.isSafeInteger(tx.blockTime)) blockTimes.set(entry.slot, tx.blockTime * 1000);
        fills.push(...await decodeTransaction(params, tx, entry.slot, entry.signature, settled, attribution, pilotEvents,
          backlog.txPositions.get(entry.signature)!));
      }

      // A slot may straddle segments; only commit through the last complete slot.
      const last = segment.at(-1)!;
      const following = pending[segment.length];
      const throughSlot = following === undefined
        ? Math.max(confirmedSlot, last.slot)
        : following.slot === last.slot ? last.slot - 1 : last.slot;
      cursorSlot = Math.max(cursorSlot, throughSlot);
      fillsInserted += commitSegment(store, fills, blockTimes, cursorSlot, captureFromSlot, onFill, settled, attribution, pilotEvents);
      txsProcessed += committed.length;
      newestSignature = last.signature;
      committedSlot = cursorSlot;
      pending.splice(0, segment.length);
      for (const entry of committed) fetched.delete(entry.signature);
      backlog.cursorSlot = cursorSlot;
    }
    return {success: true, txsProcessed, fillsInserted, newestSignature, committedSlot, backlog: null};
  } catch (error) {
    store.updateSyncError(Date.now(), describeSyncError(error));
    return {success: false, txsProcessed, fillsInserted, newestSignature, committedSlot, backlog, error};
  }
}

const SYNC_ERROR_MAX_CHARS = 200;

/**
 * Short, secret-free failure reason for healthz. RPC errors can echo the endpoint
 * URL, and provider keys ride in its query string, so URLs and key-like
 * parameters are dropped before the text is stored or served.
 */
export function describeSyncError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const clean = raw
    // With a scheme, or a bare host followed by a path or query (keys ride in either).
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\b(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?[/?#]\S*/gi, '<url>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
    // `name=value`, `name: value`, JSON `"name":"value"`, and `api-key value`.
    .replace(/["']?[\w-]*(?:key|token|secret)[\w-]*["']?\s*[=:]\s*["']?[^\s"',;}&]+["']?/gi, '<redacted>')
    .replace(/\bapi[-_]?key\s+\S+/gi, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > SYNC_ERROR_MAX_CHARS ? `${clean.slice(0, SYNC_ERROR_MAX_CHARS - 1)}…` : clean;
}

export interface SyncerConfig {
  connection: Connection;
  store: Store;
  marketSeed?: string | null;
  coreProgramId: string;
  matcherProgramId: string;
  startSlot?: number;
  pollIntervalMs?: number;
  /** Fallback batch poll; core log notifications refresh batch state immediately. */
  batchPollIntervalMs?: number;
  onFill?: (fill: Record<string, unknown>) => void;
  onBatchEvent?: (event: BatchEvent & Pick<BatchReading, 'slot' | 'collectionWindowSlots'>) => void;
  /** Signatures replayed per atomic commit (default one listing page). */
  segmentSize?: number;
  /** Clock for retry backoff (default Date.now). */
  now?: () => number;
}

/** First retry delay after a failed sync; doubles per consecutive failure. */
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

export interface SyncerRuntimeHealth {
  /** Replay head verified in this process, including after restoring a backup. */
  verifiedReplayHeadSlot?: number | null;
  rpcSlot: number | null;
  rpcReachable: boolean | null;
  processedThroughSlot: number | null;
  lastSuccessfulSyncAt: number | null;
  lastSyncErrorAt: number | null;
  lastSyncError: string | null;
  lastHeartbeat: number | null;
  subscriptions: { core: boolean };
  lastBatch: { batchId: number; phase: number; ts: number } | null;
  inFlight: boolean;
}

export interface Syncer {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  triggerSync: () => Promise<void>;
  getRuntimeHealth: () => SyncerRuntimeHealth;
  getHealthTracker: () => HealthTracker;
  getBatchReading: () => BatchReading | null;
}

export function createSyncer(config: SyncerConfig): Syncer {
  const {
    connection,
    store,
    coreProgramId,
    matcherProgramId,
    startSlot = 0,
    pollIntervalMs = 30_000,
    batchPollIntervalMs = 15_000,
    onFill,
    onBatchEvent,
    segmentSize,
    now = Date.now,
  } = config;

  const corePk = new PublicKey(coreProgramId);
  const matcherPk = new PublicKey(matcherProgramId);

  const healthTracker = createHealthTracker();

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let batchPollTimer: ReturnType<typeof setInterval> | null = null;
  let coreListenerId: number | null = null;

  let inFlight = false;
  let pendingScan = false;

  let rpcSlot: number | null = null;
  let verifiedReplayHeadSlot: number | null = null;
  let rpcReachable: boolean | null = null;
  let lastHeartbeat: number | null = null;
  let lastBatch: { batchId: number; phase: number; ts: number } | null = null;

  let lastBatchId: bigint | null = null;
  let lastPhase: number | null = null;

  // Newest replayed core signature; steady-state scans fetch only newer ones.
  let newestSignature: string | null = null;
  // Provider retention floor. It rises as the provider prunes, so the cached value
  // is trusted only while fresh and well below the cursor (see retentionCovers).
  let floor: {slot: number; readAt: number} | null = null;
  // Replay work held across a failed tick (see ReplayBacklog).
  let backlog: ReplayBacklog | null = null;
  // Consecutive failed syncs and when scheduled syncs may run again.
  let failures = 0;
  let retryAt = 0;

  function recordFailure(message: string): void {
    store.updateSyncError(Date.now(), message);
    healthTracker.recordPollFailure();
    failures++;
    retryAt = now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
  }

  /** Log- and timer-driven sync; skipped while backing off after a failure. */
  function scheduledSync(): void {
    if (now() < retryAt) return;
    void triggerSync();
  }

  /** Whether the provider still retains `slot`; re-reads the floor when the cache cannot prove it. */
  async function retentionCovers(slot: number): Promise<boolean> {
    const readAt = Date.now();
    const trusted = floor !== null && readAt - floor.readAt < FLOOR_TTL_MS && slot - floor.slot >= FLOOR_MARGIN_SLOTS;
    if (!trusted) floor = {slot: await connection.getFirstAvailableBlock(), readAt};
    return floor!.slot <= slot;
  }

  const runtimeSubscriptions = {
    core: false,
  };

  let batchPollInFlight = false;
  let batchPollPending = false;

  /** Single-flight batch refresh; a request during a read schedules one more read. */
  async function pollBatchState(): Promise<void> {
    if (batchPollInFlight) {
      batchPollPending = true;
      return;
    }
    batchPollInFlight = true;
    try {
      do {
        batchPollPending = false;
        await readBatchState();
      } while (batchPollPending);
    } finally {
      batchPollInFlight = false;
    }
  }

  let batchReading: BatchReading | null = null;

  async function readBatchState(): Promise<void> {
    try {
      const batchPdaOf = (id: bigint) => sdk.deriveBatchPda(id, corePk, {marketSeed: config.marketSeed})[0];
      const [registryPda] = sdk.deriveRegistryPda(corePk,{marketSeed:config.marketSeed});
      // Most refreshes see the same batch move phase, so read the registry and
      // the last known batch together; a new batch costs one more read.
      const known = lastBatchId;
      const { context, value: accounts } = await connection.getMultipleAccountsInfoAndContext(
        known === null ? [registryPda] : [registryPda, batchPdaOf(known)]);
      const regData = accounts[0];
      if (!regData?.owner.equals(corePk)) return;

      const registry = sdk.state.decodeRegistry(new Uint8Array(regData.data));
      const batchId = registry.batchIdCounter - 1n;
      if (batchId < 0n || (known != null && batchId < known)) return;

      const address = batchPdaOf(batchId);
      const current = batchId === known
        ? { context, value: [accounts[1]] }
        : await connection.getMultipleAccountsInfoAndContext([address], { minContextSlot: context.slot });
      const batchData = current.value[0];
      if (!batchData?.owner.equals(corePk)) return;

      const batch = sdk.state.decodeBatch(new Uint8Array(batchData.data));
      if (batch.batchId !== batchId || current.context.slot < (batchReading?.slot ?? 0)) return;

      const collectionWindowSlots = registry.tMaxSlots.toString();
      const ts = Date.now();
      const publish = (state: sdk.state.BatchState, slot: number) => {
        const event = decodeBatchEvent(state);
        if (state.batchId !== lastBatchId || state.status !== lastPhase) {
          store.insertBatchEvent.run([
            Number(event.batchId),
            event.ts,
            event.phase,
            event.numCommitments,
            Number(event.closeSlot),
            Number(event.vwap) / 1e6,
          ]);
        }
        onBatchEvent?.({ ...event, ts, slot, collectionWindowSlots });
        lastBatchId = state.batchId;
        lastPhase = state.status;
      };

      // Settlement opens the next batch atomically. The old batch in this
      // same read can carry the clearing result even if Cleared was skipped.
      const previous = accounts[1];
      if (known != null && known + 1n === batchId && previous?.owner.equals(corePk)) {
        const settled = sdk.state.decodeBatch(new Uint8Array(previous.data));
        if (settled.batchId === known && settled.status === sdk.state.BatchStatus.Settled) {
          publish(settled, context.slot);
        }
      }

      batchReading = {
        batch,
        address: address.toBase58(),
        registryAddress: registryPda.toBase58(),
        slot: current.context.slot,
        ts,
        collectionWindowSlots,
      };
      if (batchId !== lastBatchId || batch.status !== lastPhase) {
        lastBatch = { batchId: Number(batchId), phase: batch.status, ts };
      }
      publish(batch, current.context.slot);
    } catch {
      // Best-effort batch state update
    }
  }

  async function triggerSync(): Promise<void> {
    if (inFlight) {
      pendingScan = true;
      return;
    }

    inFlight = true;
    lastHeartbeat = Date.now();

    try {
      do {
        pendingScan = false;

        let currentConfirmedSlot: number;
        try {
          currentConfirmedSlot = await connection.getSlot('confirmed');
          rpcSlot = currentConfirmedSlot;
          rpcReachable = true;
          lastHeartbeat = Date.now();
          // Reachability only: reconciliation is recorded once a sync commits.
          healthTracker.recordPollSuccess();
        } catch (error) {
          rpcReachable = false;
          recordFailure(describeSyncError(error));
          break;
        }

        const committed = store.getSyncState().processedThroughSlot;
        const cursor = committed ?? startSlot - 1;
        if (currentConfirmedSlot < cursor) {
          recordFailure('RPC head is behind the persisted history cursor');
          break;
        }
        // A persisted cursor is history committed by an earlier run: seed the
        // tracker with it so a restart reports lag instead of warming.
        if (committed !== null && healthTracker.getLastReconciledSlot() === null) {
          healthTracker.recordReconciliation(committed);
        }
        // A held backlog is valid only while nothing else moved the cursor.
        if (backlog !== null && backlog.cursorSlot !== cursor) backlog = null;

        // An archival gap must never masquerade as successfully replayed history:
        // the scan's end-of-history proof needs retention down to the cursor.
        if (!await retentionCovers(cursor + 1)) {
          recordFailure(`Provider retention no longer covers slot ${cursor + 1}`);
          break;
        }

        const resumed = backlog !== null;
        const result = await syncHistory({
          connection,
          store,
          marketSeed: config.marketSeed,
          corePk,
          matcherPk,
          cursorSlot: cursor,
          untilSignature: newestSignature,
          confirmedSlot: currentConfirmedSlot,
          segmentSize,
          backlog,
          onFill,
        });
        newestSignature = result.newestSignature;
        backlog = result.backlog;
        lastHeartbeat = Date.now();
        if (result.committedSlot !== null) healthTracker.recordReconciliation(result.committedSlot);

        if (!result.success) {
          const reason = describeSyncError(result.error);
          console.error('History replay paused after slot', store.getSyncState().processedThroughSlot ?? cursor, reason);
          recordFailure(reason);
          break;
        }
        verifiedReplayHeadSlot = result.committedSlot;
        failures = 0;
        retryAt = 0;
        // A resumed backlog commits only up to the confirmed slot it read before the
        // failure; rescan now so the cursor reaches the current tip.
        if (resumed) pendingScan = true;
      } while (pendingScan);
    } catch (error) {
      recordFailure(describeSyncError(error));
    } finally {
      inFlight = false;
    }
  }

  return {
    async start() {
      lastHeartbeat = Date.now();

      // Core logs only: the matcher runs only by CPI from core, so a matcher
      // subscription would deliver every such transaction twice and pay for a
      // second, empty rescan each time.
      try {
        coreListenerId = connection.onLogs(
          corePk,
          () => {
            // Batch phase changes only through core transactions.
            scheduledSync();
            void pollBatchState();
          },
          'confirmed',
        );
        runtimeSubscriptions.core = true;
      } catch {
        runtimeSubscriptions.core = false;
      }

      // Fallback poll loop; log notifications drive normal syncs.
      pollTimer = setInterval(scheduledSync, pollIntervalMs);

      // Fallback batch poll loop
      batchPollTimer = setInterval(() => {
        void pollBatchState();
      }, batchPollIntervalMs);

      // Initial runs
      void pollBatchState();
      await triggerSync();
    },

    async stop() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (batchPollTimer) {
        clearInterval(batchPollTimer);
        batchPollTimer = null;
      }

      if (coreListenerId !== null) {
        try {
          await connection.removeOnLogsListener(coreListenerId);
        } catch {
          // ignore
        }
        coreListenerId = null;
      }
      runtimeSubscriptions.core = false;
    },

    triggerSync,

    getRuntimeHealth(): SyncerRuntimeHealth {
      const syncState = store.getSyncState();
      return {
        rpcSlot,
        verifiedReplayHeadSlot,
        rpcReachable,
        processedThroughSlot: syncState.processedThroughSlot,
        lastSuccessfulSyncAt: syncState.lastSuccessfulSyncAt,
        lastSyncErrorAt: syncState.lastSyncErrorAt,
        lastSyncError: syncState.lastSyncError,
        lastHeartbeat,
        subscriptions: { ...runtimeSubscriptions },
        lastBatch,
        inFlight,
      };
    },

    getBatchReading: () => batchReading,

    getHealthTracker(): HealthTracker {
      return healthTracker;
    },
  };
}

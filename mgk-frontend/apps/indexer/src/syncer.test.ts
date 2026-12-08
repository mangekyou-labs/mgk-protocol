import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { WebSocketServer } from 'ws';
import { broadcastBatch } from './ws.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, MessageV0, PublicKey } from '@solana/web3.js';
import { createStore } from './store.js';
import { createSyncer, describeSyncError } from './syncer.js';
import { arenaCoverageRoutes } from './rest/arenaCoverage.js';
import { batchRoutes, candlesRoutes, tradesRoutes } from './rest/routes.js';
import type { BatchEvent } from './decoder.js';
import { layouts } from '../../../packages/layout/index.js';
import { instructions } from '../../../packages/layout/instructions.js';
import * as sdk from '@mgk/sdk';

const corePk = new PublicKey('9gr1GDrBF8MQMGSsbHYnUMTkvpzNLANiP5ZHhDKKAaDT');
const matcherPk = new PublicKey('68MQqdugxZQA2F8GahhWZEusPnHbrfAXjqq2V9VCz8tK');
const payer = Keypair.generate().publicKey;

interface LedgerTx { signature: string; slot: number; err: unknown; response: unknown }

function message(keys: PublicKey[], disc: number, accountKeyIndexes: number[] = []) {
  return new MessageV0({
    header: {numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1},
    staticAccountKeys: keys, recentBlockhash: PublicKey.default.toBase58(),
    compiledInstructions: [{programIdIndex: 1, accountKeyIndexes, data: Uint8Array.of(disc)}],
    addressTableLookups: [],
  });
}

/** A core transaction that is not a settlement. */
function plainTx(signature: string, slot: number, err: unknown = null): LedgerTx {
  return {signature, slot, err, response: {slot, blockTime: 1_700_000_000 + slot,
    meta: {err, logMessages: [`Program ${corePk} invoke [1]`, `Program ${corePk} success`], innerInstructions: [], loadedAddresses: {writable: [], readonly: []}},
    transaction: {signatures: [signature], message: message([payer, corePk], 0)}}};
}

/** A settlement of `batchId` whose one effective fill has quantity `qty`. */
function settleTx(
  signature: string, slot: number, batchId: bigint, qty: bigint, accounts: Map<string, unknown>,
  opts: {pdaId?: bigint; order?: 'standard' | 'shuffled'} = {},
): LedgerTx {
  // Legacy (no market seed) PDAs, so a closed settlement can be checked against its receipt.
  const pdaId = opts.pdaId ?? batchId;
  const batch = sdk.deriveBatchPda(pdaId, corePk)[0], results = sdk.deriveResultsPda(pdaId, matcherPk, {coreProgramId: corePk})[0];
  const batchData = Buffer.alloc(layouts.Batch.size); batchData[0] = layouts.Batch.discriminator!; batchData[1] = 1;
  batchData.writeBigUInt64LE(batchId, 8); batchData[16] = 3;
  const resultsData = Buffer.alloc(51 + 58); resultsData[0] = 8; resultsData[1] = 1;
  resultsData.writeBigUInt64LE(batchId, 8); resultsData[16] = 1; resultsData.writeUInt16LE(1, 49);
  resultsData.fill(22, 51, 83); resultsData.writeBigUInt64LE(9007199254740999n, 83);
  resultsData.writeBigUInt64LE(qty, 91); resultsData.writeBigInt64LE(100_000_000n, 99);
  const receipt = Buffer.alloc(18); receipt.writeBigUInt64LE(batchId); receipt.writeUInt16LE(1, 8); receipt.writeBigUInt64LE(qty, 10);
  accounts.set(batch.toBase58(), {owner: corePk, data: batchData});
  accounts.set(results.toBase58(), {owner: matcherPk, data: resultsData});
  return {signature, slot, err: null, response: {slot, blockTime: 1_700_000_000 + slot,
    meta: {err: null, innerInstructions: [], loadedAddresses: {writable: [], readonly: []}, logMessages: [
      `Program ${corePk} invoke [1]`,
      `Program data: ${Buffer.from('mgk-settlement-v1').toString('base64')} ${receipt.toString('base64')}`,
      `Program ${corePk} success`]},
    transaction: {signatures: [signature], message: opts.order === 'shuffled'
      // Results stored first in the message and referenced from a non-standard account slot.
      ? message([results, corePk, matcherPk, batch], instructions.core.SettleBatch.disc, [3, 1, 2, 2, 0])
      : message([batch, corePk, matcherPk, results], instructions.core.SettleBatch.disc, [0, 1, 2, 3])}}};
}

/**
 * Fake RPC over an ordered (oldest first) core-program ledger that counts every call.
 * Models provider retention: transactions below `state.firstAvailable` are pruned, and an
 * unknown (or pruned) `until` is ignored, as agave does. `pageCap` models a provider that
 * returns short pages before its history is exhausted.
 */
function fakeRpc(ledger: LedgerTx[], options: {slot: number; firstAvailable?: number; accounts?: Map<string, unknown>; pageCap?: number}) {
  const calls: Record<string, number> = {};
  const count = (method: string) => { calls[method] = (calls[method] ?? 0) + 1; };
  const state = {
    slot: options.slot,
    ledger,
    firstAvailable: options.firstAvailable ?? 0,
    finalizedReadAvailable: true,
    /** Every getSignaturesForAddress options object, in call order. */
    signatureQueries: [] as {before?: string; until?: string; limit?: number}[],
    /** Return a value (or throw) to override getTransaction for a signature; undefined falls through. */
    failTransaction: null as null | ((signature: string) => unknown),
    failSignatures: null as null | (() => void),
  };
  const retained = () => state.ledger.filter(t => t.slot >= state.firstAvailable);
  const connection = {
    getSlot: async () => { count('getSlot'); return state.slot; },
    getFirstAvailableBlock: async () => { count('getFirstAvailableBlock'); return state.firstAvailable; },
    getSignaturesForAddress: async (address: PublicKey, opts: {before?: string; until?: string; limit?: number} = {}) => {
      count('getSignaturesForAddress');
      state.signatureQueries.push({...opts});
      state.failSignatures?.();
      if (!address.equals(corePk)) throw new Error('unexpected address');
      let newestFirst = [...retained()].reverse();
      if (opts.before) newestFirst = newestFirst.slice(newestFirst.findIndex(t => t.signature === opts.before) + 1);
      if (opts.until) { const i = newestFirst.findIndex(t => t.signature === opts.until); if (i >= 0) newestFirst = newestFirst.slice(0, i); }
      const limit = Math.min(opts.limit ?? 1000, options.pageCap ?? Infinity);
      return newestFirst.slice(0, limit).map(t => ({signature: t.signature, slot: t.slot, err: t.err, memo: null, blockTime: null}));
    },
    getTransaction: async (signature: string) => {
      count('getTransaction');
      if (state.failTransaction) { const r = state.failTransaction(signature); if (r !== undefined) return r; }
      return retained().find(t => t.signature === signature)?.response ?? null;
    },
    getAccountInfo: async (pk: PublicKey) => { count('getAccountInfo'); return options.accounts?.get(pk.toBase58()) ?? null; },
    getMultipleAccountsInfo: async (keys: PublicKey[]) => {
      count('getMultipleAccountsInfo');
      if (!state.finalizedReadAvailable) throw new Error('Minimum context slot has not been reached');
      return keys.map(key => options.accounts?.get(key.toBase58()) ?? null);
    },
    onLogs: vi.fn().mockReturnValue(1),
    removeOnLogsListener: vi.fn().mockResolvedValue(undefined),
  };
  const total = () => Object.values(calls).reduce((a, b) => a + b, 0);
  const reset = () => { for (const k of Object.keys(calls)) delete calls[k]; state.signatureQueries.length = 0; };
  return {connection: connection as never, calls, total, reset, state};
}

function syncerFor(rpc: ReturnType<typeof fakeRpc>, store = createStore(':memory:'), extra: {
  startSlot?: number; onFill?: (f: Record<string, unknown>) => void; now?: () => number; segmentSize?: number; pollIntervalMs?: number;
} = {}) {
  const syncer = createSyncer({connection: rpc.connection, store, coreProgramId: corePk.toBase58(), matcherProgramId: matcherPk.toBase58(),
    startSlot: extra.startSlot ?? 100, onFill: extra.onFill, now: extra.now, segmentSize: extra.segmentSize, pollIntervalMs: extra.pollIntervalMs});
  return {syncer, store};
}

/** `count` plain core transactions, two per slot, starting at `firstSlot`. */
function ledgerOf(count: number, firstSlot = 100, prefix = 'sig'): LedgerTx[] {
  return Array.from({length: count}, (_, i) => plainTx(`${prefix}-${i}`, firstSlot + Math.floor(i / 2)));
}

describe('syncer - signature-driven history replay', () => {
  it('replays an empty store across multiple signature pages back to the start slot', async () => {
    const ledger = [plainTx('before-start', 50), ...ledgerOf(2500)];
    const rpc = fakeRpc(ledger, {slot: 5000});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(rpc.calls.getTransaction).toBe(2500);
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    store.close();
  });

  it('resumes from the committed cursor without refetching replayed transactions', async () => {
    const accounts = new Map<string, unknown>();
    const ledger = [settleTx('old', 150, 1n, 5n, accounts), settleTx('new', 151, 2n, 7n, accounts)];
    const rpc = fakeRpc(ledger, {slot: 200, accounts});
    const store = createStore(':memory:');
    store.updateSyncSuccess(150, 1_700_000_000_000);
    const fills: Record<string, unknown>[] = [];
    const {syncer} = syncerFor(rpc, store, {onFill: f => fills.push(f)});
    await syncer.triggerSync();
    expect(rpc.calls.getTransaction).toBe(1);
    expect(fills.map(f => f.batch_id)).toEqual([2]);
    expect(store.getSyncState().processedThroughSlot).toBe(200);
    store.close();
  });

  it('replays oldest to newest, preserving slot order and in-block order', async () => {
    const accounts = new Map<string, unknown>();
    // Ledger order is chain order: slot 300 holds batches 1 then 2; slot 301 holds batch 3.
    const ledger = [settleTx('a', 300, 1n, 1n, accounts), settleTx('b', 300, 2n, 2n, accounts), settleTx('c', 301, 3n, 3n, accounts)];
    const rpc = fakeRpc(ledger, {slot: 400, accounts});
    const fills: Record<string, unknown>[] = [];
    const {syncer, store} = syncerFor(rpc, undefined, {onFill: f => fills.push(f)});
    await syncer.triggerSync();
    expect(fills.map(f => [f.slot, f.batch_id, f.qty])).toEqual([[300, 1, 1], [300, 2, 2], [301, 3, 3]]);
    expect(store.db.prepare('SELECT count(*) AS n FROM candles_1m').get()).toEqual({n: 1});
    store.close();
  });

  it('skips failed transactions without fetching them', async () => {
    const accounts = new Map<string, unknown>();
    const failed = settleTx('failed', 120, 9n, 9n, accounts);
    failed.err = {InstructionError: [0, {Custom: 1}]};
    const rpc = fakeRpc([failed, settleTx('ok', 121, 1n, 4n, accounts)], {slot: 130, accounts});
    const fills: Record<string, unknown>[] = [];
    const {syncer, store} = syncerFor(rpc, undefined, {onFill: f => fills.push(f)});
    await syncer.triggerSync();
    expect(rpc.calls.getTransaction).toBe(1);
    expect(fills.map(f => f.batch_id)).toEqual([1]);
    expect(store.getSyncState().processedThroughSlot).toBe(130);
    store.close();
  });

  it.each([
    ['a missing transaction', (rpc: ReturnType<typeof fakeRpc>) => { rpc.state.failTransaction = sig => sig === 'sig-3' ? null : undefined; }],
    ['a getTransaction 429', (rpc: ReturnType<typeof fakeRpc>) => { rpc.state.failTransaction = sig => { if (sig === 'sig-3') throw new Error('429 Too Many Requests'); }; }],
    ['a signature-page 429', (rpc: ReturnType<typeof fakeRpc>) => { rpc.state.failSignatures = () => { throw new Error('429 Too Many Requests'); }; }],
  ])('holds the cursor and records a poll failure on %s', async (_name, inject) => {
    const rpc = fakeRpc(ledgerOf(6), {slot: 500});
    inject(rpc);
    const store = createStore(':memory:');
    store.updateSyncSuccess(99, 1_700_000_000_000);
    const {syncer} = syncerFor(rpc, store);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(99);
    expect(store.getSyncState().lastSyncErrorAt).not.toBeNull();
    expect(syncer.getHealthTracker().snapshot(500).status).toBe('degraded');

    // The next tick retries the held range and catches up.
    rpc.state.failTransaction = null; rpc.state.failSignatures = null;
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(500);
    store.close();
  });

  it('refuses to replay from a cursor older than the archival floor', async () => {
    const rpc = fakeRpc(ledgerOf(4), {slot: 500, firstAvailable: 1000});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBeNull();
    expect(rpc.calls.getSignaturesForAddress).toBeUndefined();
    store.close();
  });

  it('advances the slot cursor to the pre-scan confirmed slot when there are no new transactions', async () => {
    const rpc = fakeRpc(ledgerOf(4), {slot: 500});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(500);
    rpc.state.slot = 900;
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(900);
    store.close();
  });

  it('picks up new transactions on the next tick and never moves the cursor backwards', async () => {
    const accounts = new Map<string, unknown>();
    const rpc = fakeRpc([settleTx('first', 100, 1n, 1n, accounts)], {slot: 500, accounts});
    const fills: Record<string, unknown>[] = [];
    const {syncer, store} = syncerFor(rpc, undefined, {onFill: f => fills.push(f)});
    await syncer.triggerSync();
    // A late-indexed transaction below the cursor still arrives via the signature scan.
    rpc.state.ledger.push(settleTx('second', 480, 2n, 2n, accounts));
    rpc.state.slot = 520;
    await syncer.triggerSync();
    expect(fills.map(f => f.batch_id)).toEqual([1, 2]);
    expect(store.getSyncState().processedThroughSlot).toBe(520);
    store.close();
  });

  it('keeps committed progress when a later segment fails', async () => {
    const store = createStore(':memory:');
    const rpc = fakeRpc(ledgerOf(2500), {slot: 5000});
    rpc.state.failTransaction = sig => { if (sig === 'sig-2200') throw new Error('429 Too Many Requests'); };
    const {syncer} = syncerFor(rpc, store);
    await syncer.triggerSync();
    // Segments 1-2 (sig-0..sig-1999, slots 100..1099) committed before sig-2200 failed.
    expect(store.getSyncState().processedThroughSlot).toBe(1099);

    rpc.state.failTransaction = null;
    rpc.reset();
    await syncer.triggerSync();
    // Only the part of the failed segment not fetched before the 429 is fetched again.
    expect(rpc.calls.getTransaction).toBeLessThan(500);
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    store.close();
  });
});

/** Let fire-and-forget callbacks (onLogs handlers) settle. */
async function flush() {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}

describe('syncer - resumable replay', () => {
  it('resumes a listing that failed mid-walk from the last listed page', async () => {
    const rpc = fakeRpc(ledgerOf(3000), {slot: 5000});
    let n = 0;
    rpc.state.failSignatures = () => { if (++n === 2) throw new Error('429 Too Many Requests'); };
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBeNull();

    rpc.reset();
    await syncer.triggerSync();
    // The first page (sig-2999..sig-2000) is not listed again.
    expect(rpc.state.signatureQueries[0]?.before).toBe('sig-2000');
    expect(rpc.calls.getTransaction).toBe(3000);
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    store.close();
  });

  it('retries a failed segment without re-listing signatures and marks committed segments reconciled', async () => {
    const rpc = fakeRpc(ledgerOf(2500), {slot: 5000});
    rpc.state.failTransaction = sig => { if (sig === 'sig-2200') throw new Error('429 Too Many Requests'); };
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(1099);
    expect(syncer.getHealthTracker().getLastReconciledSlot()).toBe(1099);

    rpc.state.failTransaction = null;
    rpc.reset();
    await syncer.triggerSync();
    // The held segments are not re-listed; the only listing is the tip rescan after resuming.
    expect(rpc.calls.getSignaturesForAddress).toBe(1);
    expect(rpc.state.signatureQueries[0]?.until).toBe('sig-2499');
    // Only the part of the failed segment not fetched before the 429 is fetched again.
    expect(rpc.calls.getTransaction).toBeLessThan(500);
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    store.close();
  });

  it('retries a failed segment without re-fetching the transactions it already fetched', async () => {
    const rpc = fakeRpc(ledgerOf(1000), {slot: 5000});
    const served = new Set<string>();
    rpc.state.failTransaction = sig => { if (sig === 'sig-900') throw new Error('429 Too Many Requests'); served.add(sig); return undefined; };
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBeNull();
    expect(served.size).toBeGreaterThanOrEqual(900);

    const refetched: string[] = [];
    rpc.state.failTransaction = sig => { if (served.has(sig)) refetched.push(sig); return undefined; };
    rpc.reset();
    await syncer.triggerSync();
    expect(refetched).toEqual([]);
    expect(rpc.calls.getTransaction).toBe(1000 - served.size);
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    store.close();
  });

  it('reaches the current tip in the same trigger after resuming a pre-outage backlog', async () => {
    const rpc = fakeRpc(ledgerOf(3000), {slot: 5000});
    let n = 0;
    rpc.state.failSignatures = () => { if (++n === 2) throw new Error('429 Too Many Requests'); };
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBeNull();

    rpc.state.ledger = [...rpc.state.ledger, ...ledgerOf(4, 5100, 'late')];
    rpc.state.slot = 5200;
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(5200);
    store.close();
  });

  it('discards a held backlog when the committed cursor moved underneath it', async () => {
    const rpc = fakeRpc(ledgerOf(2500), {slot: 5000});
    rpc.state.failTransaction = sig => { if (sig === 'sig-2200') throw new Error('429 Too Many Requests'); };
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    store.setSyncCursor(1200);

    rpc.state.failTransaction = null;
    rpc.reset();
    await syncer.triggerSync();
    expect(rpc.calls.getSignaturesForAddress).toBeGreaterThan(0);
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    store.close();
  });

  it('backs off scheduled syncs after a failure while a direct trigger still runs', async () => {
    let t = 1_000_000;
    const rpc = fakeRpc(ledgerOf(4), {slot: 500});
    rpc.state.failSignatures = () => { throw new Error('429 Too Many Requests'); };
    const {syncer, store} = syncerFor(rpc, undefined, {now: () => t, pollIntervalMs: 3_600_000});
    await syncer.start();
    const onCoreLogs = (rpc.connection as unknown as {onLogs: {mock: {calls: [unknown, () => void][]}}}).onLogs.mock.calls[0]![1];
    expect(rpc.calls.getSlot).toBe(1);

    t += 4_999;
    onCoreLogs(); await flush();
    expect(rpc.calls.getSlot).toBe(1);

    t += 1;
    onCoreLogs(); await flush();
    expect(rpc.calls.getSlot).toBe(2);

    // Second failure doubles the delay; a direct trigger bypasses it.
    t += 9_999;
    onCoreLogs(); await flush();
    expect(rpc.calls.getSlot).toBe(2);
    await syncer.triggerSync();
    expect(rpc.calls.getSlot).toBe(3);

    // Success clears the backoff.
    rpc.state.failSignatures = null;
    t += 20_000;
    onCoreLogs(); await flush();
    // The resumed sync plus its tip rescan.
    expect(rpc.calls.getSlot).toBe(5);
    expect(store.getSyncState().processedThroughSlot).toBe(500);
    onCoreLogs(); await flush();
    expect(rpc.calls.getSlot).toBe(6);
    await syncer.stop();
    store.close();
  });

  it('records a sanitized failure reason and clears it on success', async () => {
    const rpc = fakeRpc(ledgerOf(4), {slot: 500});
    rpc.state.failSignatures = () => { throw new Error('429 Too Many Requests from https://rpc.example/v1?api-key=SECRET'); };
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    const reason = syncer.getRuntimeHealth().lastSyncError;
    expect(reason).toContain('429 Too Many Requests');
    expect(reason).not.toContain('rpc.example');
    expect(reason).not.toContain('SECRET');
    expect(store.getSyncState().lastSyncError).toBe(reason);

    rpc.state.failSignatures = null;
    await syncer.triggerSync();
    expect(syncer.getRuntimeHealth().lastSyncError).toBeNull();
    store.close();
  });

  it('stays warming when the slot read succeeds but nothing was committed', async () => {
    const rpc = fakeRpc(ledgerOf(4), {slot: 500});
    rpc.state.failSignatures = () => { throw new Error('429 Too Many Requests'); };
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(syncer.getHealthTracker().getLastReconciledSlot()).toBeNull();
    expect(syncer.getHealthTracker().snapshot(500).status).toBe('warming');
    store.close();
  });
});

/** Drop the Batch and Results accounts of a settlement, as CloseSettledBatch does. */
function closeAccountsOf(tx: LedgerTx, accounts: Map<string, unknown>, which: 'both' | 'batch' | 'results' = 'both') {
  const msg = (tx.response as {transaction: {message: MessageV0}}).transaction.message;
  const keys = msg.staticAccountKeys, ix = msg.compiledInstructions[0]!.accountKeyIndexes;
  if (which !== 'results') accounts.delete(keys[ix[0]!]!.toBase58());
  for (const i of ix) {
    const pk = keys[i]!.toBase58();
    if (which !== 'batch' && (accounts.get(pk) as {owner?: PublicKey} | undefined)?.owner?.equals(matcherPk)) accounts.delete(pk);
  }
}

it('verifies a matching legacy fill when replay revisits it without inserting it again', async () => {
  const accounts = new Map<string, unknown>();
  const rpc = fakeRpc([settleTx('revisited', 150, 2n, 5n, accounts)], {slot: 200, accounts});
  const store = createStore(':memory:');
  const onFill = vi.fn();
  const {syncer} = syncerFor(rpc, store, {onFill});
  try {
    store.insertFill.run([150, 2, 0, 1, 100_000_000, 5, Buffer.alloc(32, 22), Buffer.alloc(32, 22), Buffer.from('revisited'), 0, 0]);
    expect(store.fillHistory.getVerifiedFills(1700000000, 1700000200)).toHaveLength(0);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(200);
    expect(store.fillHistory.getVerifiedFills(1700000000, 1700000200)).toMatchObject([
      {batch_id: 2, order_id: '9007199254740999', block_time: 1700000150},
    ]);
    expect(onFill).not.toHaveBeenCalled();
  } finally {
    store.close();
  }
});

it('restores a live backup, verifies the interval to the head, and matches uninterrupted replay', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mgk-restore-'));
  const livePath = join(directory, 'history.sqlite');
  const restoredPath = join(directory, 'restored.sqlite');
  const liveStore = createStore(livePath, 'devnet-test');
  const accounts = new Map<string, unknown>();
  const ledger = [settleTx('captured', 149, 1n, 3n, accounts)];
  const rpc = fakeRpc(ledger, {slot: 149, accounts});
  const live = syncerFor(rpc, liveStore).syncer;
  try {
    await live.triggerSync();
    await liveStore.db.backup(restoredPath);
    // Replay can no longer read this settlement's accounts. The snapshot must
    // already contain its source fill and run from the backed-up cursor.
    closeAccountsOf(ledger[0]!, accounts);
    ledger.push(settleTx('after-backup', 150, 2n, 5n, accounts));
    rpc.state.slot = 200;
    await live.triggerSync();

    const restoredStore = createStore(restoredPath, 'devnet-test');
    const restored = syncerFor(rpc, restoredStore).syncer;
    const liveAPI = Fastify(), restoredAPI = Fastify();
    try {
      await arenaCoverageRoutes(liveAPI, liveStore, live.getRuntimeHealth);
      await arenaCoverageRoutes(restoredAPI, restoredStore, restored.getRuntimeHealth);
      await tradesRoutes(liveAPI, liveStore);
      await tradesRoutes(restoredAPI, restoredStore);
      await candlesRoutes(liveAPI, liveStore);
      await candlesRoutes(restoredAPI, restoredStore);
      const report = async () => (await restoredAPI.inject({url: '/api/arena/coverage'})).json();
      expect(await report()).toMatchObject({status: 'recoverable', processedThroughSlot: 149, verifiedReplayHeadSlot: null});

      rpc.state.firstAvailable = 151;
      await restored.triggerSync();
      expect(await report()).toMatchObject({status: 'recoverable', processedThroughSlot: 149, replayHeadSlot: 200});
      rpc.state.firstAvailable = 150;
      rpc.state.failTransaction = signature => signature === 'after-backup' ? null : undefined;
      await restored.triggerSync();
      expect(await report()).toMatchObject({status: 'recoverable', processedThroughSlot: 149, verifiedReplayHeadSlot: null});
      expect((await restoredAPI.inject({url: '/api/markets/0/trades'})).json().trades).toHaveLength(1);

      rpc.state.failTransaction = null;
      await restored.triggerSync();
      await restored.triggerSync();
      for (const url of ['/api/arena/coverage', '/api/markets/0/trades', '/api/markets/0/candles?resolution=1m&from=0&to=1700000200000']) {
        const actual = await restoredAPI.inject({url});
        expect(actual.statusCode).toBe(200);
        expect(actual.json()).toEqual((await liveAPI.inject({url})).json());
      }
      expect(await report()).toMatchObject({
        status: 'verified', capturedFromSlot: 100, processedThroughSlot: 200, verifiedReplayHeadSlot: 200, gaps: [],
        attribution: {
          status: 'incomplete', capturedFromSlot: 100, capturedThroughSlot: 200,
          unmatchedPortfolios: expect.arrayContaining([expect.any(String)]),
        },
      });
    } finally {
      await liveAPI.close();
      await restoredAPI.close();
      restoredStore.close();
    }
  } finally {
    liveStore.close();
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('syncer - settlements whose accounts were closed (CloseSettledBatch)', () => {
  it('replays past a settlement whose Batch and Results were both closed without stalling', async () => {
    const accounts = new Map<string, unknown>();
    const closed = settleTx('closed', 150, 1n, 5n, accounts);
    const ledger = [closed, settleTx('live', 151, 2n, 7n, accounts)];
    closeAccountsOf(closed, accounts);
    const rpc = fakeRpc(ledger, {slot: 200, accounts});
    const fills: Record<string, unknown>[] = [];
    const {syncer, store} = syncerFor(rpc, createStore(':memory:'), {onFill: f => fills.push(f)});
    await syncer.triggerSync();
    expect(fills.map(f => f.batch_id)).toEqual([2]);
    expect(store.getSyncState().processedThroughSlot).toBe(200);
    store.close();
  });

  it('reports recoverable and permanent gaps without changing earlier coverage', async () => {
    const accounts = new Map<string, unknown>();
    const prior = settleTx('prior', 149, 1n, 3n, accounts);
    const closed = settleTx('closed', 150, 2n, 5n, accounts);
    const ledger = [prior];
    const rpc = fakeRpc(ledger, {slot: 149, accounts});
    const {syncer, store} = syncerFor(rpc);
    const app = Fastify();
    await arenaCoverageRoutes(app, store, syncer.getRuntimeHealth);
    const coverage = async () => (await app.inject({url: '/api/arena/coverage'})).json();
    try {
      await syncer.triggerSync();
      expect(await coverage()).toMatchObject({status: 'verified', capturedFromSlot: 100, processedThroughSlot: 149, gaps: []});
      ledger.push(closed);
      rpc.state.slot = 200;
      closeAccountsOf(closed, accounts);
      rpc.state.finalizedReadAvailable = false;
      await syncer.triggerSync();
      expect(await coverage()).toMatchObject({
        status: 'recoverable', capturedFromSlot: 100, processedThroughSlot: 149,
        gaps: [{batchId: '2', signature: 'closed', slot: 150, blockTime: 1700000150, status: 'recoverable'}],
      });
      rpc.state.finalizedReadAvailable = true;
      await syncer.triggerSync();
      expect(await coverage()).toMatchObject({
        status: 'incomplete', capturedFromSlot: 100, processedThroughSlot: 200,
        gaps: [{batchId: '2', signature: 'closed', slot: 150, blockTime: 1700000150, status: 'permanent'}],
      });
      await syncer.triggerSync();
      expect((await coverage()).gaps).toHaveLength(1);
    } finally {
      await app.close();
      store.close();
    }
  });

  it('still holds the cursor when only one of the pair is missing', async () => {
    for (const which of ['batch', 'results'] as const) {
      const accounts = new Map<string, unknown>();
      const tx = settleTx('half', 150, 1n, 5n, accounts);
      closeAccountsOf(tx, accounts, which);
      const rpc = fakeRpc([tx], {slot: 200, accounts});
      const {syncer, store} = syncerFor(rpc);
      await syncer.triggerSync();
      expect(store.getSyncState().processedThroughSlot).toBeNull();
      store.close();
    }
  });

  it('holds the cursor when the receipt names a batch whose PDA is not the closed account (legacy market)', async () => {
    const accounts = new Map<string, unknown>();
    // Accounts are batch 9's PDAs, but the receipt says batch 1 was settled.
    const tx = settleTx('mismatch', 150, 1n, 5n, accounts, {pdaId: 9n});
    closeAccountsOf(tx, accounts);
    const rpc = fakeRpc([tx], {slot: 200, accounts});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBeNull();
    expect(store.getSyncState().settledThroughBatchId).toBeNull();
    store.close();
  });

  it('finds the closed Results account by its derived address, not by account position', async () => {
    const accounts = new Map<string, unknown>();
    const tx = settleTx('shuffled', 150, 3n, 5n, accounts, {order: 'shuffled'});
    closeAccountsOf(tx, accounts);
    // Account slot 3 now holds the (live) matcher program, not the Results PDA.
    accounts.set(matcherPk.toBase58(), {owner: PublicKey.default, data: Buffer.alloc(0)});
    const rpc = fakeRpc([tx], {slot: 200, accounts});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(200);
    expect(store.getSyncState().settledThroughBatchId).toBe(3n);
    store.close();
  });

  it('still holds the cursor when a closed settlement carries no receipt for its batch', async () => {
    const accounts = new Map<string, unknown>();
    const tx = settleTx('noreceipt', 150, 1n, 5n, accounts);
    closeAccountsOf(tx, accounts);
    (tx.response as {meta: {logMessages: string[]}}).meta.logMessages = [`Program ${corePk} invoke [1]`, `Program ${corePk} success`];
    const rpc = fakeRpc([tx], {slot: 200, accounts});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBeNull();
    store.close();
  });
});

describe('syncer - safe-to-close cursor', () => {
  it('tracks the highest settled batch it has committed, closed or live', async () => {
    const accounts = new Map<string, unknown>();
    const closed = settleTx('closed', 150, 4n, 5n, accounts);
    closeAccountsOf(closed, accounts);
    const rpc = fakeRpc([closed, settleTx('live', 151, 5n, 7n, accounts)], {slot: 200, accounts});
    const {syncer, store} = syncerFor(rpc);
    expect(store.getSyncState().settledThroughBatchId).toBeNull();
    await syncer.triggerSync();
    expect(store.getSyncState().settledThroughBatchId).toBe(5n);
    store.close();
  });

  it('counts a settlement whose accounts were closed', async () => {
    const accounts = new Map<string, unknown>();
    const closed = settleTx('closed', 150, 4n, 5n, accounts);
    closeAccountsOf(closed, accounts);
    const rpc = fakeRpc([closed], {slot: 200, accounts});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().settledThroughBatchId).toBe(4n);
    store.close();
  });

  it('does not advance past a settlement it could not commit', async () => {
    const accounts = new Map<string, unknown>();
    const tx = settleTx('half', 150, 4n, 5n, accounts);
    closeAccountsOf(tx, accounts, 'batch');
    const rpc = fakeRpc([tx], {slot: 200, accounts});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(store.getSyncState().settledThroughBatchId).toBeNull();
    store.close();
  });
});

describe('syncer - gaps never look like replayed history', () => {
  it('keeps walking past short pages until it reaches the start slot', async () => {
    // The provider returns 400-signature pages although 1000 were asked for.
    const rpc = fakeRpc(ledgerOf(1000), {slot: 5000, pageCap: 400});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    expect(rpc.calls.getTransaction).toBe(1000);
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    store.close();
  });

  it('flags a cursor the pruning floor has overtaken since it was cached', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    try {
      const rpc = fakeRpc(ledgerOf(4), {slot: 5000});
      const store = createStore(':memory:');
      const {syncer} = syncerFor(rpc, store);
      await syncer.triggerSync();
      expect(store.getSyncState().processedThroughSlot).toBe(5000);

      // The process sleeps (no new slots) while the provider prunes past the cursor.
      rpc.state.firstAvailable = 6000;
      vi.setSystemTime(Date.now() + 10 * 60_000);
      rpc.state.slot = 7000;
      await syncer.triggerSync();
      expect(store.getSyncState().processedThroughSlot).toBe(5000);
      expect(store.getSyncState().lastSyncErrorAt).not.toBeNull();
      // Nothing committed for 10 minutes: a reachable RPC no longer counts as reconciled.
      expect(syncer.getHealthTracker().getLastReconciledSlot()).toBe(5000);
      expect(syncer.getHealthTracker().snapshot(7000).status).toBe('critical');
      store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-reads the floor every tick while the cursor is near it', async () => {
    const rpc = fakeRpc([], {slot: 5000, firstAvailable: 4800});
    const store = createStore(':memory:');
    store.updateSyncSuccess(4900, 1_700_000_000_000);
    const {syncer} = syncerFor(rpc, store);
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(5000);

    // No time passes, but the floor moves past the cursor; the next tick must notice.
    rpc.state.firstAvailable = 5200;
    rpc.state.slot = 5100;
    await syncer.triggerSync();
    expect(store.getSyncState().processedThroughSlot).toBe(5000);
    expect(syncer.getHealthTracker().snapshot(5100).status).toBe('degraded');
    store.close();
  });
});

describe('syncer - RPC budget', () => {
  it('catch-up costs ceil(N/1000) + 1 + N history calls + 2 per settlement; an idle tick costs 2', async () => {
    const accounts = new Map<string, unknown>();
    const M = 2497, S = 3;
    const ledger = [...ledgerOf(M), ...Array.from({length: S}, (_, i) => settleTx(`settle-${i}`, 2000 + i, BigInt(i + 1), 1n, accounts))];
    const N = M + S;
    const rpc = fakeRpc(ledger, {slot: 5000, accounts});
    const {syncer, store} = syncerFor(rpc);
    await syncer.triggerSync();
    // ceil(N/1000) pages, the last one short; with no signature at or below the start slot
    // seen, one more page (before = oldest) must come back empty to prove the end of history.
    expect(rpc.calls.getSignaturesForAddress).toBe(Math.ceil(N / 1000) + 1);
    expect(rpc.calls.getTransaction).toBe(N);
    // Each SettleBatch reads its Batch and Results accounts.
    expect(rpc.calls.getAccountInfo).toBe(2 * S);
    // Plus getSlot (health) and one getFirstAvailableBlock (retention floor).
    expect(rpc.total()).toBe(Math.ceil(N / 1000) + 1 + N + 2 * S + 2);
    console.log(`[rpc-budget] catch-up N=${N} (S=${S} settlements): ${rpc.total()} calls`, rpc.calls);

    for (let tick = 0; tick < 3; tick++) {
      rpc.reset();
      rpc.state.slot += 5;
      await syncer.triggerSync();
      expect(rpc.total()).toBe(2);
      expect(rpc.calls.getFirstAvailableBlock).toBeUndefined();
    }
    console.log('[rpc-budget] idle tick:', rpc.total(), 'calls', rpc.calls);
    expect(store.getSyncState().processedThroughSlot).toBe(5015);
    store.close();
  });

  it('a restarted process reaches the 2-call idle tick after one catch-up tick', async () => {
    const rpc = fakeRpc(ledgerOf(10), {slot: 5000});
    const store = createStore(':memory:');
    await syncerFor(rpc, store).syncer.triggerSync();
    const {syncer} = syncerFor(rpc, store);
    rpc.reset();
    await syncer.triggerSync();
    expect(rpc.calls.getTransaction).toBeUndefined();
    rpc.reset();
    await syncer.triggerSync();
    expect(rpc.total()).toBe(2);
    store.close();
  });
});

describe('syncer - lifecycle', () => {
  it('truthful subscription health sets flags true only after onLogs and false on stop', async () => {
    const rpc = fakeRpc([], {slot: 100});
    const {syncer, store} = syncerFor(rpc);
    expect(syncer.getRuntimeHealth().subscriptions).toEqual({ core: false });
    await syncer.start();
    expect(syncer.getRuntimeHealth().subscriptions).toEqual({ core: true });
    await syncer.stop();
    expect(syncer.getRuntimeHealth().subscriptions).toEqual({ core: false });
    store.close();
  });

  it('subscribes to core logs only: a matcher log always arrives with its core transaction', async () => {
    const rpc = fakeRpc([], {slot: 100});
    const {syncer, store} = syncerFor(rpc);
    await syncer.start();
    const onLogs = (rpc.connection as unknown as {onLogs: ReturnType<typeof vi.fn>}).onLogs;
    expect(onLogs.mock.calls.map(([pk]) => (pk as PublicKey).toBase58())).toEqual([corePk.toBase58()]);
    await syncer.stop();
    store.close();
  });

  it('refreshes batch state when a core log notification arrives', async () => {
    const rpc = fakeRpc([], {slot: 100});
    let accountReads = 0;
    (rpc.connection as {getMultipleAccountsInfoAndContext: unknown}).getMultipleAccountsInfoAndContext = async () => { accountReads++; return { context: { slot: 100 }, value: [null] }; };
    const {syncer, store} = syncerFor(rpc);
    await syncer.start();
    await new Promise(r => setTimeout(r, 0));
    const afterStart = accountReads;
    const onLogs = (rpc.connection as unknown as {onLogs: ReturnType<typeof vi.fn>}).onLogs;
    const coreCall = onLogs.mock.calls.find(([pk]) => (pk as PublicKey).equals(corePk))!;
    (coreCall[1] as () => void)();
    await new Promise(r => setTimeout(r, 0));
    expect(accountReads).toBe(afterStart + 1);
    await syncer.stop();
    store.close();
  });

  it('publishes independently decoded auction results through REST and WebSocket using the same batch refresh', async () => {
    const rpc = fakeRpc([], {slot: 100});
    const registryPk = sdk.deriveRegistryPda(corePk, {marketSeed: undefined})[0];
    const registry = Buffer.alloc(layouts.Registry.size); registry[0] = layouts.Registry.discriminator!; registry[1] = 1;
    const batch = (id: bigint, status: number, askQty = 45n) => {
      const data = Buffer.alloc(layouts.Batch.size); data[0] = layouts.Batch.discriminator!; data[1] = 1;
      data.writeBigUInt64LE(id, 8); data[16] = status;
      for (const [name, value] of Object.entries({
        bidClearingPrice: 149_000_000n, matchedBidQty: 20n,
        askClearingPrice: 151_000_000n, matchedAskQty: askQty,
      })) {
        data.writeBigUInt64LE(value, layouts.Batch.fields[name]![0]);
      }
      return {owner: corePk, data};
    };
    const chain = new Map<string, unknown>();
    const setChain = (counter: bigint, status: number, askQty?: bigint) => {
      registry.writeBigUInt64LE(counter, 44);
      chain.set(registryPk.toBase58(), {owner: corePk, data: registry});
      chain.set(sdk.deriveBatchPda(counter - 1n, corePk, {marketSeed: undefined})[0].toBase58(), batch(counter - 1n, status, askQty));
    };
    const reads: PublicKey[][] = [];
    (rpc.connection as {getMultipleAccountsInfoAndContext: unknown}).getMultipleAccountsInfoAndContext = async (keys: PublicKey[]) => {
      reads.push(keys);
      return { context: { slot: 100 }, value: keys.map(k => chain.get(k.toBase58()) ?? null) };
    };
    const events: BatchEvent[] = [];
    const send = vi.fn();
    const sockets = { clients: [{ readyState: 1, OPEN: 1, send }] } as unknown as WebSocketServer;
    const app = Fastify();
    const store = createStore(':memory:');
    const syncer = createSyncer({connection: rpc.connection, store, coreProgramId: corePk.toBase58(),
      matcherProgramId: matcherPk.toBase58(), startSlot: 100, onBatchEvent: event => {
        events.push(event);
        broadcastBatch(sockets, event);
      }});
    await batchRoutes(app, store, { getBatchReading: syncer.getBatchReading });
    setChain(8n, 0);
    await syncer.start();
    await new Promise(r => setTimeout(r, 0));

    const refresh = async () => {
      reads.length = 0;
      const onLogs = (rpc.connection as unknown as {onLogs: ReturnType<typeof vi.fn>}).onLogs;
      (onLogs.mock.calls[0]![1] as () => void)();
      await new Promise(r => setTimeout(r, 0));
    };
    const matched = {
      batchId: '7', phase: 4,
      bidClearingPrice: '149000000', matchedBidQty: '20',
      askClearingPrice: '151000000', matchedAskQty: '45',
    };
    const current = async () => (await app.inject('/api/batch/current')).json();
    const frame = () => JSON.parse(send.mock.lastCall![0]).data;

    setChain(8n, 4);
    await refresh();
    expect(frame()).toMatchObject(matched);
    expect(await current()).toMatchObject(matched);
    expect(reads).toHaveLength(1);

    setChain(8n, 3, 0n);
    await refresh();
    const unmatched = { ...matched, phase: 3, matchedAskQty: '0' };
    expect(frame()).toMatchObject(unmatched);
    expect(await current()).toMatchObject(unmatched);
    expect(reads).toHaveLength(1);

    setChain(9n, 0);
    await refresh();
    expect(reads).toHaveLength(2);
    expect(events.map(e => [e.batchId, e.phase])).toEqual([[7n, 0], [7n, 4], [7n, 3], [7n, 3], [8n, 0]]);
    expect(await current()).toMatchObject({ batchId: '8', phase: 0 });
    await syncer.stop();
    await app.close();
    store.close();
  });

  it('single-flight worker coalesces overlapping triggers', async () => {
    const rpc = fakeRpc([], {slot: 200});
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const listSignatures = (rpc.connection as {getSignaturesForAddress: (...a: unknown[]) => Promise<unknown>}).getSignaturesForAddress;
    let scans = 0;
    (rpc.connection as {getSignaturesForAddress: unknown}).getSignaturesForAddress = async (...args: unknown[]) => { scans++; await gate; return listSignatures(...args); };
    const store = createStore(':memory:');
    store.setSyncCursor(100);
    const {syncer} = syncerFor(rpc, store);

    const runs = [syncer.triggerSync(), syncer.triggerSync(), syncer.triggerSync()];
    await new Promise(r => setTimeout(r, 10));
    expect(scans).toBe(1);
    release();
    await Promise.all(runs);
    // The coalesced re-scan runs once, not once per trigger.
    expect(scans).toBe(2);
    expect(store.getSyncState().processedThroughSlot).toBe(200);
    store.close();
  });
});

describe('describeSyncError', () => {
  it.each([
    'failed to fetch https://rpc.example/?api-key=SECRETX1',
    'fetch failed eth-mainnet.g.alchemy.com/v2/SECRETX1 timed out',
    '429 from mainnet.helius-rpc.com?api-key=SECRETX1',
    'bad response {"api-key":"SECRETX1"}',
    'missing api-key SECRETX1 header',
    'Authorization: Bearer SECRETX1',
    'token=SECRETX1 apiKey: SECRETX1',
  ])('drops credentials from %s', message => {
    expect(describeSyncError(new Error(message))).not.toContain('SECRETX1');
  });

  it('keeps the readable part of the reason and truncates long text', () => {
    expect(describeSyncError(new Error('429 Too Many Requests'))).toBe('429 Too Many Requests');
    expect(describeSyncError('x'.repeat(500))).toHaveLength(200);
  });
});

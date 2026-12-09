import Fastify from 'fastify';
import bs58 from 'bs58';
import { Keypair, MessageV0, PublicKey, TransactionInstruction, TransactionMessage, type Connection, type VersionedTransactionResponse } from '@solana/web3.js';
import * as sdk from '@mgk/sdk';
import { expect, it } from 'vitest';
import { layouts } from '../../../packages/layout/index.js';
import { arenaPilotRoutes } from './rest/arenaPilot.js';
import { userFillsRoutes } from './rest/routes.js';
import { createStore } from './store.js';
import { syncHistory } from './syncer.js';

const DAY = 86_400;
const start = Date.UTC(2026, 11, 7) / 1000; // Monday 00:00 UTC
const core = PublicKey.unique(), matcher = PublicKey.unique();
const marketSeed = PublicKey.unique().toBase58();
const context = { marketSeed, coreProgramId: core };
const book = sdk.deriveBookPda(0, matcher, context)[0];
const registry = sdk.deriveRegistryPda(core, context)[0];
const protocolMaker = Keypair.generate().publicKey;
const [A, B, C, D, E, F] = Array.from({ length: 6 }, () => Keypair.generate().publicKey);
const payer = Keypair.generate().publicKey;
const season = { start, weeks: 4, protocolMaker: protocolMaker.toBase58() };
const portfolio = (wallet: PublicKey) => sdk.derivePortfolioPda(wallet, core, context)[0];

type Step = { ix: TransactionInstruction; children?: { ix: TransactionInstruction; logs?: string[]; failed?: boolean }[]; failed?: boolean };

const coreIx = (name: string, keys: PublicKey[], data: Record<string, unknown> = {}) => new TransactionInstruction({
  programId: core, keys: keys.map(pubkey => ({ pubkey, isSigner: false, isWritable: true })),
  data: Buffer.from(sdk.encodeInstruction('core', name, data, marketSeed)),
});
const matcherIx = (name: string, keys: PublicKey[], data: Record<string, unknown> = {}) => new TransactionInstruction({
  programId: matcher, keys: keys.map(pubkey => ({ pubkey, isSigner: false, isWritable: true })),
  data: Buffer.from(sdk.encodeInstruction('matcher', name, data, marketSeed)),
});

/** A transaction whose top-level core steps carry matcher CPI children, with runtime logs. */
function transaction(slot: number, blockTime: number, steps: Step[], err: unknown = null): VersionedTransactionResponse {
  const all = steps.flatMap(s => [s.ix, ...(s.children ?? []).map(c => c.ix)]);
  const compiled = new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.unique().toBase58(), instructions: all }).compileToV0Message();
  const keys = compiled.staticAccountKeys;
  const index = (key: PublicKey) => keys.findIndex(k => k.equals(key));
  const toCompiled = (ix: TransactionInstruction) => ({ programIdIndex: index(ix.programId), accountKeyIndexes: ix.keys.map(k => index(k.pubkey)), data: Uint8Array.from(ix.data) });
  const message = new MessageV0({ header: compiled.header, staticAccountKeys: keys, recentBlockhash: compiled.recentBlockhash,
    compiledInstructions: steps.map(s => toCompiled(s.ix)), addressTableLookups: [] });
  const innerInstructions = steps.flatMap((s, i) => s.children?.length ? [{ index: i, instructions: s.children.map(c => {
    const { programIdIndex, accountKeyIndexes, data } = toCompiled(c.ix);
    return { programIdIndex, accounts: accountKeyIndexes, data: bs58.encode(data), stackHeight: 2 };
  }) }] : []);
  const logMessages = steps.flatMap(s => [
    `Program ${core} invoke [1]`,
    ...(s.children ?? []).flatMap(c => [`Program ${matcher} invoke [2]`, ...(c.logs ?? []),
      c.failed ? `Program ${matcher} failed: custom program error: 0x1` : `Program ${matcher} success`]),
    ...(s.ix.data.length === 0 ? [] : []),
    s.failed ? `Program ${core} failed: custom program error: 0x1` : `Program ${core} success`,
  ]);
  return { slot, blockTime, transaction: { message, signatures: [PublicKey.unique().toBase58()] },
    meta: { err, fee: 0, preBalances: [], postBalances: [], innerInstructions, logMessages, loadedAddresses: { writable: [], readonly: [] } } } as VersionedTransactionResponse;
}

const create = () => ({
  ix: coreIx('InitializeBook', [registry, book, matcher], { instrumentId: 0 }),
  children: [{ ix: matcherIx('InitializeBook', [registry, book], { instrumentId: 0, bump: 0 }), logs: ['Program log: InitializeBook: book PDA created'] }],
});
const placeChild = (wallet: PublicKey) => ({
  ix: matcherIx('PlaceResting', [registry, wallet, book], { user: wallet.toBytes(), side: 0, isMaker: false, price: 100_000_000n, qty: 10n, instrumentId: 0, reduceOnly: false }),
  logs: ['Program log: PlaceResting: order placed'],
});
const post = (wallet: PublicKey, children = [placeChild(wallet)]): Step => ({
  ix: coreIx('PostOrder', [portfolio(wallet), wallet, PublicKey.unique(), registry, book, matcher, PublicKey.unique()],
    { side: 0, isMaker: false, price: 100_000_000n, qty: 10n, instrumentId: 0, reduceOnly: false }),
  children,
});

/** A settlement of `batchId` with one fill per (wallet, orderId, qty). */
function settle(slot: number, blockTime: number, batchId: bigint, fills: [PublicKey, number, bigint][], accounts: Map<string, unknown>) {
  const batch = sdk.deriveBatchPda(batchId, core, context)[0];
  const results = sdk.deriveResultsPda(batchId, matcher, context)[0];
  const batchData = Buffer.alloc(layouts.Batch.size); batchData[0] = layouts.Batch.discriminator!; batchData[1] = 1;
  batchData.writeBigUInt64LE(batchId, 8); batchData[16] = 3;
  const data = Buffer.alloc(51 + 58 * fills.length); data[0] = 8; data[1] = 1;
  data.writeBigUInt64LE(batchId, 8); data[16] = 1; data.writeUInt16LE(fills.length, 49);
  const receipt = Buffer.alloc(10 + 8 * fills.length); receipt.writeBigUInt64LE(batchId); receipt.writeUInt16LE(fills.length, 8);
  fills.forEach(([wallet, orderId, qty], i) => {
    const at = 51 + 58 * i;
    data.set(wallet.toBytes(), at); data.writeBigUInt64LE(BigInt(orderId), at + 32);
    data.writeBigUInt64LE(qty, at + 40); data.writeBigInt64LE(100_000_000n, at + 48);
    receipt.writeBigUInt64LE(qty, 10 + 8 * i);
  });
  accounts.set(batch.toBase58(), { owner: core, data: batchData });
  accounts.set(results.toBase58(), { owner: matcher, data });
  const tx = transaction(slot, blockTime, [{ ix: coreIx('SettleBatch', [batch, PublicKey.unique(), matcher, results], { numCommitments: 0, numPortfolios: 0 }) }]);
  tx.meta!.logMessages = [`Program ${core} invoke [1]`,
    `Program data: ${Buffer.from('mgk-settlement-v1').toString('base64')} ${receipt.toString('base64')}`, `Program ${core} success`];
  return tx;
}

type Replay = { ledger: VersionedTransactionResponse[]; accounts: Map<string, unknown> };

async function withPilot(
  { ledger, accounts }: Replay, now: number,
  check: (ctx: { report: () => Promise<any>; fills: (wallet: PublicKey) => Promise<any[]>; replay: () => Promise<void>; store: ReturnType<typeof createStore> }) => Promise<void>,
) {
  const store = createStore();
  const app = Fastify();
  const connection = {
    getSignaturesForAddress: async (_key: PublicKey, options: { before?: string }) => options.before ? [] :
      [...ledger].reverse().map(tx => ({ signature: tx.transaction.signatures[0]!, slot: tx.slot, err: tx.meta!.err })),
    getTransaction: async (signature: string) => ledger.find(tx => tx.transaction.signatures[0] === signature),
    getAccountInfo: async (key: PublicKey) => accounts.get(key.toBase58()) ?? null,
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(key => accounts.get(key.toBase58()) ?? null),
  } as unknown as Connection;
  await arenaPilotRoutes(app, store, season, () => now);
  await userFillsRoutes(app, store);
  const replay = async () => {
    const result = await syncHistory({ connection, store, corePk: core, matcherPk: matcher, marketSeed,
      cursorSlot: 99, confirmedSlot: ledger.at(-1)!.slot, segmentSize: 2 });
    expect(result.success, String(result.error)).toBe(true);
  };
  try {
    await replay();
    await check({
      store, replay,
      report: async () => { const res = await app.inject('/api/arena/pilot'); expect(res.statusCode).toBe(200); return res.json(); },
      fills: async wallet => (await app.inject(`/api/users/${wallet}/fills`)).json().fills,
    });
  } finally {
    await app.close();
    store.close();
  }
}

/** Orders are numbered by insertion, as the matcher does. */
function scenario() {
  const accounts = new Map<string, unknown>();
  const ledger: VersionedTransactionResponse[] = [];
  let slot = 100, batch = 1n, next = 0;
  const add = (tx: VersionedTransactionResponse) => { ledger.push(tx); return tx.transaction.signatures[0]!; };
  return {
    accounts, ledger,
    create: (time = start) => add(transaction(slot++, time, [create()])),
    /** Post orders, one wallet per entry; returns [signature, order IDs]. */
    place(time: number, ...wallets: PublicKey[]) {
      const ids = wallets.map(() => next++);
      return [add(transaction(slot++, time, wallets.map(w => post(w)))), ids] as const;
    },
    settle: (time: number, ...fills: [PublicKey, number, bigint][]) => add(settle(slot++, time, batch++, fills, accounts)),
    add: (tx: VersionedTransactionResponse) => add(tx),
    skipId: () => next++,
    nextSlot: () => slot++,
  };
}

it('withholds official metrics when core traffic has no verified book creation', async () => {
  const s = scenario();
  s.place(start + 5, A!);
  await withPilot(s, start + 10 * DAY, async ({ report }) => {
    expect(await report()).toMatchObject({
      coverage: { status: 'incomplete', reasons: expect.arrayContaining(['book_checkpoint_missing']) },
      conversion: { baseline: null, percent: null }, retention: { baseline: null, freshOrderNoFill: null },
    });
  });
});

it('reports conversion and retention from exact order attribution', async () => {
  const s = scenario();
  s.create();
  const [twoOrders] = s.place(start + 5, A!, A!); // ids 0 and 1, one transaction
  s.place(start + 6, B!); // 2: never fills
  s.place(start + 7, protocolMaker); // 3: outside the cohort but still consumes an ID
  s.place(start + 8, C!); // 4
  s.settle(start + 100, [A!, 0, 10n], [protocolMaker, 3, 10n], [C!, 4, 10n]);
  s.place(start + DAY + 10, A!, C!); // 5 (A, fresh, unfilled) and 6 (C, fresh)
  s.settle(start + DAY + 100, [A!, 1, 4n], [C!, 6, 10n]); // A's resting order fills across midnight
  s.place(start + 9 * DAY, D!); // 7, keeps the replay past every cutoff
  await withPilot(s, start + 10 * DAY, async ({ report, fills }) => {
    const r = await report();
    expect(r.coverage).toEqual({ status: 'complete', reasons: [] });
    // A and C converted; B did not; D's window is immature.
    expect(r.conversion).toMatchObject({ numerator: 2, denominator: 3, immature: 1 });
    expect(r.conversion.percent).toBeCloseTo(66.667, 2);
    expect(r.conversion.baseline).toMatchObject({ cohort: '2026-12-07', numerator: 2, denominator: 3 });
    // Only C returns: A's day-one fill came from a resting order, and its fresh order never filled.
    expect(r.retention).toMatchObject({ numerator: 1, denominator: 2, freshOrderNoFill: 1 });
    // The first of two same-side orders in one transaction is the one that filled.
    const [first] = (await fills(A!)).filter(f => f.order_id === '0');
    expect(first.placement).toMatchObject({ status: 'verified', signature: twoOrders, invocation_index: 0, order_id: '0',
      market: registry.toBase58(), book: book.toBase58(), portfolio: portfolio(A!).toBase58() });
    expect((await fills(A!)).find(f => f.order_id === '1').placement).toMatchObject({ status: 'verified', invocation_index: 2 });
  });
});

it('does not link a fill to a lookalike placement with identical terms in another transaction', async () => {
  const s = scenario();
  s.create();
  const [firstSignature] = s.place(start + 5, A!); // 0
  const [retrySignature] = s.place(start + 6, A!); // 1, separately signed, identical terms
  s.settle(start + 100, [A!, 1, 10n]);
  await withPilot(s, start + 1 * DAY, async ({ fills }) => {
    const [fill] = await fills(A!);
    expect(fill.placement).toMatchObject({ status: 'verified', signature: retrySignature, order_id: '1' });
    expect(fill.placement.signature).not.toBe(firstSignature);
  });
});

it('links a fill whose order was placed after the trader last polled their fills', async () => {
  const s = scenario();
  s.create();
  s.place(start + 5, A!); // 0
  s.settle(start + 100, [A!, 0, 10n]);
  await withPilot(s, start + 1 * DAY, async ({ fills, replay }) => {
    expect(await fills(A!)).toHaveLength(1);
    const [later] = s.place(start + 200, A!); // 1
    s.settle(start + 300, [A!, 1, 5n]);
    await replay();
    const fill = (await fills(A!)).find(f => f.order_id === '1');
    expect(fill.placement).toMatchObject({ status: 'verified', signature: later, order_id: '1' });
  });
});

it('replaying the same invocations changes nothing', async () => {
  const s = scenario();
  s.create();
  s.place(start + 5, A!);
  s.settle(start + 100, [A!, 0, 10n]);
  await withPilot(s, start + 1 * DAY, async ({ report, replay, store }) => {
    const before = [store.pilot.events(), await report()];
    await replay();
    await replay();
    expect([store.pilot.events(), await report()]).toEqual(before);
    expect(store.pilot.events().filter(e => e.kind === 'allocation')).toHaveLength(1);
  });
});

it('ignores failed placements, modifications and cancellations when numbering orders', async () => {
  const s = scenario();
  s.create();
  s.add(transaction(s.nextSlot(), start + 4, [post(A!)], { InstructionError: [0, 'Custom'] })); // failed: no ID
  s.place(start + 5, A!); // 0
  s.add(transaction(s.nextSlot(), start + 6, [{
    ix: coreIx('Deposit', [portfolio(A!), A!, book, matcher], { amount: 1n }),
    children: [{ ix: matcherIx('ModifyResting', [registry, A!, book], { user: A!.toBytes(), orderId: 0n, newQty: 5n }), logs: [] },
      { ix: matcherIx('CancelResting', [registry, A!, book], { user: A!.toBytes(), orderId: 0n }), logs: [] }],
  }].map(step => step as Step)));
  s.place(start + 7, B!); // 1
  s.settle(start + 100, [B!, 1, 10n]);
  s.place(start + 8 * DAY, C!); // 2, pushes the replay past A and B's cutoffs
  await withPilot(s, start + 9 * DAY, async ({ report, fills }) => {
    const r = await report();
    expect(r.coverage.status, JSON.stringify(r.coverage)).toBe('complete');
    expect(r.conversion).toMatchObject({ numerator: 1, denominator: 2 });
    expect((await fills(B!))[0].placement).toMatchObject({ status: 'verified', order_id: '1' });
  });
});

it('credits a resting order that fills partially, and enforces the exact seven-day cutoff', async () => {
  const s = scenario();
  s.create();
  s.place(start + 5, A!); // 0: partial fills in two batches
  s.place(start + 5, E!); // 1: fills exactly at the cutoff
  s.place(start + 5, F!); // 2: fills one second before the cutoff
  s.settle(start + 100, [A!, 0, 3n]);
  s.settle(start + 5 + 7 * DAY, [E!, 1, 10n]);
  s.settle(start + 5 + 7 * DAY - 1, [F!, 2, 10n]);
  s.place(start + 8 * DAY, D!); // 3
  await withPilot(s, start + 9 * DAY, async ({ report }) => {
    const r = await report();
    expect(r.coverage.status, JSON.stringify(r.coverage)).toBe('complete');
    expect(r.conversion).toMatchObject({ numerator: 2, denominator: 3, immature: 1 });
  });
});

it('reports a window as immature until its cutoff has passed', async () => {
  const s = scenario();
  s.create();
  s.place(start + 5, A!);
  s.settle(start + 100, [A!, 0, 10n]);
  await withPilot(s, start + 5 + 7 * DAY - 1, async ({ report }) => {
    expect(await report()).toMatchObject({ conversion: { denominator: 0, immature: 1, baseline: null } });
  });
});

it('withholds results when a settled fill cannot be joined to a mapped order', async () => {
  const s = scenario();
  s.create();
  s.place(start + 5, A!); // 0
  s.settle(start + 100, [A!, 7, 10n]); // an ID the reconstructed counter never issued
  await withPilot(s, start + 9 * DAY, async ({ report, fills }) => {
    expect(await report()).toMatchObject({ coverage: { status: 'incomplete', reasons: expect.arrayContaining(['fill_linkage_unverified']) },
      conversion: { numerator: null, percent: null }, retention: { freshOrderNoFill: null } });
    expect((await fills(A!))[0].placement).toEqual({ status: 'unverified' });
  });
});

it('withholds results when an allocation is missing from the counter', async () => {
  const s = scenario();
  s.create();
  s.place(start + 5, A!); // 0
  s.skipId(); // an insertion the indexer never saw: wallet B's order gets ID 2, not 1
  s.place(start + 6, B!);
  s.settle(start + 100, [B!, 2, 10n]);
  await withPilot(s, start + 9 * DAY, async ({ report, fills }) => {
    expect((await report()).coverage.reasons).toContain('fill_linkage_unverified');
    expect((await fills(B!))[0].placement).toEqual({ status: 'unverified' });
  });
});

it('withholds results when settlement capture has a gap', async () => {
  const s = scenario();
  s.create();
  s.place(start + 5, A!);
  s.settle(start + 100, [A!, 0, 10n]);
  s.place(start + 8 * DAY, D!);
  await withPilot(s, start + 9 * DAY, async ({ report, store }) => {
    store.fillHistory.recordGap({ batchId: '9', signature: 'gap', slot: 150, blockTime: null, status: 'recoverable' });
    expect(await report()).toMatchObject({ coverage: { status: 'incomplete', reasons: ['settlement_gaps'] }, conversion: { percent: null } });
  });
});

it('withholds results when a placement has no matching allocation', async () => {
  const s = scenario();
  s.create();
  s.add(transaction(s.nextSlot(), start + 5, [post(A!, [])])); // PostOrder with no matcher insertion receipt
  await withPilot(s, start + 9 * DAY, async ({ report }) => {
    expect((await report()).coverage.reasons).toContain('allocation_coverage_incomplete');
  });
});

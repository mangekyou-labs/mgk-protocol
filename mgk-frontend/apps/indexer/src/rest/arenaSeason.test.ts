import Fastify from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createStore, type Store } from '../store.js';
import { WEEK } from '../arena/constants.js';
import type { SyncerRuntimeHealth } from '../syncer.js';
import { arenaRoutes } from './arena.js';

const start = Date.parse('2026-12-07T00:00:00Z') / 1000;
const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
const [maker, ari, beau, cleo, dov, ariW, beauW, cleoW, dovW] = [1, 2, 3, 4, 5, 12, 13, 14, 15].map(key) as [PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey];
const season = { start, weeks: 3, weeklyPot: 1_000, protocolMaker: maker.toBase58() };
const usd = (n: number) => BigInt(Math.round(n * 1e6));

let nowSec = start + WEEK + 60;
let store: Store;
let app: ReturnType<typeof Fastify>;
let runtime: SyncerRuntimeHealth;
let slot = 150;
let batch = 1;
let ids = 0;

const health = (): SyncerRuntimeHealth => ({
  verifiedReplayHeadSlot: 900, rpcSlot: 900, rpcReachable: true, processedThroughSlot: 900,
  lastSuccessfulSyncAt: nowSec * 1000, lastSyncErrorAt: null, lastSyncError: null, lastHeartbeat: nowSec * 1000,
  subscriptions: { core: true }, lastBatch: null, inFlight: false,
});

/** One settled Result: fills share a signature and batch, in the order given. */
function settle(blockTime: number, fills: [PublicKey, 'buy' | 'sell', 'taker' | 'maker', number, number][]) {
  slot += 1;
  batch += 1;
  fills.forEach(([portfolio, side, role, price, qty], fillIndex) => {
    const auction = (side === 'buy') === (role === 'maker') ? 0 : 1;
    store.fillHistory.captureFill({
      slot, batchId: BigInt(batch), instrumentId: 0, takerSide: auction === 0 ? 1 : 0, price: usd(price),
      qty: usd(qty), takerPubkey: portfolio.toBuffer(), makerPubkey: portfolio.toBuffer(),
      txSignature: `settle-${batch}`, isMaker: role === 'maker', fillIndex, orderId: BigInt(++ids), blockTime,
    });
  });
}

function create(portfolio: PublicKey, wallet: PublicKey, createdSlot: number, blockTime: number) {
  store.recordArenaAttribution({
    portfolioCreations: [{ wallet: wallet.toBase58(), portfolio: portfolio.toBase58(), slot: createdSlot,
      blockTime, signature: `init-${wallet.toBase58()}`, referrer: null }],
    liquidations: [],
  });
}

/** Move the indexer clock and its verified replay head forward together. */
function advanceTo(time: number) {
  nowSec = time;
  Object.assign(runtime, health(), { verifiedReplayHeadSlot: 950, rpcSlot: 950, processedThroughSlot: 950 });
  store.updateSyncSuccess(950, nowSec * 1000);
  store.recordAttributionCapture(100, 950);
  store.fillHistory.recordReplayTimes(new Map([[950, nowSec * 1000]]));
}

const season1 = (query = '') => app.inject(`/api/arena/leaderboard?scope=season${query}`);

beforeEach(async () => {
  nowSec = start + WEEK + 60;
  slot = 150; batch = 1; ids = 0;
  store = createStore(':memory:');
  app = Fastify();
  runtime = health();
  await arenaRoutes(app, { store, season, getRuntimeHealth: () => runtime, now: () => nowSec * 1000 });
  store.updateSyncSuccess(900, nowSec * 1000);
  store.fillHistory.startCapture(100);
  store.recordAttributionCapture(100, 900);
  store.fillHistory.recordReplayTimes(new Map([[100, (start - 5000) * 1000], [900, nowSec * 1000]]));
});

afterEach(async () => {
  await app.close();
  store.close();
});

it('values a carried position from the last pre-season clearing price and flips through zero', async () => {
  create(ari, ariW, 100, start - 4000);
  settle(start - 3000, [[ari, 'buy', 'taker', 100, 2]]);
  settle(start - 100, [[maker, 'buy', 'maker', 110, 1]]);
  settle(start + 10, [[ari, 'sell', 'taker', 120, 3]]);
  settle(start + 100, [[maker, 'sell', 'maker', 115, 1]]);
  const body = (await season1()).json();
  expect(body).toMatchObject({
    scope: 'season', coverage: { status: 'verified' },
    valuation: { price: 115, blockTime: start + 100, label: 'last clearing price' },
    rows: [{ rank: 1, wallet: ariW.toBase58(), seasonPnl: 25, notional: 360 }],
  });
  expect(body.rows[0].arenaScore).toBeCloseTo(25 * Math.sqrt(Math.sqrt(360)), 6);
});

it('replays a flat opening with weighted-average entry and a partial close, frozen at season end', async () => {
  create(beau, beauW, 150, start + 5);
  settle(start + 10, [[beau, 'buy', 'taker', 100, 1]]);
  settle(start + 20, [[beau, 'buy', 'taker', 120, 1]]);
  settle(start + 30, [[beau, 'sell', 'taker', 130, 1]]);
  settle(start + 40, [[maker, 'buy', 'maker', 125, 1]]);
  settle(start + 3 * WEEK, [[maker, 'buy', 'maker', 500, 1]]);
  advanceTo(start + 3 * WEEK + 500);
  const body = (await season1()).json();
  // Entry 110: realized 20 on one unit, one unit left valued at 125.
  expect(body.rows[0]).toMatchObject({ wallet: beauW.toBase58(), seasonPnl: 35, notional: 350 });
  expect(body.valuation).toMatchObject({ price: 125, blockTime: start + 40 });
});

it('selects the last qualifying fill in settlement order when both auctions share a timestamp', async () => {
  create(ari, ariW, 100, start - 4000);
  settle(start - 3000, [[ari, 'buy', 'taker', 100, 1]]);
  // Bid auction fill precedes the ask auction fill in one Result; the later price is lower.
  settle(start - 10, [[maker, 'buy', 'maker', 112, 1], [maker, 'sell', 'maker', 108, 1]]);
  settle(start + 10, [[ari, 'sell', 'taker', 120, 1]]);
  settle(start + 50, [[beau, 'buy', 'maker', 130, 1], [maker, 'sell', 'maker', 126, 1]]);
  settle(start + 50, [[maker, 'buy', 'maker', 128, 1]]);
  create(beau, beauW, 100, start - 4000);
  const body = (await season1()).json();
  // Opening entry 108 (last pre-season fill), realized 12; the end price is 128, the last at the shared time.
  expect(body.rows.find((r: { wallet: string }) => r.wallet === ariW.toBase58())).toMatchObject({ seasonPnl: 12 });
  expect(body.valuation).toMatchObject({ price: 128, blockTime: start + 50 });
});

/** One settled Result at an explicit slot and in-slot position; the caller controls insertion order. */
function settleAt(at: number, txPosition: number | undefined, blockTime: number, fills: [PublicKey, 'buy' | 'sell', 'taker' | 'maker', number, number][], ixPosition = 0) {
  batch += 1;
  fills.forEach(([portfolio, side, role, price, qty], fillIndex) => {
    const auction = (side === 'buy') === (role === 'maker') ? 0 : 1;
    store.fillHistory.captureFill({
      slot: at, batchId: BigInt(batch), instrumentId: 0, takerSide: auction === 0 ? 1 : 0, price: usd(price),
      qty: usd(qty), takerPubkey: portfolio.toBuffer(), makerPubkey: portfolio.toBuffer(),
      txSignature: `settle-${batch}`, isMaker: role === 'maker', fillIndex, orderId: BigInt(++ids), blockTime,
      txPosition, ixPosition,
    });
  });
}

it('orders two settlements in one slot by transaction position, not insertion order', async () => {
  create(ari, ariW, 100, start - 4000);
  settle(start - 10, [[maker, 'buy', 'maker', 100, 1]]);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  // Same slot and block time. The later transaction is stored first (a retry or restart can do this).
  settleAt(500, 1, start + 50, [[maker, 'buy', 'maker', 130, 1]]);
  settleAt(500, 0, start + 50, [[maker, 'sell', 'maker', 126, 1]]);
  const body = (await season1()).json();
  expect(body.valuation).toMatchObject({ price: 130, blockTime: start + 50 });
  expect(body.rows[0]).toMatchObject({ wallet: ariW.toBase58(), seasonPnl: 30 });
});

it('orders two settlements inside one transaction by instruction position', async () => {
  create(ari, ariW, 100, start - 4000);
  settleAt(500, 0, start + 50, [[maker, 'buy', 'maker', 140, 1]], 1);
  settleAt(500, 0, start + 50, [[ari, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]], 0);
  expect((await season1()).json().valuation).toMatchObject({ price: 140 });
});

it('withholds standings while same-slot settlements from before position capture are unordered', async () => {
  create(ari, ariW, 100, start - 4000);
  settle(start - 10, [[maker, 'buy', 'maker', 100, 1]]);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  settleAt(500, undefined, start + 50, [[maker, 'buy', 'maker', 130, 1]]);
  settleAt(500, undefined, start + 50, [[maker, 'sell', 'maker', 126, 1]]);
  expect((await season1()).json()).toMatchObject({ coverage: { status: 'recoverable', reason: 'ordering-unverified' }, rows: [] });
  // Replaying the slot re-derives the position of the retained rows.
  batch -= 2; ids -= 2;
  settleAt(500, 1, start + 50, [[maker, 'buy', 'maker', 130, 1]]);
  settleAt(500, 0, start + 50, [[maker, 'sell', 'maker', 126, 1]]);
  expect((await season1()).json()).toMatchObject({ coverage: { status: 'verified' }, valuation: { price: 130 } });
});

const liquidation = (victim: PublicKey, recipient: PublicKey, blockTime: number) => {
  store.recordArenaAttribution({
    portfolioCreations: [],
    liquidations: [{ victimPortfolio: victim.toBase58(), recipientPortfolio: recipient.toBase58(), slot: 300 + blockTime % 7,
      blockTime, signature: `liq-${blockTime}`, invocationIndex: 0 }],
  });
};

it('ranks by score with negative PnL last, leaves out the protocol maker and pins an outside viewer', async () => {
  for (const [portfolio, wallet] of [[ari, ariW], [beau, beauW], [cleo, cleoW]] as const) create(portfolio, wallet, 100, start - 4000);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [beau, 'buy', 'taker', 100, 1], [cleo, 'buy', 'taker', 100, 16], [maker, 'sell', 'maker', 100, 18]]);
  settle(start + 20, [[beau, 'sell', 'taker', 100, 1]]);
  settle(start + 30, [[maker, 'buy', 'maker', 110, 1]]);
  // At 110: Ari +10 on 100 notional, Beau flat at 0 on 200, Cleo +160 on 1,600.
  const body = (await season1(`&limit=1&viewer=${beauW}`)).json();
  expect(body.rows).toHaveLength(1);
  expect(body.rows[0]).toMatchObject({ wallet: cleoW.toBase58(), rank: 1, seasonPnl: 160, notional: 1600 });
  expect(body.rows[0].arenaScore).toBeCloseTo(160 * 40 ** 0.5, 6);
  // Beau closed flat at the entry price: zero PnL ranks below Ari's gain.
  expect(body.viewer).toMatchObject({ wallet: beauW.toBase58(), rank: 3, seasonPnl: 0 });
  const all = (await season1('&limit=100')).json();
  expect(all.rows.map((r: { wallet: string }) => r.wallet)).toEqual([cleoW, ariW, beauW].map(w => w.toBase58()));
  expect(all.rows.map((r: { wallet: string }) => r.wallet)).not.toContain(maker.toBase58());
});

it('ranks a negative-PnL trader below break-even', async () => {
  create(ari, ariW, 100, start - 4000);
  create(beau, beauW, 100, start - 4000);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [beau, 'sell', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  settle(start + 20, [[maker, 'buy', 'maker', 90, 1]]);
  const rows = (await season1()).json().rows;
  expect(rows.map((r: { wallet: string; seasonPnl: number }) => [r.wallet, r.seasonPnl])).toEqual([
    [beauW.toBase58(), 10], [ariW.toBase58(), -10],
  ]);
});

it('leaves a liquidated trader off the season board and keeps their weekly points', async () => {
  create(ari, ariW, 100, start - 4000);
  create(beau, beauW, 100, start - 4000);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [beau, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 2]]);
  liquidation(ari, maker, start + 100);
  const body = (await season1(`&viewer=${ariW}`)).json();
  expect(body.rows.map((r: { wallet: string }) => r.wallet)).toEqual([beauW.toBase58()]);
  expect(body.viewer).toMatchObject({ wallet: ariW.toBase58(), rank: null, status: 'disqualified' });
  expect(body.viewer.points).toBeGreaterThan(0);
  const week = (await app.inject(`/api/arena/leaderboard?week=1&viewer=${ariW}`)).json();
  expect(week.viewer.rank).not.toBeNull();
});

it('omits season PnL and rank for a takeover recipient but keeps weekly points', async () => {
  create(ari, ariW, 100, start - 4000);
  create(beau, beauW, 100, start - 4000);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [beau, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 2]]);
  liquidation(cleo, beau, start + 100);
  const body = (await season1(`&viewer=${beauW}`)).json();
  expect(body.rows.map((r: { wallet: string }) => r.wallet)).toEqual([ariW.toBase58()]);
  expect(body.viewer).toMatchObject({ rank: null, status: 'unavailable', reason: 'takeover', seasonPnl: null });
  expect(body.viewer.points).toBeGreaterThan(0);
});

it('shows PnL unavailable when carried inventory or its opening price cannot be verified', async () => {
  // Created before capture began: opening inventory cannot be proven.
  create(ari, ariW, 50, start - 9000);
  create(beau, beauW, 100, start - 4000);
  settle(start - 3000, [[beau, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [beau, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 2]]);
  expect((await season1(`&viewer=${ariW}`)).json().viewer).toMatchObject({ rank: null, status: 'unavailable', reason: 'opening-inventory' });
  expect((await season1(`&viewer=${beauW}`)).json().viewer).toMatchObject({ status: 'ranked' });
  // A hole between the candidate reference price and the boundary makes the reference unverified.
  store.fillHistory.recordGap({ batchId: '99', signature: 'hole', slot: 160, blockTime: start - 50, status: 'recoverable' });
  expect((await season1(`&viewer=${beauW}`)).json().viewer).toMatchObject({ rank: null, status: 'unavailable', reason: 'opening-price' });
  // A prior-season takeover also breaks fill-only reconstruction.
  store.fillHistory.resolveGap('hole', 99n);
  liquidation(maker, beau, start - 500);
  expect((await season1(`&viewer=${beauW}`)).json().viewer).toMatchObject({ status: 'unavailable', reason: 'takeover' });
});

it('ranks a verified flat opening position without needing an opening price', async () => {
  create(cleo, cleoW, 100, start - 4000);
  settle(start - 3500, [[cleo, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  settle(start - 3000, [[cleo, 'sell', 'taker', 100, 1], [maker, 'buy', 'maker', 100, 1]]);
  settle(start + 10, [[cleo, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  settle(start + 20, [[maker, 'buy', 'maker', 110, 1]]);
  // A hole between the last pre-season price and the boundary leaves the reference price unverified.
  store.fillHistory.recordGap({ batchId: '99', signature: 'hole', slot: 160, blockTime: start - 50, status: 'recoverable' });
  expect((await season1(`&viewer=${cleoW}`)).json().viewer).toMatchObject({ status: 'ranked', seasonPnl: 10 });
});

it('refuses ranks until liquidation capture reaches back to the fills', async () => {
  const other = createStore(':memory:');
  const second = Fastify();
  await arenaRoutes(second, { store: other, season, getRuntimeHealth: () => runtime, now: () => nowSec * 1000 });
  other.updateSyncSuccess(900, nowSec * 1000);
  other.fillHistory.startCapture(100);
  other.recordAttributionCapture(180, 900);
  other.fillHistory.recordReplayTimes(new Map([[100, (start - 5000) * 1000], [180, (start - 4000) * 1000], [900, nowSec * 1000]]));
  const body = (await second.inject('/api/arena/leaderboard?scope=season')).json();
  expect(body).toMatchObject({ coverage: { status: 'recoverable', reason: 'liquidation-capture' }, rows: [] });
  await second.close();
  other.close();
});

it('withholds season rows behind a permanent gap', async () => {
  create(ari, ariW, 100, start - 4000);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  store.fillHistory.recordGap({ batchId: '9', signature: 'lost', slot: 400, blockTime: start + 500, status: 'permanent' });
  expect((await season1()).json()).toMatchObject({ coverage: { status: 'incomplete' }, rows: [] });
});

it('rejects an unknown scope', async () => {
  expect((await app.inject('/api/arena/leaderboard?scope=month')).statusCode).toBe(400);
});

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

function create(portfolio: PublicKey, wallet: PublicKey, createdSlot: number, blockTime: number, referrer: PublicKey | null = null) {
  store.recordArenaAttribution({
    portfolioCreations: [{ wallet: wallet.toBase58(), portfolio: portfolio.toBase58(), slot: createdSlot,
      blockTime, signature: `init-${wallet.toBase58()}`, referrer: referrer?.toBase58() ?? null }],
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


const liquidation = (victim: PublicKey, recipient: PublicKey, blockTime: number) => {
  store.recordArenaAttribution({
    portfolioCreations: [],
    liquidations: [{ victimPortfolio: victim.toBase58(), recipientPortfolio: recipient.toBase58(), slot: 300 + blockTime % 7,
      blockTime, signature: `liq-${blockTime}`, invocationIndex: 0 }],
  });
};
const week = (n: number, viewer: PublicKey) => app.inject(`/api/arena/leaderboard?week=${n}&viewer=${viewer}`).then((res: { json: () => any }) => res.json());
const profile = (wallet: PublicKey) => app.inject(`/api/arena/traders/${wallet}`).then((res: { json: () => any }) => res.json());

function liquidated() {
  create(ari, ariW, 100, start - 4000, cleoW);
  create(beau, beauW, 100, start - 4000);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [beau, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 2]]);
  liquidation(ari, beau, start + 100);
}

it('badges the liquidated victim in the week view and keeps their points and referral share', async () => {
  liquidated();
  const body = await week(1, ariW);
  const byWallet = (wallet: PublicKey) => body.rows.find((r: { wallet: string }) => r.wallet === wallet.toBase58());
  expect(byWallet(ariW)).toMatchObject({ disqualified: true });
  expect(byWallet(ariW).points).toBeGreaterThan(0);
  expect(body.viewer).toMatchObject({ wallet: ariW.toBase58(), disqualified: true });
  // The takeover recipient keeps weekly points with no badge.
  expect(byWallet(beauW)).toMatchObject({ disqualified: false });
  expect(byWallet(beauW).points).toBeGreaterThan(0);
  expect(body.referrals).toMatchObject([{ referrer: cleoW.toBase58() }]);
  expect(body.referrals[0].points).toBeGreaterThan(0);
});

it('exposes liquidation and takeover status through the trader profile', async () => {
  liquidated();
  expect(await profile(ariW)).toMatchObject({ disqualified: true, season: { status: 'disqualified', reason: null, rank: null } });
  expect((await profile(ariW)).weeks[0].points).toBeGreaterThan(0);
  expect(await profile(beauW)).toMatchObject({
    disqualified: false, season: { status: 'unavailable', reason: 'takeover', rank: null },
  });
  expect((await profile(beauW)).weeks[0].points).toBeGreaterThan(0);
  expect(await profile(cleoW)).toMatchObject({ disqualified: false, season: { status: 'unranked' } });
});

it('badges only from the week of the liquidation onward', async () => {
  create(ari, ariW, 100, start - 4000);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  settle(start + WEEK + 10, [[ari, 'sell', 'taker', 100, 1], [maker, 'buy', 'maker', 100, 1]]);
  liquidation(ari, maker, start + WEEK + 100);
  advanceTo(start + WEEK + 200);
  expect((await week(1, ariW)).rows[0].disqualified).toBe(false);
  expect((await week(2, ariW)).rows[0].disqualified).toBe(true);
});

it('clears a prior-season liquidation at rollover but needs verifiable opening inventory', async () => {
  create(ari, ariW, 100, start - 4000);
  settle(start - 3000, [[ari, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 1]]);
  liquidation(ari, maker, start - 500);
  create(dov, dovW, 100, start + 5);
  settle(start + 10, [[ari, 'buy', 'taker', 100, 1], [dov, 'buy', 'taker', 100, 1], [maker, 'sell', 'maker', 100, 2]]);
  const body = await week(1, ariW);
  expect(body.rows.find((r: { wallet: string }) => r.wallet === ariW.toBase58())).toMatchObject({ disqualified: false });
  // The old inventory cannot be reconstructed from fills, so PnL is unavailable without a badge.
  expect(await profile(ariW)).toMatchObject({ disqualified: false, season: { status: 'unavailable', reason: 'opening-inventory' } });
  // A portfolio created in the season proves its zero opening inventory and ranks.
  expect(await profile(dovW)).toMatchObject({ disqualified: false, season: { status: 'ranked', rank: 1 } });
});

it('withholds season status until history is verified but still reports the liquidation', async () => {
  liquidated();
  const other = createStore(':memory:');
  const second = Fastify();
  await arenaRoutes(second, { store: other, season, getRuntimeHealth: () => runtime, now: () => nowSec * 1000 });
  other.updateSyncSuccess(900, nowSec * 1000);
  other.fillHistory.startCapture(100);
  other.recordAttributionCapture(180, 900);
  other.fillHistory.recordReplayTimes(new Map([[100, (start - 5000) * 1000], [180, (start - 4000) * 1000], [900, nowSec * 1000]]));
  other.recordArenaAttribution({
    portfolioCreations: [{ wallet: ariW.toBase58(), portfolio: ari.toBase58(), slot: 190, blockTime: start - 4000,
      signature: 'init-ari', referrer: null }],
    liquidations: [{ victimPortfolio: ari.toBase58(), recipientPortfolio: maker.toBase58(), slot: 300,
      blockTime: start + 100, signature: 'liq', invocationIndex: 0 }],
  });
  const body = (await second.inject(`/api/arena/traders/${ariW}`)).json();
  expect(body.disqualified).toBe(true);
  expect(body.season).toMatchObject({ status: 'provisional', rank: null });
  await second.close();
  other.close();
});

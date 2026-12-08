import Fastify from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createStore, type Store } from '../store.js';
import { WEEK } from '../arena/weekly.js';
import type { SyncerRuntimeHealth } from '../syncer.js';
import { arenaRoutes } from './arena.js';

const start = Date.parse('2026-12-07T00:00:00Z') / 1000;
const now = (start + 2 * WEEK + 60) * 1000;
const [maker, ari, beau, ariWallet, beauWallet] = [1, 2, 3, 4, 5]
  .map(n => new PublicKey(new Uint8Array(32).fill(n))) as [PublicKey, PublicKey, PublicKey, PublicKey, PublicKey];
const season = { start, weeks: 3, weeklyPot: 1_000, protocolMaker: maker.toBase58() };
const completeReplay: SyncerRuntimeHealth = {
  verifiedReplayHeadSlot: 600, rpcSlot: 600, rpcReachable: true,
  processedThroughSlot: 600, lastSuccessfulSyncAt: now, lastSyncErrorAt: null,
  lastSyncError: null, lastHeartbeat: now, subscriptions: { core: true }, lastBatch: null, inFlight: false,
};
let store: Store;
let app: ReturnType<typeof Fastify>;
let runtime: SyncerRuntimeHealth;

beforeEach(async () => {
  store = createStore(':memory:');
  app = Fastify();
  runtime = { ...completeReplay };
  await arenaRoutes(app, { store, season, getRuntimeHealth: () => runtime, now: () => now });
  store.updateSyncSuccess(600, now);
  store.fillHistory.startCapture(100);
  store.recordAttributionCapture(100, 600);
  store.fillHistory.recordReplayTimes(new Map([[100, (start - 60) * 1000], [350, (start + WEEK) * 1000], [600, now]]));
  store.recordArenaAttribution({
    portfolioCreations: [[ari, ariWallet], [beau, beauWallet]].map(([portfolio, wallet]) => ({
      wallet: wallet!.toBase58(), portfolio: portfolio!.toBase58(), slot: 100, blockTime: start - 60,
      signature: 'init', referrer: null,
    })),
    liquidations: [],
  });
  for (const [index, portfolio] of [ari, beau].entries()) {
    store.fillHistory.captureFill({
      slot: 200, batchId: 1n, instrumentId: 0, takerSide: 0, price: 100_000_000n,
      qty: BigInt(2 - index) * 1_000_000n, takerPubkey: portfolio.toBuffer(), makerPubkey: portfolio.toBuffer(),
      txSignature: 'settle', isMaker: false, fillIndex: index, orderId: BigInt(index + 1), blockTime: start,
    });
  }
});

afterEach(async () => {
  await app.close();
  store.close();
});

it('serves week one disconnected and pins a wallet below the requested limit', async () => {
  const disconnected = await app.inject('/api/arena/leaderboard?scope=week&week=1&limit=1');
  expect(disconnected.statusCode).toBe(200);
  expect(disconnected.json()).toMatchObject({
    scoring: 'preview', phase: 'closed', coverage: { status: 'verified' }, viewer: null,
    rows: [{ wallet: ariWallet.toBase58(), rank: 1 }],
  });
  const connected = await app.inject(`/api/arena/leaderboard?scope=week&week=1&limit=1&viewer=${beauWallet}`);
  expect(connected.json()).toMatchObject({ viewer: { wallet: beauWallet.toBase58(), rank: 2 } });
  expect((await app.inject('/api/arena/leaderboard?week=1&viewer=invalid')).statusCode).toBe(400);
  expect((await app.inject('/api/arena/season')).json()).toMatchObject({
    season: { start, currentWeek: 3, weeklyPot: 1_000 },
  });
});

it('marks an unresolved week provisional and preserves the week before a later permanent gap', async () => {
  const gap = { batchId: '2', signature: 'missed', slot: 400, blockTime: start + WEEK + 1 };
  store.fillHistory.recordGap({ ...gap, status: 'recoverable' });
  expect((await app.inject('/api/arena/leaderboard?week=2')).json()).toMatchObject({
    coverage: { status: 'recoverable', reason: 'settlement-gap' }, allocatedPoints: 0,
  });
  store.fillHistory.recordGap({ ...gap, status: 'permanent' });
  expect((await app.inject('/api/arena/leaderboard?week=1')).json().coverage.status).toBe('verified');
  for (const week of [2, 3]) {
    expect((await app.inject(`/api/arena/leaderboard?week=${week}`)).json()).toMatchObject({
      coverage: { status: 'incomplete', reason: 'settlement-gap' }, allocatedPoints: null, rows: [],
    });
  }
});

it('requires temporal coverage and replay verification independently of process freshness', async () => {
  runtime.verifiedReplayHeadSlot = null;
  expect((await app.inject('/api/arena/leaderboard?week=1')).json()).toMatchObject({
    freshness: { status: 'stale' }, coverage: { status: 'recoverable', reason: 'replay-incomplete' },
  });
  runtime.verifiedReplayHeadSlot = 300;
  expect((await app.inject('/api/arena/leaderboard?week=1')).json()).toMatchObject({
    freshness: { status: 'stale' }, coverage: { status: 'recoverable', throughBlockTime: start - 60 },
  });
  runtime.verifiedReplayHeadSlot = 600;
  runtime.rpcReachable = false;
  expect((await app.inject('/api/arena/leaderboard?week=1')).json()).toMatchObject({
    freshness: { status: 'stale' }, coverage: { status: 'verified' },
  });
});

it('pins a ranked viewer outside the leaders with the full weekly row', async () => {
  const body = (await app.inject(`/api/arena/leaderboard?week=1&limit=1&viewer=${beauWallet}`)).json();
  expect(body.rows).toHaveLength(1);
  expect(body.rows.map((row: { wallet: string }) => row.wallet)).not.toContain(beauWallet.toBase58());
  expect(body.viewer).toMatchObject({
    wallet: beauWallet.toBase58(), rank: 2, portfolio: beau.toBase58(), streakMultiplier: 1,
    breakdown: { maker: 0, streakBonus: 0 },
  });
});

it('reports a connected viewer with no weekly rank as unranked, never with an invented rank', async () => {
  const stranger = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
  const week1 = (await app.inject(`/api/arena/leaderboard?week=1&viewer=${stranger}`)).json();
  expect(week1.viewer).toEqual({ wallet: stranger, rank: null });
  // A wallet that traded in week one has no row in the empty week two.
  const week2 = (await app.inject(`/api/arena/leaderboard?week=2&viewer=${ariWallet}`)).json();
  expect(week2).toMatchObject({ rows: [], allocatedPoints: 0, viewer: { wallet: ariWallet.toBase58(), rank: null } });
});

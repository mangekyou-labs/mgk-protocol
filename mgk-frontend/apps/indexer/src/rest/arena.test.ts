import Fastify from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore, type Store } from '../store.js';
import { WEEK } from '../arena/constants.js';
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
    scoring: 'official', phase: 'closed', coverage: { status: 'verified' }, viewer: null,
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
  expect(week1.viewer).toEqual({ wallet: stranger, rank: null, disqualified: false });
  // A wallet that traded in week one has no row in the empty week two.
  const week2 = (await app.inject(`/api/arena/leaderboard?week=2&viewer=${ariWallet}`)).json();
  expect(week2).toMatchObject({ rows: [], allocatedPoints: 0, viewer: { wallet: ariWallet.toBase58(), rank: null } });
});

describe('trader profile', () => {
  const profile = async (wallet: PublicKey | string) => (await app.inject(`/api/arena/traders/${wallet}`)).json();

  it('breaks season points into components that sum to the total and lists recent fills with order ids', async () => {
    const body = await profile(ariWallet);
    expect(body.breakdown.taker).toBeCloseTo(666.666667, 5);
    expect(body.breakdown).toMatchObject({ maker: 0, streakBonus: 0, refereeBonus: 0, referralShare: 0 });
    const { taker, maker, streakBonus, refereeBonus, referralShare } = body.breakdown;
    expect(taker + maker + streakBonus + refereeBonus + referralShare).toBeCloseTo(body.points, 9);
    expect(body.points).toBeCloseTo(666.666667, 5);
    // The streak lapsed over the two idle weeks since the only fill.
    expect(body).toMatchObject({ streak: 0, streakMultiplier: 1 });
    expect(body.weeks[0]).toMatchObject({ week: 1, rank: 1, notional: 200, breakdown: { maker: 0 } });
    expect(body.weeks[0].breakdown.taker).toBeCloseTo(666.666667, 5);
    expect(body.fills).toEqual([{
      orderId: '1', batchId: '1', week: 1, role: 'taker', price: 100, qty: 2, notional: 200,
      blockTime: start, signature: 'settle',
    }]);
  });

  it('evaluates the streak as of now rather than as of the last active week', async () => {
    // Consecutive fills on days 12 and 13; now is the first minute of day 14, so the streak is alive but one day idle.
    for (const [index, day] of [12, 13].entries()) {
      store.fillHistory.captureFill({
        slot: 560 + index, batchId: BigInt(5 + index), instrumentId: 0, takerSide: 0, price: 100_000_000n, qty: 1_000_000n,
        takerPubkey: ari.toBuffer(), makerPubkey: ari.toBuffer(), txSignature: `late-${index}`, isMaker: false, fillIndex: 0,
        orderId: BigInt(20 + index), blockTime: start + day * 86_400 + 10,
      });
    }
    expect(await profile(ariWallet)).toMatchObject({ streak: 2, streakMultiplier: 1.1 });
  });

  it('shows a referral-only wallet its referral earnings with no fills', async () => {
    const [referee, refereeWallet, referrer] = [17, 18, 16].map(n => new PublicKey(new Uint8Array(32).fill(n))) as [PublicKey, PublicKey, PublicKey];
    store.recordArenaAttribution({
      portfolioCreations: [{ wallet: refereeWallet.toBase58(), portfolio: referee.toBase58(), slot: 100, blockTime: start - 60,
        signature: 'init2', referrer: referrer.toBase58() }],
      liquidations: [],
    });
    store.fillHistory.captureFill({
      slot: 210, batchId: 1n, instrumentId: 0, takerSide: 0, price: 100_000_000n, qty: 1_000_000n,
      takerPubkey: referee.toBuffer(), makerPubkey: referee.toBuffer(), txSignature: 'settle', isMaker: false, fillIndex: 5,
      orderId: 9n, blockTime: start,
    });
    const body = await profile(referrer);
    expect(body.fills).toEqual([]);
    expect(body.breakdown).toMatchObject({ taker: 0, maker: 0, streakBonus: 0 });
    expect(body.breakdown.referralShare).toBeCloseTo(25, 5);
    expect(body.points).toBeCloseTo(25, 5);
    expect(body).toMatchObject({ streak: 0, streakMultiplier: 1, season: { status: 'unranked' } });
  });
});

describe('referrals', () => {
  const [carol, carolWallet, erin, erinWallet, frank, frankWallet, dave] = [10, 11, 12, 13, 14, 15, 16]
    .map(n => new PublicKey(new Uint8Array(32).fill(n)));
  const week2 = start + WEEK + 60;

  function refer(portfolio: PublicKey, wallet: PublicKey, referrer: PublicKey) {
    store.recordArenaAttribution({
      portfolioCreations: [{ wallet: wallet.toBase58(), portfolio: portfolio.toBase58(), slot: 100,
        blockTime: start - 60, signature: `init-${wallet}`, referrer: referrer.toBase58() }],
      liquidations: [],
    });
  }
  let nextIndex = 10;
  function trade(portfolio: PublicKey, qty: number, blockTime: number) {
    store.fillHistory.captureFill({
      slot: blockTime === start ? 200 : 300, batchId: 1n, instrumentId: 0, takerSide: 0, price: 100_000_000n,
      qty: BigInt(qty) * 1_000_000n, takerPubkey: portfolio.toBuffer(), makerPubkey: portfolio.toBuffer(),
      txSignature: 'settle', isMaker: false, fillIndex: nextIndex++, orderId: BigInt(nextIndex), blockTime,
    });
  }
  const week = async (n: number) => (await app.inject(`/api/arena/leaderboard?week=${n}`)).json();
  const row = (body: { rows: { wallet: string; breakdown: Record<string, number>; points: number }[] }, wallet: PublicKey) => body.rows.find(r => r.wallet === wallet.toBase58());

  beforeEach(() => {
    refer(carol!, carolWallet!, ariWallet);
    refer(erin!, erinWallet!, dave!);
    refer(frank!, frankWallet!, ariWallet);
    trade(carol!, 10, start);
    trade(erin!, 1, start);
    trade(frank!, 1, start);
    trade(frank!, 10, week2);
  });

  it('pays the referrer 10% of pot share and the referee 5% from the threshold-crossing week without stacking', async () => {
    const body = await week(1);
    // Raw weights: ari 200, beau 100, carol 1000, erin 100, frank 100 of 1500.
    expect(row(body, carolWallet!)?.breakdown).toMatchObject({ taker: expect.closeTo(666.666667, 5), refereeBonus: expect.closeTo(33.333333, 5) });
    expect(row(body, carolWallet!)?.points).toBeCloseTo(700, 5);
    expect(row(body, ariWallet)?.breakdown.referralShare).toBeCloseTo(66.666667 + 6.666667, 5);
    expect(row(body, frankWallet!)?.breakdown.refereeBonus).toBe(0);
  });

  it('does not back pay a referee who crosses the threshold in a later week', async () => {
    const week1 = await week(1);
    const week2Body = await week(2);
    expect(row(week1, frankWallet!)?.breakdown.refereeBonus).toBe(0);
    expect(row(week2Body, frankWallet!)?.breakdown.refereeBonus).toBeCloseTo(50, 5);
    // Ari traded in week one only, so week two pays referral points without a rank.
    expect(row(week2Body, ariWallet)).toBeUndefined();
    const viewer = (await app.inject(`/api/arena/leaderboard?week=2&viewer=${ariWallet}`)).json().viewer;
    expect(viewer).toMatchObject({ wallet: ariWallet.toBase58(), rank: null });
    expect(viewer.points).toBeCloseTo(100, 5);
  });

  it('pays a referrer without a portfolio, leaves them unranked and exposes totals through the trader endpoint', async () => {
    const body = await week(1);
    expect(row(body, dave!)).toBeUndefined();
    const profile = (await app.inject(`/api/arena/traders/${dave}`)).json();
    expect(profile).toMatchObject({
      wallet: dave!.toBase58(), portfolio: null,
      referral: { count: 1, referees: [{ wallet: erinWallet!.toBase58() }] },
    });
    expect(profile.referral.points).toBeCloseTo(6.666667, 5);
    expect(profile.weeks[0]).toMatchObject({ rank: null });
    expect(profile.weeks[0].referralShare).toBeCloseTo(6.666667, 5);
    const referrer = (await app.inject(`/api/arena/traders/${ariWallet}`)).json();
    expect(referrer.referral.count).toBe(2);
    expect(referrer.referral.points).toBeCloseTo(66.666667 + 6.666667 + 100, 5);
    expect((await app.inject('/api/arena/traders/nope')).statusCode).toBe(400);
  });

  it('keeps the first referral when a retried creation names another referrer', async () => {
    refer(carol!, carolWallet!, beauWallet);
    expect((await app.inject(`/api/arena/traders/${beauWallet}`)).json().referral.count).toBe(0);
    expect((await app.inject(`/api/arena/traders/${carolWallet}`)).json().referral.referredBy).toBe(ariWallet.toBase58());
  });
});

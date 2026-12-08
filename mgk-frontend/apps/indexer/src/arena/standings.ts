import bs58 from 'bs58';
import type { Store } from '../store.js';
import type { SyncerRuntimeHealth } from '../syncer.js';
import { scoreSeason } from './season.js';
import { scoreWeekly, WEEK, type ArenaSeason } from './weekly.js';

const FRESH_FOR_MS = 120_000;
const RECENT_FILLS = 20;
/** Fill prices and quantities are fixed-point with six decimals. */
const FILL_UNIT = 1e6;

export function readArenaSeason(season: ArenaSeason, nowMs: number) {
  const week = Math.floor((nowMs / 1000 - season.start) / WEEK) + 1;
  return {
    start: season.start,
    end: season.start + season.weeks * WEEK,
    weeks: season.weeks,
    weeklyPot: season.weeklyPot,
    currentWeek: week >= 1 && week <= season.weeks ? week : null,
    defaultWeek: Math.min(Math.max(week, 1), season.weeks),
  };
}

export function readArenaFreshness(runtime: SyncerRuntimeHealth, nowMs: number) {
  const { rpcSlot, rpcReachable, lastSuccessfulSyncAt, lastSyncError, verifiedReplayHeadSlot } = runtime;
  const fresh = rpcReachable === true && rpcSlot !== null && verifiedReplayHeadSlot != null &&
    verifiedReplayHeadSlot >= rpcSlot && lastSyncError === null && lastSuccessfulSyncAt !== null &&
    nowMs - lastSuccessfulSyncAt <= FRESH_FOR_MS;
  return { status: fresh ? 'fresh' as const : 'stale' as const, lastSuccessfulSyncAt };
}

type Weeks = ReturnType<typeof scoreWeekly>;

/** Capture completeness for fills and attribution from the official start through `periodEnd`. */
function readCoverage(
  store: Store, season: ArenaSeason, periodStart: number, periodEnd: number, weeks: Weeks, runtime: SyncerRuntimeHealth, now: number,
  requireLiquidationCapture = false,
) {
  const phase = now < periodStart ? 'upcoming' as const : now < periodEnd ? 'active' as const : 'closed' as const;
  const capture = store.fillHistory.getCoverage();
  const attribution = store.getAttributionCapture();
  const { processedThroughSlot } = store.getSyncState();
  const throughSlot = Math.min(processedThroughSlot ?? -1, runtime.verifiedReplayHeadSlot ?? -1);
  const fromSlot = Math.max(capture.capturedFromSlot ?? Infinity, attribution?.capturedFromSlot ?? Infinity);
  const bounds = store.fillHistory.getReplayTimeBounds(fromSlot, Math.min(throughSlot, attribution?.capturedThroughSlot ?? -1));

  const affected = capture.gaps.filter(gap => {
    if (gap.blockTime !== null) return gap.blockTime >= season.start && gap.blockTime < periodEnd;
    // A missing timestamp only rules out a period when surrounding observed
    // slots place the gap outside it. Equal timestamps can span more than one slot.
    const before = store.fillHistory.getReplayTimeBounds(0, gap.slot).last;
    const after = store.fillHistory.getReplayTimeBounds(gap.slot, processedThroughSlot ?? -1).first;
    return (before === null || before.blockTime < periodEnd) &&
      (after === null || after.blockTime >= season.start);
  });

  const unmatched = [...new Set(weeks.flatMap(item => item.unmatchedPortfolios))].sort();
  const permanent = affected.some(gap => gap.status === 'permanent');
  // Liquidations decide whose inventory fills alone can explain, so season
  // standings need that capture to reach as far as the fills do.
  const liquidationsCaptured = !requireLiquidationCapture || (attribution !== null && capture.capturedFromSlot !== null &&
    processedThroughSlot !== null && attribution.capturedFromSlot <= capture.capturedFromSlot &&
    attribution.capturedThroughSlot >= processedThroughSlot);
  // Season standings also read the pre-season opening price. Without a canonical position, same-slot settlements cannot be ordered.
  const unordered = store.fillHistory.getUnorderedSlots(requireLiquidationCapture ? 0 : periodStart, periodEnd).length > 0;
  const reason = affected.length > 0 ? 'settlement-gap'
    : unordered ? 'ordering-unverified'
    : unmatched.length > 0 ? 'wallet-attribution'
    : !bounds.first || bounds.first.blockTime >= season.start ? 'replay-incomplete'
    : !bounds.last || bounds.last.blockTime < (phase === 'closed' ? periodEnd : now) ? 'replay-incomplete'
    : phase === 'upcoming' ? 'replay-incomplete'
    : !liquidationsCaptured ? 'liquidation-capture'
    : null;
  return { phase, permanent, coverage: {
    status: permanent ? 'incomplete' as const : reason ? 'recoverable' as const : 'verified' as const,
    reason,
    throughBlockTime: bounds.last?.blockTime ?? null,
    unmatchedPortfolios: unmatched,
  } };
}

/** Portfolios liquidated as the victim during the season, by the end of `before`; a prior season does not count. */
function liquidatedVictims(
  liquidations: readonly { victimPortfolio: string; blockTime: number }[], season: ArenaSeason, now: number, before: number,
) {
  const end = season.start + season.weeks * WEEK;
  return new Set(liquidations
    .filter(event => event.blockTime >= season.start && event.blockTime < end && event.blockTime <= now && event.blockTime < before)
    .map(event => event.victimPortfolio));
}

export function readWeeklyStandings(store: Store, season: ArenaSeason, week: number, runtime: SyncerRuntimeHealth, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  const fills = store.fillHistory.getVerifiedFills(season.start, Math.min(now + 1, season.start + season.weeks * WEEK));
  const { portfolioCreations, liquidations, referrals } = store.getArenaAttribution();
  const weeks = scoreWeekly(season, fills, portfolioCreations, now, referrals);
  const { unmatchedPortfolios: _, ...standings } = weeks[week - 1]!;
  const victims = liquidatedVictims(liquidations, season, now, standings.end);
  const victimWallets = new Set(portfolioCreations.filter(item => victims.has(item.portfolio)).map(item => item.wallet));
  const { phase, permanent, coverage } = readCoverage(store, season, standings.start, standings.end, weeks.slice(0, week), runtime, now);
  // Points are official once the closed week's capture, wallet attribution and
  // referral scoring are all verified; anything earlier is an estimate.
  const scoring = phase === 'closed' && coverage.status === 'verified' ? 'official' as const : 'preview' as const;
  return { ...standings, phase, coverage, scoring,
    rows: permanent ? [] : standings.rows.map(row => ({ ...row, disqualified: victims.has(row.portfolio) })),
    victimWallets,
    referrals: permanent ? [] : standings.referrals,
    allocatedPoints: permanent ? null : standings.allocatedPoints };
}

export function readSeasonStandings(store: Store, season: ArenaSeason, runtime: SyncerRuntimeHealth, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  const end = season.start + season.weeks * WEEK;
  const fills = store.fillHistory.getVerifiedFills(0, Math.min(now + 1, end));
  const { portfolioCreations, liquidations, referrals } = store.getArenaAttribution();
  const weeks = scoreWeekly(season, fills, portfolioCreations, now, referrals);
  const { phase, coverage } = readCoverage(store, season, season.start, end, weeks, runtime, now, true);
  const { capturedFromSlot, gaps } = store.fillHistory.getCoverage();
  const attribution = store.getAttributionCapture();
  const scored = scoreSeason({
    config: season, fills, portfolioCreations, liquidations, gaps, throughTime: now,
    capturedFromSlot: Math.max(capturedFromSlot ?? Infinity, attribution?.capturedFromSlot ?? Infinity),
    weeklyRows: weeks.flatMap(item => item.rows),
  });
  // Rankings are withheld until fills, liquidations and opening inventory are verified from the official start.
  const verified = coverage.status === 'verified';
  const scoring = phase === 'closed' && verified ? 'official' as const : 'preview' as const;
  return { phase, coverage, scoring, rows: verified ? scored.rows : [], excluded: verified ? scored.excluded : [],
    opening: scored.opening, valuation: scored.valuation };
}

export function readTraderReferrals(
  store: Store, season: ArenaSeason, wallet: string, runtime: SyncerRuntimeHealth, nowMs: number,
) {
  const now = Math.floor(nowMs / 1000);
  const fills = store.fillHistory.getVerifiedFills(season.start, Math.min(now + 1, season.start + season.weeks * WEEK));
  const { portfolioCreations, liquidations, referrals } = store.getArenaAttribution();
  const weeks = scoreWeekly(season, fills, portfolioCreations, now, referrals);
  const portfolio = portfolioCreations.find(item => item.wallet === wallet)?.portfolio ?? null;
  const disqualified = portfolio !== null &&
    liquidatedVictims(liquidations, season, now, season.start + season.weeks * WEEK).has(portfolio);
  const standing = readSeasonStandings(store, season, runtime, nowMs);
  const ranked = standing.rows.find(row => row.wallet === wallet);
  const excluded = standing.excluded.find(row => row.wallet === wallet);
  // Season standings are withheld until history is verified, so only the liquidation itself is reported before then.
  const seasonStatus = standing.coverage.status !== 'verified' ? { status: 'provisional' as const, reason: null, rank: null }
    : ranked ? { status: 'ranked' as const, reason: null, rank: ranked.rank }
    : excluded ? { status: excluded.status, reason: excluded.reason, rank: null }
    : { status: 'unranked' as const, reason: null, rank: null };
  const byReferee = new Map<string, number>();
  const history = weeks.map(({ week, rows, referrals: earned }) => {
    const earnedHere = earned.find(item => item.referrer === wallet);
    for (const { wallet: referee, points } of earnedHere?.referees ?? []) {
      byReferee.set(referee, (byReferee.get(referee) ?? 0) + points);
    }
    return { week, points: earnedHere?.points ?? 0, row: rows.find(row => row.wallet === wallet) ?? null };
  });
  const referred = referrals.filter(item => item.referrer === wallet);
  const total = { taker: 0, maker: 0, streakBonus: 0, refereeBonus: 0, referralShare: 0 };
  const weeksOut = history.map(({ week, points, row }) => {
    const breakdown = row?.breakdown ?? { taker: 0, maker: 0, streakBonus: 0, refereeBonus: 0, referralShare: points };
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += breakdown[key];
    return {
      week, referralShare: points, refereeBonus: row?.breakdown.refereeBonus ?? 0, points: row?.points ?? points,
      rank: row?.rank ?? null, notional: row?.notional ?? 0, breakdown,
    };
  });
  // Streak and multiplier come from the latest week with fills, as of that week.
  const latest = [...history].reverse().find(item => item.row)?.row;
  const recentFills = portfolio === null ? [] : fills
    .filter(fill => bs58.encode(fill.taker_pubkey) === portfolio)
    .sort((a, b) => b.block_time - a.block_time || b.slot - a.slot || (b.tx_position ?? 0) - (a.tx_position ?? 0) ||
      (b.ix_position ?? 0) - (a.ix_position ?? 0) || b.fill_index - a.fill_index)
    .slice(0, RECENT_FILLS)
    .map(fill => ({
      orderId: fill.order_id, batchId: String(fill.batch_id),
      week: Math.floor((fill.block_time - season.start) / WEEK) + 1,
      role: fill.is_maker !== 0 ? 'maker' as const : 'taker' as const,
      price: fill.price / FILL_UNIT, qty: fill.qty / FILL_UNIT, notional: fill.price * fill.qty / FILL_UNIT ** 2,
      blockTime: fill.block_time, signature: fill.tx_signature.toString(),
    }));
  return {
    wallet,
    portfolio,
    disqualified,
    season: seasonStatus,
    referral: {
      count: referred.length,
      points: [...byReferee.values()].reduce((sum, points) => sum + points, 0),
      referees: referred.map(({ wallet: referee }) => ({ wallet: referee, points: byReferee.get(referee) ?? 0 })),
      referredBy: referrals.find(item => item.wallet === wallet)?.referrer ?? null,
    },
    streak: latest?.streak ?? 0,
    streakMultiplier: latest?.streakMultiplier ?? 1,
    breakdown: total,
    points: weeksOut.reduce((sum, item) => sum + item.points, 0),
    weeks: weeksOut,
    fills: recentFills,
  };
}

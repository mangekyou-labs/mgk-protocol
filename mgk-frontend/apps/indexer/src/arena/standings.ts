import type { Store } from '../store.js';
import type { SyncerRuntimeHealth } from '../syncer.js';
import { scoreSeason } from './season.js';
import { scoreWeekly, WEEK, type ArenaSeason } from './weekly.js';

const FRESH_FOR_MS = 120_000;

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
  const reason = affected.length > 0 ? 'settlement-gap'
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

export function readWeeklyStandings(store: Store, season: ArenaSeason, week: number, runtime: SyncerRuntimeHealth, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  const fills = store.fillHistory.getVerifiedFills(season.start, Math.min(now + 1, season.start + season.weeks * WEEK));
  const { portfolioCreations } = store.getArenaAttribution();
  const weeks = scoreWeekly(season, fills, portfolioCreations, now);
  const { unmatchedPortfolios: _, ...standings } = weeks[week - 1]!;
  const { phase, permanent, coverage } = readCoverage(store, season, standings.start, standings.end, weeks.slice(0, week), runtime, now);
  return { ...standings, phase, coverage,
    rows: permanent ? [] : standings.rows,
    allocatedPoints: permanent ? null : standings.allocatedPoints };
}

export function readSeasonStandings(store: Store, season: ArenaSeason, runtime: SyncerRuntimeHealth, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  const end = season.start + season.weeks * WEEK;
  const fills = store.fillHistory.getVerifiedFills(0, Math.min(now + 1, end));
  const { portfolioCreations, liquidations } = store.getArenaAttribution();
  const weeks = scoreWeekly(season, fills, portfolioCreations, now);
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
  return { phase, coverage, rows: verified ? scored.rows : [], excluded: verified ? scored.excluded : [],
    opening: scored.opening, valuation: scored.valuation };
}

import type { Store } from '../store.js';
import type { SyncerRuntimeHealth } from '../syncer.js';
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

export function readWeeklyStandings(store: Store, season: ArenaSeason, week: number, runtime: SyncerRuntimeHealth, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  const fills = store.fillHistory.getVerifiedFills(season.start, Math.min(now + 1, season.start + season.weeks * WEEK));
  const { portfolioCreations } = store.getArenaAttribution();
  const weeks = scoreWeekly(season, fills, portfolioCreations, now);
  const { unmatchedPortfolios: _, ...standings } = weeks[week - 1]!;
  const phase = now < standings.start ? 'upcoming' as const : now < standings.end ? 'active' as const : 'closed' as const;

  const capture = store.fillHistory.getCoverage();
  const attribution = store.getAttributionCapture();
  const { processedThroughSlot } = store.getSyncState();
  const throughSlot = Math.min(processedThroughSlot ?? -1, runtime.verifiedReplayHeadSlot ?? -1);
  const fromSlot = Math.max(capture.capturedFromSlot ?? Infinity, attribution?.capturedFromSlot ?? Infinity);
  const bounds = store.fillHistory.getReplayTimeBounds(fromSlot, Math.min(throughSlot, attribution?.capturedThroughSlot ?? -1));

  const affected = capture.gaps.filter(gap => {
    if (gap.blockTime !== null) return gap.blockTime >= season.start && gap.blockTime < standings.end;
    // A missing timestamp only rules out a period when surrounding observed
    // slots place the gap outside it. Equal timestamps can span more than one slot.
    const before = store.fillHistory.getReplayTimeBounds(0, gap.slot).last;
    const after = store.fillHistory.getReplayTimeBounds(gap.slot, processedThroughSlot ?? -1).first;
    return (before === null || before.blockTime < standings.end) &&
      (after === null || after.blockTime >= season.start);
  });

  const unmatched = [...new Set(weeks.slice(0, week).flatMap(item => item.unmatchedPortfolios))].sort();
  const permanent = affected.some(gap => gap.status === 'permanent');
  const reason = affected.length > 0 ? 'settlement-gap'
    : unmatched.length > 0 ? 'wallet-attribution'
    : !bounds.first || bounds.first.blockTime >= season.start ? 'replay-incomplete'
    : !bounds.last || bounds.last.blockTime < (phase === 'closed' ? standings.end : now) ? 'replay-incomplete'
    : phase === 'upcoming' ? 'replay-incomplete'
    : null;
  const coverage = {
    status: permanent ? 'incomplete' as const : reason ? 'recoverable' as const : 'verified' as const,
    reason,
    throughBlockTime: bounds.last?.blockTime ?? null,
    unmatchedPortfolios: unmatched,
  };

  return { ...standings, phase, coverage,
    rows: permanent ? [] : standings.rows,
    allocatedPoints: permanent ? null : standings.allocatedPoints };
}

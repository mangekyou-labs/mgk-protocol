import type { FastifyInstance } from 'fastify';
import type { Store } from '../store.js';
import { DAY, WEEK } from '../arena/constants.js';
import { buildPilotLinkage, type PilotLinkage, type PilotPlacement } from '../arena/pilotLinkage.js';

export interface PilotSeason {
  start: number;
  /** Whole weeks; the season is the half-open interval [start, start + weeks * 7 days). */
  weeks: number;
  protocolMaker: string;
}

const WINDOW = WEEK;
const utcDay = (time: number) => Math.floor(time / DAY);

function summarize(outcomes: { start: number; complete: boolean; success: boolean }[]) {
  const done = outcomes.filter(o => o.complete);
  const byDay = new Map<number, { numerator: number; denominator: number }>();
  for (const o of done) {
    const day = utcDay(o.start);
    const cohort = byDay.get(day) ?? { numerator: 0, denominator: 0 };
    cohort.denominator++;
    if (o.success) cohort.numerator++;
    byDay.set(day, cohort);
  }
  // A cohort is complete only when no wallet that started that UTC day is still inside its window.
  const immatureDays = new Set(outcomes.filter(o => !o.complete).map(o => utcDay(o.start)));
  const cohorts = [...byDay].sort(([x], [y]) => x - y).map(([day, c]) => ({
    cohort: new Date(day * DAY * 1000).toISOString().slice(0, 10), complete: !immatureDays.has(day), ...c,
    percent: (c.numerator / c.denominator) * 100,
  }));
  const numerator = done.filter(o => o.success).length;
  return {
    numerator, denominator: done.length, percent: done.length ? (numerator / done.length) * 100 : null,
    immature: outcomes.length - done.length, baseline: cohorts.find(c => c.complete) ?? null, cohorts,
  };
}

export function computePilotReport(linkage: PilotLinkage, season: PilotSeason, now: number) {
  const reasons = [...linkage.reasons];
  const end = season.start + season.weeks * WEEK;
  const inSeason = (t: number | null) => t !== null && t >= season.start && t < end;
  const orders = linkage.placements.filter(p => p.wallet !== season.protocolMaker && inSeason(p.acceptedAt));
  const byOrder = new Map<string, number[]>();
  for (const fill of linkage.fills) {
    if (fill.wallet === season.protocolMaker || !inSeason(fill.blockTime) || !fill.placement) continue;
    (byOrder.get(fill.orderId) ?? byOrder.set(fill.orderId, []).get(fill.orderId)!).push(fill.blockTime);
  }
  const firstFill = (p: PilotPlacement) => byOrder.get(p.orderId)?.reduce((a, b) => Math.min(a, b)) ?? null;
  const fillsIn = (p: PilotPlacement, from: number, to: number) => (byOrder.get(p.orderId) ?? []).some(t => t >= from && t < to);
  const observed = linkage.observedThroughTime;
  // A window is only fully observed once the clock and the replayed history are both past its cutoff.
  const observedPast = (cutoff: number) => cutoff <= now && observed !== null && observed >= cutoff;
  if (orders.some(p => p.acceptedAt! + WINDOW <= now && !observedPast(p.acceptedAt! + WINDOW)) && !reasons.includes('replay_behind')) {
    reasons.push('replay_behind');
  }

  const wallets = new Map<string, PilotPlacement[]>();
  for (const order of orders) (wallets.get(order.wallet) ?? wallets.set(order.wallet, []).get(order.wallet)!).push(order);

  const conversion: { start: number; complete: boolean; success: boolean }[] = [];
  const retention: { start: number; complete: boolean; success: boolean; freshUnfilled: boolean }[] = [];
  for (const list of wallets.values()) {
    const start = Math.min(...list.map(p => p.acceptedAt!));
    conversion.push({ start, complete: observedPast(start + WINDOW), success: list.some(p => fillsIn(p, start, start + WINDOW)) });
    const firsts = list.map(firstFill).filter((t): t is number => t !== null);
    if (!firsts.length) continue;
    const first = Math.min(...firsts), cutoff = first + WINDOW;
    const fresh = list.filter(p => utcDay(p.acceptedAt!) > utcDay(first) && p.acceptedAt! < cutoff);
    const returned = fresh.some(p => fillsIn(p, first, cutoff));
    retention.push({ start: first, complete: observedPast(cutoff), success: returned, freshUnfilled: fresh.length > 0 && !returned });
  }

  const finalReasons = [...new Set(reasons)].sort();
  if (finalReasons.length) {
    return {
      season, coverage: { status: 'incomplete' as const, reasons: finalReasons },
      conversion: { baseline: null, numerator: null, denominator: null, percent: null },
      retention: { baseline: null, numerator: null, denominator: null, percent: null, freshOrderNoFill: null },
    };
  }
  const retained = summarize(retention);
  return {
    season, coverage: { status: 'complete' as const, reasons: [] as string[] },
    conversion: summarize(conversion),
    retention: { ...retained, freshOrderNoFill: retention.filter(r => r.complete && r.freshUnfilled).length },
  };
}

export async function arenaPilotRoutes(
  app: FastifyInstance, store: Store, season: PilotSeason | null, now = () => Math.floor(Date.now() / 1000),
): Promise<void> {
  app.get('/api/arena/pilot', async () => {
    if (!season) return { season: null, coverage: { status: 'incomplete', reasons: ['season_unconfigured'] } };
    return computePilotReport(buildPilotLinkage(store), season, now());
  });
}

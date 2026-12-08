import bs58 from 'bs58';
import type { Liquidation } from '../arenaAttribution.js';
import type { SettlementGap, VerifiedFill } from '../fillHistory.js';
import { FILL_UNIT, WEEK, rawToUsd } from './constants.js';
import type { ArenaSeason, WeeklyRow } from './weekly.js';

export type UnavailableReason = 'opening-inventory' | 'opening-price' | 'takeover';

export interface SeasonTrader {
  wallet: string;
  portfolio: string;
  status: 'ranked' | 'disqualified' | 'unavailable';
  reason: UnavailableReason | null;
  seasonPnl: number | null;
  arenaScore: number | null;
  notional: number;
  points: number;
  streak: number;
  streakMultiplier: number;
}

export interface ClearingReference {
  price: number;
  blockTime: number;
}

interface Inputs {
  config: ArenaSeason;
  /** Verified fills of every participant in canonical settlement order. */
  fills: readonly VerifiedFill[];
  portfolioCreations: readonly { portfolio: string; wallet: string; slot: number; blockTime: number | null }[];
  liquidations: readonly Liquidation[];
  gaps: readonly SettlementGap[];
  /** First slot from which both fills and liquidations were captured. */
  capturedFromSlot: number;
  throughTime: number;
  weeklyRows: readonly WeeklyRow[];
  /** Streak and multiplier per wallet as of now, from the weekly scoring. */
  streaks: ReadonlyMap<string, { streak: number; streakMultiplier: number }>;
}

const abs = (value: bigint) => (value < 0n ? -value : value);

/** Positive for a buy by the participant, negative for a sell. */
function signedQty(fill: VerifiedFill) {
  // taker_side is the taker's side; a maker trades the opposite way.
  const buys = fill.is_maker !== 0 ? fill.taker_side === 1 : fill.taker_side === 0;
  return buys ? BigInt(fill.qty) : -BigInt(fill.qty);
}

/** Last priced fill in [from, to). Fills arrive in settlement order, so a later one wins a timestamp tie. */
function lastClearing(fills: readonly VerifiedFill[], from: number, to: number) {
  let found: VerifiedFill | null = null;
  for (const fill of fills) {
    if (fill.block_time < from || fill.block_time >= to || fill.price <= 0 || fill.qty <= 0) continue;
    if (!found || fill.block_time >= found.block_time) found = fill;
  }
  return found;
}

const asReference = (fill: VerifiedFill | null): ClearingReference | null =>
  fill ? { price: fill.price / FILL_UNIT, blockTime: fill.block_time } : null;

export function scoreSeason({ config, fills, portfolioCreations, liquidations, gaps, capturedFromSlot, throughTime, weeklyRows, streaks }: Inputs) {
  const end = config.start + config.weeks * WEEK;
  const cutoff = Math.min(throughTime + 1, end);
  const opening = lastClearing(fills, 0, config.start);
  const valuation = lastClearing(fills, config.start, cutoff);
  // A hole before the reference price could hide fills (inventory); one between it
  // and the boundary could hide a later price. Any hole leaves carried positions unverified.
  const refTime = opening?.block_time ?? config.start;
  const inventoryGap = gaps.some(gap => gap.blockTime === null || gap.blockTime < refTime);
  const priceGap = gaps.some(gap => gap.blockTime !== null && gap.blockTime >= refTime && gap.blockTime < config.start);

  const creations = new Map(portfolioCreations.map(creation => [creation.portfolio, creation]));
  const points = new Map<string, number>();
  for (const row of weeklyRows) points.set(row.wallet, (points.get(row.wallet) ?? 0) + row.points);

  const byPortfolio = new Map<string, VerifiedFill[]>();
  for (const fill of fills) {
    if (fill.block_time >= cutoff) continue;
    const portfolio = bs58.encode(fill.taker_pubkey);
    if (portfolio === config.protocolMaker) continue;
    const list = byPortfolio.get(portfolio) ?? [];
    list.push(fill);
    byPortfolio.set(portfolio, list);
  }

  const traders: SeasonTrader[] = [];
  for (const [portfolio, own] of byPortfolio) {
    const creation = creations.get(portfolio);
    const seasonFills = own.filter(fill => fill.block_time >= config.start);
    if (!creation || seasonFills.length === 0) continue;
    const { wallet } = creation;
    const current = streaks.get(wallet);
    const base = { wallet, portfolio, notional: 0, points: points.get(wallet) ?? 0, streak: current?.streak ?? 0,
      streakMultiplier: current?.streakMultiplier ?? 1, seasonPnl: null, arenaScore: null };

    const liquidated = (role: 'victimPortfolio' | 'recipientPortfolio', from: number) =>
      liquidations.some(event => event[role] === portfolio && event.blockTime >= from && event.blockTime < end &&
        event.blockTime <= throughTime);
    if (liquidated('victimPortfolio', config.start)) {
      traders.push({ ...base, status: 'disqualified', reason: null });
      continue;
    }

    let reason: UnavailableReason | null = null;
    let openingQty = 0n;
    const createdInSeason = creation.blockTime !== null && creation.blockTime >= config.start;
    // A takeover, or any earlier liquidation, moves inventory without a fill.
    if (liquidated('recipientPortfolio', 0)) reason = 'takeover';
    else if (!createdInSeason) {
      if (creation.slot < capturedFromSlot || inventoryGap || liquidated('victimPortfolio', 0)) reason = 'opening-inventory';
      else openingQty = own.filter(fill => fill.block_time < config.start).reduce((sum, fill) => sum + signedQty(fill), 0n);
    }
    // A flat opening position needs no reference price.
    if (!reason && !createdInSeason && openingQty !== 0n && (priceGap || !opening)) reason = 'opening-price';
    if (reason || !valuation) {
      traders.push({ ...base, status: 'unavailable', reason: reason ?? 'opening-price' });
      continue;
    }

    // Carried inventory enters at the opening price so pre-season moves stay out of the score.
    let qty = openingQty;
    let cost = abs(openingQty) * BigInt(opening?.price ?? 0);
    let realized = 0n;
    let notional = 0n;
    for (const fill of seasonFills) {
      const q = signedQty(fill);
      const price = BigInt(fill.price);
      notional += BigInt(fill.qty) * price;
      if (qty === 0n || qty > 0n === q > 0n) {
        cost += abs(q) * price;
        qty += q;
        continue;
      }
      const held = abs(qty);
      const closed = abs(q) < held ? abs(q) : held;
      const basis = cost * closed / held;
      realized += qty > 0n ? closed * price - basis : basis - closed * price;
      cost -= basis;
      qty += q;
      if (abs(q) > held) cost = (abs(q) - held) * price;
    }
    const mark = BigInt(valuation.price);
    const unrealized = qty === 0n ? 0n : qty > 0n ? qty * mark - cost : cost - abs(qty) * mark;
    const seasonPnl = rawToUsd(realized + unrealized);
    const usdNotional = rawToUsd(notional);
    traders.push({ ...base, status: 'ranked', reason: null, seasonPnl, notional: usdNotional,
      arenaScore: seasonPnl * usdNotional ** 0.25 });
  }

  const rows = traders.filter(trader => trader.status === 'ranked')
    .sort((a, b) => b.arenaScore! - a.arenaScore! || (a.wallet < b.wallet ? -1 : 1))
    .map((trader, index) => ({ ...trader, rank: index + 1 }));
  return {
    rows,
    excluded: traders.filter(trader => trader.status !== 'ranked'),
    opening: asReference(opening),
    valuation: asReference(valuation),
  };
}

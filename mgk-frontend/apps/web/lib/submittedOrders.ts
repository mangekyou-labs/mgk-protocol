import type { UserFill } from '@/lib/stores/useMyFillsStore';
import type { VerifiedLimit } from '@/components/trade/FillToasts';

/** A limit order this app submitted, bound to its confirmed placement. */
export interface SubmittedOrder {
  signature: string;
  /** Position of the core PostOrder invocation in the flattened transaction, as the indexer numbers it. */
  invocationIndex: number;
  market: string;
  book: string;
  portfolio: string;
  side: 'buy' | 'sell';
  /** Limit price, scaled 1e6 USD like fill prices. */
  limit: number;
}

const submitted = new Map<string, SubmittedOrder>();
const keyOf = (signature: string, invocationIndex: number) => `${signature}:${invocationIndex}`;

export function recordSubmittedOrder(order: SubmittedOrder): void {
  submitted.set(keyOf(order.signature, order.invocationIndex), order);
}

export function resetSubmittedOrders(): void {
  submitted.clear();
}

/**
 * The original limit of the exact order a fill belongs to, or null. Requires a
 * verified indexer placement whose signature, invocation, market, book and
 * participant equal the order this app recorded, and the same side.
 */
export function verifiedLimitFor(fill: UserFill): VerifiedLimit | null {
  const placement = fill.placement;
  if (placement?.status !== 'verified') return null;
  const order = submitted.get(keyOf(placement.signature, placement.invocation_index));
  if (!order) return null;
  if (order.market !== placement.market || order.book !== placement.book || order.portfolio !== placement.portfolio) {
    return null;
  }
  const userSide = fill.role === 'maker' ? 1 - fill.taker_side : fill.taker_side;
  if (userSide !== (order.side === 'buy' ? 0 : 1)) return null;
  return { limit: order.limit };
}

import bs58 from 'bs58';
import type { Store } from '../store.js';

/** A confirmed placement joined to its book-scoped order ID. */
export interface PilotPlacement {
  market: string;
  book: string;
  portfolio: string;
  wallet: string;
  orderId: string;
  signature: string;
  /** Position of the core PostOrder invocation within its transaction. */
  invocationIndex: number;
  acceptedAt: number | null;
  slot: number;
}

export interface PilotFill {
  batchId: number;
  fillIndex: number;
  orderId: string;
  wallet: string;
  blockTime: number;
  signature: string;
}

export type LinkageReason =
  | 'book_checkpoint_missing' | 'multiple_book_checkpoints' | 'allocation_coverage_incomplete'
  | 'settlement_capture_starts_after_checkpoint' | 'settlement_gaps' | 'fill_linkage_unverified'
  | 'block_time_unavailable' | 'replay_behind';

export interface PilotLinkage {
  /** Reasons the order-ID mapping itself cannot be trusted. */
  allocationReasons: LinkageReason[];
  /** Reasons the metrics cannot be trusted (superset of allocationReasons). */
  reasons: LinkageReason[];
  placements: PilotPlacement[];
  fills: (PilotFill & { placement: PilotPlacement | null })[];
  observedThroughTime: number | null;
}

const SIG = (buf: Buffer) => buf.toString('utf8');

/**
 * Rebuild book order IDs from the retained history: the creation checkpoint starts
 * the counter at zero and every successful allocation, in replay order, takes the
 * next ID. Each settled fill's (order ID, participant) must agree with the mapping,
 * so a missed or reordered allocation surfaces as an unverified fill rather than a
 * silently wrong attribution.
 */
export function buildPilotLinkage(store: Store): PilotLinkage {
  const events = store.pilot.events();
  const allocationReasons = new Set<LinkageReason>();
  const reasons = new Set<LinkageReason>();
  const checkpoints = events.filter(e => e.kind === 'checkpoint');
  if (checkpoints.length === 0) allocationReasons.add('book_checkpoint_missing');
  if (checkpoints.length > 1) allocationReasons.add('multiple_book_checkpoints');
  if (events.some(e => e.kind === 'unverified')) allocationReasons.add('allocation_coverage_incomplete');
  const {capturedFromSlot, gaps} = store.fillHistory.getCoverage();
  if (checkpoints[0] && (capturedFromSlot === null || capturedFromSlot > checkpoints[0].slot)) {
    reasons.add('settlement_capture_starts_after_checkpoint');
  }
  if (gaps.length) reasons.add('settlement_gaps');

  const placements: PilotPlacement[] = [];
  const byId = new Map<string, {wallet: string; placement: PilotPlacement | null}>();
  let counter = 0n;
  let started = false;
  for (const event of events) {
    if (event.kind === 'checkpoint') { started = true; counter = 0n; byId.clear(); placements.length = 0; continue; }
    if (event.kind !== 'allocation' || !started) continue;
    const orderId = (counter++).toString();
    let placement: PilotPlacement | null = null;
    if (event.acceptanceIndex !== null && event.portfolio) {
      if (event.blockTime === null) reasons.add('block_time_unavailable');
      placement = {
        market: event.market, book: event.book, portfolio: event.portfolio, wallet: event.wallet!, orderId,
        signature: event.signature, invocationIndex: event.acceptanceIndex, acceptedAt: event.blockTime, slot: event.slot,
      };
      placements.push(placement);
    }
    byId.set(orderId, {wallet: event.wallet!, placement});
  }

  const fills = store.fillHistory.getVerifiedFills(0, Number.MAX_SAFE_INTEGER).map(row => {
    const wallet = bs58.encode(row.taker_pubkey);
    const entry = byId.get(row.order_id);
    const matched = !allocationReasons.size && entry?.wallet === wallet;
    // An order the book never allocated (or a different participant) means the
    // reconstructed counter does not match the chain.
    if (!matched && !allocationReasons.size) reasons.add('fill_linkage_unverified');
    return {
      batchId: row.batch_id, fillIndex: row.fill_index, orderId: row.order_id, wallet, blockTime: row.block_time,
      signature: SIG(row.tx_signature), placement: matched ? entry!.placement : null,
    };
  });
  for (const reason of allocationReasons) reasons.add(reason);
  return {
    allocationReasons: [...allocationReasons], reasons: [...reasons].sort(), placements, fills,
    observedThroughTime: store.pilot.observedThroughTime(),
  };
}

/**
 * Fill-toast contract: `{status: 'verified', ...}` carries the confirmed placement
 * (signature plus PostOrder invocation index, market, book, portfolio, order ID) that
 * the settled fill's order ID and participant resolve to. Anything else is
 * `{status: 'unverified'}` and the toast must not claim an original limit.
 */
export function toPlacement(placement: PilotPlacement | null | undefined) {
  if (!placement) return { status: 'unverified' as const };
  return {
    status: 'verified' as const, signature: placement.signature, invocation_index: placement.invocationIndex,
    market: placement.market, book: placement.book, portfolio: placement.portfolio, order_id: placement.orderId,
    accepted_at: placement.acceptedAt,
  };
}

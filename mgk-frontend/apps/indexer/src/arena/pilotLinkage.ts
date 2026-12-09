import bs58 from 'bs58';
import type { Store } from '../store.js';
import type { PilotBookEvent } from './pilotCapture.js';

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
 * The book's order numbering, folded one event at a time in replay order: the
 * creation checkpoint starts the counter at zero and every successful allocation
 * takes the next ID.
 */
function createOrderLedger() {
  let checkpoints = 0;
  let firstCheckpointSlot: number | null = null;
  let unverified = false;
  let blockTimeMissing = false;
  let counter = 0n;
  const byId = new Map<string, { wallet: string; placement: PilotPlacement | null }>();
  const placements: PilotPlacement[] = [];
  return {
    apply(event: PilotBookEvent) {
      if (event.kind === 'unverified') { unverified = true; return; }
      if (event.kind === 'checkpoint') {
        if (checkpoints++ === 0) firstCheckpointSlot = event.slot;
        counter = 0n; byId.clear(); placements.length = 0;
        return;
      }
      if (checkpoints === 0) return;
      const orderId = (counter++).toString();
      let placement: PilotPlacement | null = null;
      if (event.acceptanceIndex !== null && event.portfolio) {
        if (event.blockTime === null) blockTimeMissing = true;
        placement = {
          market: event.market, book: event.book, portfolio: event.portfolio, wallet: event.wallet!, orderId,
          signature: event.signature, invocationIndex: event.acceptanceIndex, acceptedAt: event.blockTime, slot: event.slot,
        };
        placements.push(placement);
      }
      byId.set(orderId, { wallet: event.wallet!, placement });
    },
    /** Reasons the order-ID mapping itself cannot be trusted. */
    allocationReasons(): LinkageReason[] {
      const reasons: LinkageReason[] = [];
      if (checkpoints === 0) reasons.push('book_checkpoint_missing');
      if (checkpoints > 1) reasons.push('multiple_book_checkpoints');
      if (unverified) reasons.push('allocation_coverage_incomplete');
      return reasons;
    },
    /** The placement a settled fill resolves to, or null when its order ID and participant disagree. */
    resolve(orderId: string, wallet: string): { matched: boolean; placement: PilotPlacement | null } {
      const entry = byId.get(orderId);
      const matched = this.allocationReasons().length === 0 && entry?.wallet === wallet;
      return { matched, placement: matched ? entry!.placement : null };
    },
    get firstCheckpointSlot() { return firstCheckpointSlot; },
    get blockTimeMissing() { return blockTimeMissing; },
    placements,
  };
}

/**
 * Rebuild book order IDs from the retained history. Each settled fill's (order ID,
 * participant) must agree with the mapping, so a missed or reordered allocation
 * surfaces as an unverified fill rather than a silently wrong attribution.
 */
export function buildPilotLinkage(store: Store): PilotLinkage {
  const ledger = createOrderLedger();
  for (const event of store.pilot.events()) ledger.apply(event);
  const allocationReasons = ledger.allocationReasons();
  const reasons = new Set<LinkageReason>(allocationReasons);
  const {capturedFromSlot, gaps} = store.fillHistory.getCoverage();
  if (ledger.firstCheckpointSlot !== null && (capturedFromSlot === null || capturedFromSlot > ledger.firstCheckpointSlot)) {
    reasons.add('settlement_capture_starts_after_checkpoint');
  }
  if (gaps.length) reasons.add('settlement_gaps');
  if (ledger.blockTimeMissing) reasons.add('block_time_unavailable');

  const fills = store.fillHistory.getVerifiedFills(0, Number.MAX_SAFE_INTEGER).map(row => {
    const wallet = bs58.encode(row.taker_pubkey);
    const { matched, placement } = ledger.resolve(row.order_id, wallet);
    // An order the book never allocated (or a different participant) means the
    // reconstructed counter does not match the chain.
    if (!matched && !allocationReasons.length) reasons.add('fill_linkage_unverified');
    return {
      batchId: row.batch_id, fillIndex: row.fill_index, orderId: row.order_id, wallet, blockTime: row.block_time,
      signature: SIG(row.tx_signature), placement,
    };
  });
  return {
    allocationReasons, reasons: [...reasons].sort(), placements: ledger.placements, fills,
    observedThroughTime: store.pilot.observedThroughTime(),
  };
}

/**
 * Per-fill placement lookup for polled routes. The event log is append-only, so each
 * `sync()` folds in only the events recorded since the previous call instead of
 * rescanning the book's history on every request.
 */
export function createPlacementIndex(store: Store) {
  const ledger = createOrderLedger();
  let throughSeq = 0;
  return {
    sync() {
      for (const event of store.pilot.eventsAfter(throughSeq)) { ledger.apply(event); throughSeq = event.seq; }
    },
    placementFor: (orderId: string, wallet: string) => ledger.resolve(orderId, wallet).placement,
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

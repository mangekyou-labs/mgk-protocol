import { state } from '@mgk/sdk';

export const MAX_LIVE_ORDERS = state.MAX_LIVE_RESTING_ORDERS;

export const BOOK_FULL_MESSAGE = 'The order book is full right now. Try again shortly.';

/**
 * Same rule as the matcher's PlaceResting: among the first `resting_count`
 * slots, unfilled quantity and not tombstoned. Later slots are never read on-chain.
 */
export function countLiveOrders(bookData: Uint8Array): number {
  const used = state.decodeRestingCount(bookData);
  let live = 0;
  for (let i = 0; i < used; i++) {
    const { qty, filledQty, orderId } = state.decodeRestingOrder(bookData, i);
    if (qty > filledQty && orderId !== state.TOMBSTONE_ORDER_ID) live++;
  }
  return live;
}

/** The matcher rejects a placement with a generic InvalidAccountData at the cap, so name it from book state. */
export function bookFullMessage(bookData: Uint8Array): string | null {
  return countLiveOrders(bookData) >= MAX_LIVE_ORDERS ? BOOK_FULL_MESSAGE : null;
}

/** Matcher cap on live resting orders (`mgk_common::matcher::MAX_SETTLEMENT_ORDERS`). */
export const MAX_LIVE_ORDERS = 12;

const TOMBSTONE_ORDER_ID = 2n ** 64n - 1n;

export const BOOK_FULL_MESSAGE = 'The order book is full right now. Try again shortly.';

interface BookSlot {
  orderId: bigint;
  qty: bigint;
  filledQty: bigint;
}

/** Same rule as the matcher's PlaceResting: unfilled quantity and not tombstoned. */
export function countLiveOrders(orders: readonly BookSlot[]): number {
  return orders.filter((o) => o.qty > o.filledQty && o.orderId !== TOMBSTONE_ORDER_ID).length;
}

/** The matcher rejects a placement with a generic InvalidAccountData at the cap, so name it from book state. */
export function bookFullMessage(orders: readonly BookSlot[]): string | null {
  return countLiveOrders(orders) >= MAX_LIVE_ORDERS ? BOOK_FULL_MESSAGE : null;
}

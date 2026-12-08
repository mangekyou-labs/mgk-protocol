import { describe, expect, it } from 'vitest';
import { state } from '@mgk/sdk';

import { BOOK_FULL_MESSAGE, MAX_LIVE_ORDERS, bookFullMessage, countLiveOrders } from './bookCapacity';
import { encodeBook, type BookSlotInput } from './testing/encodeBook';

const live = (n: number): BookSlotInput[] => Array.from({ length: n }, () => ({}));
const dead: BookSlotInput[] = [{ filledQty: 5n }, { orderId: state.TOMBSTONE_ORDER_ID }];

describe('countLiveOrders', () => {
  it('counts only unfilled, non-tombstoned orders', () => {
    expect(countLiveOrders(encodeBook([{}, { filledQty: 5n }, { filledQty: 2n }, { orderId: state.TOMBSTONE_ORDER_ID }]))).toBe(2);
  });

  it('ignores a live-looking slot beyond resting_count, as the matcher does', () => {
    expect(countLiveOrders(encodeBook([{}, {}, {}], 2))).toBe(2);
  });
});

describe('bookFullMessage', () => {
  it('uses the matcher cap of 12 live orders', () => {
    expect(MAX_LIVE_ORDERS).toBe(12);
  });

  it('reports a full book at the cap, ignoring filled and tombstoned slots', () => {
    expect(bookFullMessage(encodeBook([...live(12), ...dead]))).toBe(BOOK_FULL_MESSAGE);
    expect(BOOK_FULL_MESSAGE).toMatch(/order book is full.*try again/i);
  });

  it('returns null while a slot is free', () => {
    expect(bookFullMessage(encodeBook([...live(11), { filledQty: 5n }]))).toBeNull();
  });

  it('returns null for a full-looking tail past resting_count', () => {
    expect(bookFullMessage(encodeBook(live(12), 3))).toBeNull();
  });
});

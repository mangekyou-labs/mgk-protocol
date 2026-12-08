import { describe, expect, it } from 'vitest';

import { BOOK_FULL_MESSAGE, MAX_LIVE_ORDERS, bookFullMessage, countLiveOrders } from './bookCapacity';

const TOMBSTONE = 2n ** 64n - 1n;
const order = (over: { orderId?: bigint; qty?: bigint; filledQty?: bigint } = {}) => ({
  orderId: 1n,
  qty: 5n,
  filledQty: 0n,
  ...over,
});

describe('countLiveOrders', () => {
  it('counts only unfilled, non-tombstoned orders', () => {
    expect(
      countLiveOrders([
        order(),
        order({ filledQty: 5n }),
        order({ filledQty: 2n }),
        order({ orderId: TOMBSTONE }),
      ]),
    ).toBe(2);
  });
});

describe('bookFullMessage', () => {
  it('matches the matcher cap of 12 live orders', () => {
    expect(MAX_LIVE_ORDERS).toBe(12);
  });

  it('reports a full book at the cap, ignoring filled and tombstoned slots', () => {
    const live = Array.from({ length: 12 }, () => order());
    const dead = [order({ filledQty: 5n }), order({ orderId: TOMBSTONE })];
    expect(bookFullMessage([...live, ...dead])).toBe(BOOK_FULL_MESSAGE);
    expect(BOOK_FULL_MESSAGE).toMatch(/order book is full.*try again/i);
  });

  it('returns null while a slot is free', () => {
    const almost = Array.from({ length: 11 }, () => order());
    expect(bookFullMessage([...almost, order({ filledQty: 5n })])).toBeNull();
  });
});

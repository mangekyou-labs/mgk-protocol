import {it,expect} from 'vitest';
import {layouts} from '../../../layout/index.js';
import {decodeBookHeader,decodeRestingOrder,decodeRestingCount} from './book.js';
import {BOOK_HEADER_SIZE,MAX_RESTING_ORDERS,RESTING_ORDER_SIZE,MAX_LIVE_RESTING_ORDERS,TOMBSTONE_ORDER_ID} from './types.js';
it('decodes the Rust order book header and bounds resting order slots',()=>{const b=Uint8Array.from(layouts.OrderBook.fixture);expect(decodeBookHeader(b).bids).toHaveLength(64);expect(decodeBookHeader(b).asks).toHaveLength(64);expect(()=>decodeRestingOrder(b,-1)).toThrow();expect(()=>decodeRestingOrder(b,256)).toThrow();expect(()=>decodeRestingOrder(b,0)).toThrow();});

it('exposes the matcher live-order cap and tombstone id', () => {
  expect(MAX_LIVE_RESTING_ORDERS).toBe(12);
  expect(TOMBSTONE_ORDER_ID).toBe(2n ** 64n - 1n);
});

it('reads the high-water resting count that follows the slot array', () => {
  const countOffset = BOOK_HEADER_SIZE + MAX_RESTING_ORDERS * RESTING_ORDER_SIZE;
  const data = new Uint8Array(countOffset + 8);
  data.set(layouts.OrderBook.fixture);
  expect(decodeRestingCount(data)).toBe(0);
  new DataView(data.buffer).setBigUint64(countOffset, 3n, true);
  expect(decodeRestingCount(data)).toBe(3);
  expect(() => decodeRestingCount(data.subarray(0, BOOK_HEADER_SIZE))).toThrow();
});

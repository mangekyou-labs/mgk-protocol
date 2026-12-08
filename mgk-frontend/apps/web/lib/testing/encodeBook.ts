import { layout, state } from '@mgk/sdk';

export interface BookSlotInput {
  orderId?: bigint;
  qty?: bigint;
  filledQty?: bigint;
}

/**
 * A real matcher book account: the header fixture, `slots` written from slot 0,
 * and the high-water `resting_count` after the slot array. `restingCount`
 * defaults to the number of slots written.
 */
export function encodeBook(slots: readonly BookSlotInput[], restingCount = slots.length): Uint8Array {
  const { layouts } = layout;
  const countOffset = state.BOOK_HEADER_SIZE + state.MAX_RESTING_ORDERS * state.RESTING_ORDER_SIZE;
  const data = new Uint8Array(countOffset + 8);
  data.set(layouts.OrderBook.fixture);
  const view = new DataView(data.buffer);
  const field = (name: string) => layouts.RestingOrder.fields[name]![0];
  slots.forEach((slot, i) => {
    const base = state.BOOK_HEADER_SIZE + i * state.RESTING_ORDER_SIZE;
    view.setBigUint64(base + field('orderId'), slot.orderId ?? BigInt(i + 1), true);
    view.setBigUint64(base + field('qty'), slot.qty ?? 5n, true);
    view.setBigUint64(base + field('filledQty'), slot.filledQty ?? 0n, true);
  });
  view.setBigUint64(countOffset, BigInt(restingCount), true);
  return data;
}

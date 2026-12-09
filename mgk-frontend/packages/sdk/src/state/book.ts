import type { RestingOrder } from "./types.js";
import { PublicKey } from "@solana/web3.js";
import { layouts, decodeAccount, decodeStruct } from "../../../layout/index.js";
import { BOOK_HEADER_SIZE, MAX_RESTING_ORDERS, RESTING_ORDER_SIZE } from "./types.js";
export function decodeBookHeader(data: Uint8Array) {
  return decodeAccount("OrderBook", data);
}
export function decodeRestingOrder(
  data: Uint8Array,
  slotIndex: number,
): RestingOrder {
  if (
    !Number.isInteger(slotIndex) ||
    slotIndex < 0 ||
    slotIndex >= MAX_RESTING_ORDERS
  )
    throw new Error("Invalid resting order index");
  decodeBookHeader(data);
  const value = decodeStruct(
    "RestingOrder",
    data,
    layouts.OrderBook.size + slotIndex * layouts.RestingOrder.size,
  );
  return {
    ...value,
    side: value.side as RestingOrder["side"],
    user: new PublicKey(value.user),
    reduceOnly: value.reduceOnly,
  };
}
export function decodeRestingOrders(data: Uint8Array) {
  return Array.from({ length: MAX_RESTING_ORDERS }, (_, i) =>
    decodeRestingOrder(data, i),
  ).filter((v) => v.qty > 0n);
}

/**
 * `BookState.resting_count`, the matcher's high-water mark of used slots: a u64
 * right after the slot array (pinned by a Rust `offset_of!` test). Slots at or
 * beyond it are never read by the program, whatever bytes they hold.
 */
export function decodeRestingCount(data: Uint8Array): number {
  const offset = BOOK_HEADER_SIZE + MAX_RESTING_ORDERS * RESTING_ORDER_SIZE;
  if (data.length < offset + 8) throw new Error("Book account too short for resting count");
  decodeBookHeader(data);
  const count = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
  return Number(count > BigInt(MAX_RESTING_ORDERS) ? MAX_RESTING_ORDERS : count);
}

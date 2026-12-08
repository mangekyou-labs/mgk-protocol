import { beforeEach, describe, expect, it } from 'vitest';
import type { UserFill } from '@/lib/stores/useMyFillsStore';
import { recordSubmittedOrder, resetSubmittedOrders, verifiedLimitFor } from './submittedOrders';

const ids = { market: 'REG', book: 'BOOK', portfolio: 'PORT' };
const order = { signature: 'post1', invocationIndex: 1, ...ids, side: 'buy' as const, limit: 151_000_000 };
const verified = (over: Record<string, unknown> = {}) => ({
  status: 'verified', signature: 'post1', invocation_index: 1, ...ids, order_id: '42', accepted_at: 1, ...over,
}) as UserFill['placement'];
const fill = (placement: UserFill['placement'], over: Partial<UserFill> = {}): UserFill => ({
  slot: 100, batch_id: 7, instrument_id: 0, taker_side: 0, price: 150_000_000, qty: 1_000_000,
  role: 'taker', tx_signature: 'settle', ts_estimate: 0, order_id: '42', placement, ...over,
});

beforeEach(() => resetSubmittedOrders());

describe('verifiedLimitFor', () => {
  it('returns the recorded limit for a verified placement of the exact order', () => {
    recordSubmittedOrder(order);
    expect(verifiedLimitFor(fill(verified()))).toEqual({ limit: 151_000_000 });
  });

  it('resolves each fill to its own order when several limits are recorded', () => {
    recordSubmittedOrder(order);
    recordSubmittedOrder({ ...order, invocationIndex: 2, limit: 160_000_000 });
    recordSubmittedOrder({ ...order, signature: 'post2', limit: 170_000_000 });
    expect(verifiedLimitFor(fill(verified({ invocation_index: 2 })))).toEqual({ limit: 160_000_000 });
    expect(verifiedLimitFor(fill(verified({ signature: 'post2' })))).toEqual({ limit: 170_000_000 });
  });

  it('never lets a single local candidate establish the limit without a verified placement', () => {
    recordSubmittedOrder(order);
    expect(verifiedLimitFor(fill({ status: 'unverified' }))).toBeNull();
    expect(verifiedLimitFor(fill(undefined))).toBeNull();
  });

  it.each([
    ['another market', { market: 'OTHER' }],
    ['another book', { book: 'OTHER' }],
    ['another participant', { portfolio: 'OTHER' }],
    ['another invocation', { invocation_index: 9 }],
    ['an unrecorded signature', { signature: 'unseen' }],
  ])('rejects a placement for %s', (_name, over) => {
    recordSubmittedOrder(order);
    expect(verifiedLimitFor(fill(verified(over)))).toBeNull();
  });

  it('checks the side from the user perspective, flipping it for makers', () => {
    recordSubmittedOrder(order);
    expect(verifiedLimitFor(fill(verified(), { taker_side: 1 }))).toBeNull();
    expect(verifiedLimitFor(fill(verified(), { role: 'maker', taker_side: 1 }))).toEqual({ limit: 151_000_000 });
    expect(verifiedLimitFor(fill(verified(), { role: 'maker', taker_side: 0 }))).toBeNull();
  });

  it('forgets recorded orders on reset', () => {
    recordSubmittedOrder(order);
    resetSubmittedOrders();
    expect(verifiedLimitFor(fill(verified()))).toBeNull();
  });
});

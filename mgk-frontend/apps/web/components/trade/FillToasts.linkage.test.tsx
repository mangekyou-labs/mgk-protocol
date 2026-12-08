import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toast } from 'sonner';

import { TxToaster } from '@/components/common/TxToast';
import { recordSubmittedOrder, resetSubmittedOrders, verifiedLimitFor } from '@/lib/submittedOrders';
import type { UserFill } from '@/lib/stores/useMyFillsStore';

import { FillToasts } from './FillToasts';

const ids = { market: 'REG', book: 'BOOK', portfolio: 'PORT' };

function fill(placement: UserFill['placement'], over: Partial<UserFill> = {}): UserFill {
  return {
    slot: 100, batch_id: 7, instrument_id: 0, taker_side: 0, price: 150_000_000, qty: 1_000_000,
    role: 'taker', tx_signature: 'settle', ts_estimate: 0, order_id: '42', placement, ...over,
  };
}
const verified = (over: Record<string, unknown> = {}): UserFill['placement'] => ({
  status: 'verified', signature: 'post1', invocation_index: 1, ...ids, order_id: '42', accepted_at: 1, ...over,
}) as UserFill['placement'];

function show(f: UserFill) {
  const view = (fills: UserFill[]) => (
    <><TxToaster /><FillToasts fills={fills} ready limitFor={verifiedLimitFor} /></>
  );
  const utils = render(view([]));
  utils.rerender(view([f]));
}

beforeEach(() => {
  resetSubmittedOrders();
  recordSubmittedOrder({ signature: 'post1', invocationIndex: 1, ...ids, side: 'buy', limit: 151_000_000 });
});
afterEach(() => act(() => { toast.dismiss(); }));

describe('FillToasts with recorded placements', () => {
  it('shows improvement for a verified placement matching the recorded signature and invocation', async () => {
    show(fill(verified()));
    expect(await screen.findByText(/Price improvement \$1\.00/)).toBeInTheDocument();
  });

  it.each([
    ['unverified placement', fill({ status: 'unverified' })],
    ['missing placement', fill(undefined)],
    ['different invocation', fill(verified({ invocation_index: 2 }))],
    ['different book', fill(verified({ book: 'OTHER' }))],
    ['different participant', fill(verified({ portfolio: 'OTHER' }))],
    ['order recorded for the other side', fill(verified(), { taker_side: 1 })],
    ['limit never recorded for the signature', fill(verified({ signature: 'unseen' }))],
  ])('omits improvement for %s', async (_name, f) => {
    show(f);
    expect(await screen.findByText(/auction filled/)).toBeInTheDocument();
    expect(screen.queryByText(/improvement/i)).toBeNull();
  });
});

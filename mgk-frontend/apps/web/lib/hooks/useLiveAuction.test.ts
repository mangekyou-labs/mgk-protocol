import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '@mgk/sdk';

import { useLiveAuction } from './useLiveAuction';

const { BatchStatus } = sdk.state;

const wire = (over: Record<string, unknown> = {}) => ({
  batchId: '9', phase: BatchStatus.Cleared, commitDeadlineSlot: '1250', totalCommitments: 4,
  bidClearingPrice: '100250000', matchedBidQty: '5', askClearingPrice: '100500000', matchedAskQty: '4',
  vwap: '100400000', ...over,
});

describe('useLiveAuction', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false })));
  });

  it('carries distinct bid and ask prices from a cleared batch', () => {
    const { result } = renderHook(() => useLiveAuction());
    act(() => result.current.onBatch(wire()));
    expect(result.current.current?.bid).toEqual({ price: 100_250_000n, qty: 5n });
    expect(result.current.current?.ask).toEqual({ price: 100_500_000n, qty: 4n });
  });

  it('leaves an unmatched auction without a price and never uses the composite price', () => {
    const { result } = renderHook(() => useLiveAuction());
    act(() => result.current.onBatch(wire({ askClearingPrice: '0', matchedAskQty: '0' })));
    expect(result.current.current?.bid).not.toBeNull();
    expect(result.current.current?.ask).toBeNull();
  });

  it('omits a price whose quantity field is missing', () => {
    const { result } = renderHook(() => useLiveAuction());
    act(() => result.current.onBatch(wire({ matchedBidQty: undefined })));
    expect(result.current.current?.bid).toBeNull();
    expect(result.current.current?.ask).not.toBeNull();
  });

  it('shows no price before the batch has cleared', () => {
    const { result } = renderHook(() => useLiveAuction());
    act(() => result.current.onBatch(wire({ phase: BatchStatus.Collecting })));
    expect(result.current.current?.bid).toBeNull();
    expect(result.current.current?.ask).toBeNull();
  });

  it('reads the REST snapshot with the same fields', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true, json: () => Promise.resolve({ ...wire(), batchId: undefined, batch_id: 9 }),
    })));
    const { result } = renderHook(() => useLiveAuction());
    await vi.waitFor(() => expect(result.current.current?.ask?.price).toBe(100_500_000n));
  });
});

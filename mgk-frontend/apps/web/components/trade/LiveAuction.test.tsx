import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '@mgk/sdk';

import type { LiveBatch } from '@/lib/hooks/useLiveAuction';
import { LiveAuction } from './LiveAuction';

const { BatchStatus } = sdk.state;
const NOW = 1_700_000_000_000;
const usd = (dollars: number) => BigInt(Math.round(dollars * 1_000_000));
const level = (price: bigint, totalQty: bigint) => ({ price, totalQty, orderCount: 1, firstOrderOffset: 0 });

function batch(over: Partial<LiveBatch> = {}): LiveBatch {
  return {
    id: 7n, phase: BatchStatus.Collecting, slot: 1000, ts: NOW, deadline: 1250,
    windowSlots: 250, posts: 3, bid: null, ask: null, ...over,
  };
}

function renderAuction(props: Partial<Parameters<typeof LiveAuction>[0]> = {}) {
  return render(
    <LiveAuction
      current={batch()} previous={null} compact={false} bookStatus="ok"
      bids={[level(usd(99), 2_000n)]} asks={[level(usd(101), 1_000n)]}
      {...props}
    />,
  );
}

describe('LiveAuction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('counts down the collection window while collecting', () => {
    renderAuction();
    // 250 slots * 0.4s = 100s
    expect(screen.getByRole('timer')).toHaveTextContent('1:40');
  });

  it('says waiting for keeper, not a zero ring, once the deadline passed with posts', () => {
    renderAuction({ current: batch({ slot: 1250 }) });
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.getByText('Waiting for keeper')).toBeInTheDocument();
  });

  it('says waiting for orders when overdue with no posts', () => {
    renderAuction({ current: batch({ slot: 1250, posts: 0 }) });
    expect(screen.getByText('Waiting for orders')).toBeInTheDocument();
  });

  it('flags a stale snapshot instead of counting down', () => {
    renderAuction({ current: batch({ ts: NOW - 80_000 }) });
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.getByText('Batch update delayed')).toBeInTheDocument();
  });

  it.each([
    [BatchStatus.Revealing, 'Closed', 'Waiting for keeper'],
    [BatchStatus.Clearing, 'Clearing', 'Matching orders'],
    [BatchStatus.Cleared, 'Cleared', 'Awaiting settlement'],
    [BatchStatus.Settled, 'Settled', 'Settlement complete'],
  ])('shows the phase %s as %s / %s', (phase, label, detail) => {
    renderAuction({ current: batch({ phase }) });
    expect(screen.getByRole('status')).toHaveTextContent(label);
    expect(screen.getByText(detail)).toBeInTheDocument();
    expect(screen.queryByRole('timer')).toBeNull();
  });

  it('renders different bid and ask clearing prices from the cleared batch', () => {
    renderAuction({
      current: batch({
        phase: BatchStatus.Cleared,
        bid: { price: usd(100.25), qty: 5n }, ask: { price: usd(100.5), qty: 4n },
      }),
    });
    const prices = screen.getByLabelText('Batch auction');
    expect(within(prices).getByText('Bid auction').nextSibling).toHaveTextContent('$100.25');
    expect(within(prices).getByText('Ask auction').nextSibling).toHaveTextContent('$100.50');
  });

  it('omits the price for an unmatched auction', () => {
    renderAuction({
      current: batch({ phase: BatchStatus.Settled, bid: { price: usd(100.25), qty: 5n }, ask: null }),
    });
    expect(screen.getByText('Bid auction').nextSibling).toHaveTextContent('$100.25');
    expect(screen.getByText('Ask auction').nextSibling).toHaveTextContent('—');
  });

  it('keeps the previous batch result visible while the next batch collects', () => {
    renderAuction({
      previous: batch({ id: 6n, phase: BatchStatus.Settled, bid: { price: usd(98), qty: 1n }, ask: { price: usd(99), qty: 1n } }),
    });
    expect(screen.getByText(/clearing prices/)).toHaveTextContent('#6');
    expect(screen.getByText('$98.00')).toBeInTheDocument();
  });

  it('shows no clearing prices before any batch has cleared', () => {
    renderAuction();
    expect(screen.queryByText(/clearing prices/)).toBeNull();
  });

  it('highlights the viewer own orders on the book', () => {
    renderAuction({ ownPrices: { bids: [usd(99)], asks: [] } });
    expect(screen.getByTitle('Includes your order')).toBeInTheDocument();
  });

  it('says so when the book is unavailable', () => {
    renderAuction({ bookStatus: 'error' as never });
    expect(screen.getAllByText('Book unavailable')).toHaveLength(2);
  });

  it('uses a compact layout on phones that keeps countdown and clearing prices', () => {
    renderAuction({
      compact: true,
      bids: [level(usd(99), 1n), level(usd(98), 1n)],
      asks: [level(usd(101), 1n), level(usd(102), 1n)],
      previous: batch({ id: 6n, phase: BatchStatus.Settled, bid: { price: usd(98), qty: 1n }, ask: { price: usd(99), qty: 1n } }),
    });
    expect(screen.getByLabelText('Batch auction')).toHaveAttribute('data-layout', 'compact');
    expect(screen.getByRole('timer')).toBeInTheDocument();
    expect(screen.getByText('Bid auction')).toBeInTheDocument();
    expect(within(screen.getByLabelText('Bids on the order book')).getAllByRole('listitem')).toHaveLength(1);
  });

  it('shows the full stack on larger screens', () => {
    renderAuction({ bids: [1, 2, 3, 4].map((n) => level(usd(100 - n), 1n)) });
    expect(screen.getByLabelText('Batch auction')).toHaveAttribute('data-layout', 'expanded');
    expect(within(screen.getByLabelText('Bids on the order book')).getAllByRole('listitem')).toHaveLength(3);
  });

  it('makes no front-running or MEV claims', () => {
    const { container } = renderAuction({ current: batch({ phase: BatchStatus.Cleared }) });
    expect(container.textContent).not.toMatch(/front[- ]?run|mev|sandwich|protect/i);
  });

  it('confines every animation to the no-preference reduced-motion query', () => {
    const css = readFileSync(join(__dirname, 'LiveAuction.module.css'), 'utf8');
    const outside = css.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}\n/, '');
    expect(css).toMatch(/prefers-reduced-motion: no-preference/);
    expect(outside).not.toMatch(/animation\s*:|transition\s*:/);
  });
});

import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '@mgk/sdk';

import type { LiveBatch } from '@/lib/hooks/useLiveAuction';
import { AuctionStrip } from './AuctionStrip';

const { BatchStatus } = sdk.state;
const NOW = 1_700_000_000_000;
const usd = (dollars: number) => BigInt(Math.round(dollars * 1_000_000));

function batch(over: Partial<LiveBatch> = {}): LiveBatch {
  return {
    id: 7n, phase: BatchStatus.Collecting, slot: 1000, ts: NOW, deadline: 1250,
    windowSlots: 250, posts: 3, bid: null, ask: null, ...over,
  };
}

const settled = batch({
  id: 6n, phase: BatchStatus.Settled,
  bid: { price: usd(98), qty: 1n }, ask: { price: usd(99), qty: 1n },
});

describe('AuctionStrip', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('shows the batch number, a countdown ring and the last clearing prices on one line', () => {
    render(<AuctionStrip current={batch()} previous={settled} />);
    const strip = screen.getByTestId('auction-strip');
    expect(strip).toHaveTextContent('#7');
    expect(screen.getByRole('timer')).toHaveTextContent('1:40');
    expect(strip).toHaveTextContent('Bid $98.00');
    expect(strip).toHaveTextContent('Ask $99.00');
  });

  it('uses the current batch prices once it has cleared', () => {
    render(
      <AuctionStrip
        current={batch({ phase: BatchStatus.Cleared, bid: { price: usd(100.25), qty: 5n }, ask: null })}
        previous={settled}
      />,
    );
    const strip = screen.getByTestId('auction-strip');
    expect(strip).toHaveTextContent('Bid $100.25');
    expect(strip).toHaveTextContent('Ask —');
  });

  it('says waiting for keeper, with no ring, when the batch is overdue', () => {
    render(<AuctionStrip current={batch({ slot: 1250 })} previous={null} />);
    expect(screen.queryByRole('timer')).toBeNull();
    expect(screen.getByTestId('auction-strip')).toHaveTextContent('Waiting for keeper');
  });

  it('shows a placeholder before any batch is known', () => {
    render(<AuctionStrip current={null} previous={null} />);
    expect(screen.getByTestId('auction-strip')).toHaveTextContent('Awaiting batch state');
  });

  it('shrinks on narrow headers: single line, clearing prices hidden below lg, batch and ring kept', () => {
    render(<AuctionStrip current={batch()} previous={settled} />);
    const strip = screen.getByTestId('auction-strip');
    const classes = strip.className.split(/\s+/);
    expect(classes).toContain('min-w-0');
    expect(classes).toContain('whitespace-nowrap');
    expect(classes).not.toContain('flex-wrap');
    const prices = screen.getByText(/Bid/).closest('span') as HTMLElement;
    expect(prices.className.split(/\s+/)).toEqual(expect.arrayContaining(['hidden', 'lg:inline']));
    expect(screen.getByRole('timer').className).toContain('shrink-0');
  });
});

'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import { state } from '@mgk/sdk';

import { NumberDisplay } from '@/components/common/NumberDisplay';
import { hasAuctionResults, type AuctionResult, type LiveBatch } from '@/lib/hooks/useLiveAuction';
import type { OrderBookStatus } from '@/lib/marketBar';
import { formatAuctionPrice } from '@/lib/trade/auctionPrice';
import { PHASE_LABEL, SLOT_MS } from '@/lib/trade/batchDisplay';
import styles from './LiveAuction.module.css';

interface AuctionProps {
  current: LiveBatch | null;
  previous: LiveBatch | null;
  compact: boolean;
  bookStatus: OrderBookStatus;
  bids: state.BookLevel[];
  asks: state.BookLevel[];
  ownPrices?: { bids: bigint[]; asks: bigint[] };
}

const { BatchStatus } = state;

export function LiveAuction({
  current, previous, compact, bookStatus, bids, asks, ownPrices,
}: AuctionProps) {
  const results = current && hasAuctionResults(current.phase) ? current : previous;
  const levels = compact ? 1 : 3;
  const canShowBook = bookStatus === 'ok' || bookStatus === 'delayed';
  const largest = [...bids.slice(0, levels), ...asks.slice(0, levels)].reduce(
    (max, level) => level.totalQty > max ? level.totalQty : max, 1n,
  );

  return (
    <section
      aria-label="Batch auction"
      data-layout={compact ? 'compact' : 'expanded'}
      className={`shrink-0 border-b border-border bg-surface-1 ${compact ? 'px-3 py-2' : 'px-4 py-3'}`}
    >
      <header className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h2 className="text-sm font-semibold text-text">Batch auction</h2>
        <p role="status" className="text-xs text-text-muted">
          {current ? (
            <>
              <span className="font-mono tabular-nums">#{current.id.toString()}</span>
              {' · '}{PHASE_LABEL[current.phase]}
            </>
          ) : 'Awaiting batch state'}
        </p>
      </header>

      <div className={`grid items-center ${compact ? 'grid-cols-[1fr_auto_1fr] gap-2' : 'grid-cols-[1fr_minmax(7rem,auto)_1fr] gap-4'}`}>
        <BookStack
          side="Bids" levels={canShowBook ? bids.slice(0, levels) : null}
          largest={largest} ownPrices={ownPrices?.bids}
        />
        <AuctionClock batch={current} compact={compact} />
        <BookStack
          side="Asks" levels={canShowBook ? asks.slice(0, levels) : null}
          largest={largest} ownPrices={ownPrices?.asks}
        />
      </div>
      {bookStatus === 'delayed' && <p className="mt-1 text-center text-xs text-warn">Book delayed</p>}

      {results && (
        <div className="mt-2 border-t border-border pt-2">
          <p className="mb-1 text-xs text-text-muted">
            Batch <span className="font-mono tabular-nums">#{results.id.toString()}</span> clearing prices
          </p>
          <dl key={results.id.toString()} className={`grid grid-cols-2 gap-2 ${styles.results}`}>
            <ClearingPrice name="Bid auction" result={results.bid} />
            <ClearingPrice name="Ask auction" result={results.ask} />
          </dl>
        </div>
      )}
    </section>
  );
}

function AuctionClock({ batch, compact }: { batch: LiveBatch | null; compact: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  const collecting = batch?.phase === BatchStatus.Collecting;
  useEffect(() => {
    if (!collecting) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [collecting]);

  let detail = 'Batch status unavailable';
  let remaining: number | null = null;
  if (batch && collecting) {
    const { deadline, slot, ts, posts } = batch;
    detail = 'Collection time unavailable';
    if (deadline != null && slot != null && ts != null) {
      const age = Math.max(0, now - ts);
      const seconds = Math.ceil(((deadline - slot) * SLOT_MS - age) / 1000);
      if (age > 75_000) detail = 'Batch update delayed';
      else if (seconds <= 0) detail = posts === 0 ? 'Waiting for orders' : 'Waiting for keeper';
      else remaining = seconds;
    }
  } else if (batch) {
    switch (batch.phase) {
      case BatchStatus.Clearing: detail = 'Matching orders'; break;
      case BatchStatus.Cleared: detail = 'Awaiting settlement'; break;
      case BatchStatus.Settled: detail = 'Settlement complete'; break;
      case BatchStatus.Revealing: detail = 'Waiting for keeper'; break;
    }
  }

  if (remaining == null) {
    return <p className="max-w-28 text-center text-xs text-text-muted">{detail}</p>;
  }
  const windowSeconds = (batch?.windowSlots ?? 0) * SLOT_MS / 1000;
  const progress = windowSeconds > 0 ? Math.min(1, remaining / windowSeconds) : 0;
  const minutes = Math.floor(remaining / 60);
  const seconds = String(remaining % 60).padStart(2, '0');
  return (
    <div className="grid justify-items-center gap-1">
      <div
        role="timer"
        aria-label={`${remaining} seconds until the collection deadline (estimated)`}
        style={{ '--auction-progress': `${progress}turn` } as CSSProperties}
        className={`${styles.ring} grid place-items-center rounded-full p-1 ${compact ? 'size-14' : 'size-20'}`}
      >
        <span className={`grid size-full place-items-center rounded-full bg-surface-1 font-mono tabular-nums text-text ${compact ? 'text-xs' : 'text-base'}`}>
          {minutes}:{seconds}
        </span>
      </div>
      <span className="text-center text-[11px] text-text-muted">Collection ends</span>
    </div>
  );
}

function BookStack({ side, levels, largest, ownPrices }: {
  side: 'Bids' | 'Asks';
  levels: state.BookLevel[] | null;
  largest: bigint;
  ownPrices?: bigint[];
}) {
  const own = new Set(ownPrices);
  const yourOtherOrders = levels && ownPrices?.some((price) => !levels.some((level) => level.price === price));
  const color = side === 'Bids' ? 'bg-bull/20' : 'bg-bear/20';

  return (
    <div className="min-w-0">
      <h3 className="mb-1 text-xs font-medium text-text-muted">{side}</h3>
      {levels == null ? (
        <p className="text-xs text-text-faint">Book unavailable</p>
      ) : levels.length === 0 ? (
        <p className="text-xs text-text-faint">No {side.toLowerCase()}</p>
      ) : (
        <ol aria-label={`${side} on the order book`} className="space-y-0.5">
          {levels.map((level) => (
            <li key={level.price.toString()} className="relative flex min-h-5 flex-wrap items-center justify-between gap-x-1 overflow-hidden rounded-sm bg-surface-2 px-1.5 text-xs">
              <span
                aria-hidden="true"
                className={`${styles.depth} absolute inset-0 origin-left ${color}`}
                style={{ transform: `scaleX(${Number(level.totalQty * 1000n / largest) / 1000})` }}
              />
              <span className="relative">
                <NumberDisplay value={level.price} kind="scaled-usd" />
              </span>
              <span className="relative">
                {own.has(level.price) && <span title="Includes your order" className="mr-1 font-semibold text-accent">You</span>}
                <NumberDisplay value={level.totalQty} kind="lots" />
                <span className="sr-only"> SOL</span>
              </span>
            </li>
          ))}
        </ol>
      )}
      {yourOtherOrders && <p className="mt-0.5 text-[11px] font-medium text-accent">Your orders also on book</p>}
    </div>
  );
}

function ClearingPrice({ name, result }: { name: string; result: AuctionResult | null }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 rounded-sm bg-surface-2 px-2 py-1">
      <dt className="text-xs text-text-muted">{name}</dt>
      <dd className="font-mono text-sm tabular-nums text-text">
        {result ? formatAuctionPrice(result.price) : <span className="text-text-faint">—</span>}
      </dd>
    </div>
  );
}

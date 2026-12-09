'use client';

import type { CSSProperties } from 'react';

import { useAuctionClock } from '@/lib/hooks/useAuctionClock';
import { hasAuctionResults, type AuctionResult, type LiveBatch } from '@/lib/hooks/useLiveAuction';
import { formatAuctionPrice } from '@/lib/trade/auctionPrice';
import styles from './LiveAuction.module.css';

export interface AuctionStripProps {
  current: LiveBatch | null;
  previous: LiveBatch | null;
}

/** One-line auction status for the market header: batch, countdown ring, last clearing prices. */
export function AuctionStrip({ current, previous }: AuctionStripProps) {
  const { detail, remaining, progress } = useAuctionClock(current);
  const results = current && hasAuctionResults(current.phase) ? current : previous;

  return (
    <div
      data-testid="auction-strip"
      className="flex items-center gap-2 whitespace-nowrap text-xs text-text-muted"
    >
      {current ? (
        <>
          <span className="font-mono tabular-nums text-text">#{current.id.toString()}</span>
          {remaining != null ? (
            <span
              role="timer"
              aria-label={`${remaining} seconds until the collection deadline (estimated)`}
              style={{ '--auction-progress': `${progress}turn` } as CSSProperties}
              className={`${styles.ring} grid size-6 shrink-0 place-items-center rounded-full p-[2px]`}
            >
              <span className="grid size-full place-items-center rounded-full bg-surface-1 font-mono text-[9px] tabular-nums text-text">
                {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')}
              </span>
            </span>
          ) : (
            <span role="status">{detail}</span>
          )}
        </>
      ) : (
        <span role="status">Awaiting batch state</span>
      )}
      {results && (
        <span className="font-mono tabular-nums">
          Bid <Price result={results.bid} /> · Ask <Price result={results.ask} />
        </span>
      )}
    </div>
  );
}

function Price({ result }: { result: AuctionResult | null }) {
  return <span className="text-text">{result ? formatAuctionPrice(result.price) : '—'}</span>;
}

'use client';

/**
 * Market bar for the single SOL-USD perp. Presentational: the trade page
 * owns the data hooks and passes resolved values in. Every value can be
 * unknown; unknown renders as "--" or "unavailable", never as 0.
 */

import type { LiveBatch } from '@/lib/hooks/useLiveAuction';
import type { ClearPrice, OracleReading } from '@/lib/marketBar';
import { AuctionStrip } from './AuctionStrip';

export interface MarketHeaderProps {
  oracle: OracleReading;
  /** Mark from the most recent cleared batch. null = no valid mark known. */
  mark: ClearPrice | null;
  /** Batch currently collecting orders. null = unknown. */
  collectingBatchId: bigint | null;
  /** Live auction state for the compact strip. Omit to hide it (phone shows the full panel). */
  auction?: { current: LiveBatch | null; previous: LiveBatch | null };
}

/** Fixed width, tabular digits, no animation: the header must not shift as batch ids roll over. */
const BATCH_ID_CLASS = 'inline-block min-w-[7ch] tabular-nums';

export function MarketHeader({ oracle, mark, collectingBatchId, auction }: MarketHeaderProps) {
  return (
    <div
      data-testid="market-header"
      className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-border bg-surface-1 px-4 py-1 md:gap-x-5"
    >
      <span
        data-testid="market-selector"
        className="whitespace-nowrap text-xs font-medium uppercase tracking-wider text-text"
      >
        SOL-USD Perp
      </span>

      <span className="hidden h-5 w-px bg-border sm:block" aria-hidden="true" />

      <Stat testId="stat-oracle" label="Oracle · risk">
        {oracle.state === 'unavailable' ? (
          <span className="text-bear">unavailable</span>
        ) : oracle.state === 'stale' ? (
          <span className="text-warn">
            ${formatUsd(oracle.price)} · stale {oracle.ageSeconds}s
          </span>
        ) : (
          <>
            ${formatUsd(oracle.price)}{' '}
            <span className="text-text-faint">{oracle.ageSeconds}s</span>
          </>
        )}
      </Stat>

      <Stat testId="stat-mark" label="Mark · PnL">
        {mark ? (
          <>
            ${formatUsd(mark.price)}{' '}
            <span className="text-text-faint">batch <span className={BATCH_ID_CLASS}>{mark.batchId.toString()}</span></span>
          </>
        ) : (
          <span className="text-text-faint">--</span>
        )}
      </Stat>

      <Stat testId="stat-collecting" label="Collecting">
        {collectingBatchId != null ? (
          <>batch <span data-testid="collecting-batch-id" className={BATCH_ID_CLASS}>{collectingBatchId.toString()}</span></>
        ) : (
          // Same width as "batch NNNNNNN" so the stats to the right hold still between batches.
          <span className="inline-block min-w-[13ch] text-text-faint">--</span>
        )}
      </Stat>

      <Stat testId="stat-funding" label="Funding">
        <span className="text-text-muted">off</span>
      </Stat>

      {auction && (
        <>
          <span className="hidden h-5 w-px bg-border sm:block" aria-hidden="true" />
          <AuctionStrip current={auction.current} previous={auction.previous} />
        </>
      )}
    </div>
  );
}

function Stat({
  testId,
  label,
  children,
}: {
  testId: string;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col whitespace-nowrap leading-tight" data-testid={testId}>
      <span className="text-[10px] uppercase tracking-wider text-text-faint">{label}</span>
      <span className="font-mono text-xs tabular-nums text-text">{children}</span>
    </div>
  );
}

function formatUsd(micro: bigint): string {
  return (Number(micro) / 1_000_000).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

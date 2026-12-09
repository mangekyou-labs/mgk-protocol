'use client';

import { useEffect, useState } from 'react';
import { state } from '@mgk/sdk';

import { SLOT_MS } from '@/lib/trade/batchDisplay';
import type { LiveBatch } from './useLiveAuction';

const { BatchStatus } = state;

export interface AuctionClock {
  /** Status text shown instead of the ring when there is no countdown. */
  detail: string;
  /** Seconds to the collection deadline, or null when there is no countdown. */
  remaining: number | null;
  /** Share of the collection window left, 0..1. */
  progress: number;
}

/** Seconds as m:ss, e.g. 100 -> "1:40". */
export function formatCountdown(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Estimated countdown to the collection deadline, shared by the auction panel and header strip. */
export function useAuctionClock(batch: LiveBatch | null): AuctionClock {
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

  const windowSeconds = (batch?.windowSlots ?? 0) * SLOT_MS / 1000;
  const progress = remaining != null && windowSeconds > 0 ? Math.min(1, remaining / windowSeconds) : 0;
  return { detail, remaining, progress };
}

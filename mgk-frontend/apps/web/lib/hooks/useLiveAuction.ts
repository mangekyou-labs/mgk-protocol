'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { state } from '@mgk/sdk';

import { config } from '@/lib/config';

const { BatchStatus } = state;
const PHASE_ORDER: readonly number[] = [
  BatchStatus.Collecting, BatchStatus.Revealing, BatchStatus.Clearing,
  BatchStatus.Cleared, BatchStatus.Settled,
];

export interface AuctionResult {
  price: bigint;
  qty: bigint;
}

export interface LiveBatch {
  id: bigint;
  phase: number;
  slot: number | null;
  ts: number | null;
  deadline: number | null;
  windowSlots: number | null;
  posts: number | null;
  bid: AuctionResult | null;
  ask: AuctionResult | null;
}

export function hasAuctionResults(phase: number) {
  return phase === BatchStatus.Cleared || phase === BatchStatus.Settled;
}

function integer(value: unknown) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function wireBigInt(value: unknown) {
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? BigInt(value) : null;
}

function result(priceField: unknown, qtyField: unknown): AuctionResult | null {
  const price = wireBigInt(priceField);
  const qty = wireBigInt(qtyField);
  return price != null && price > 0n && qty != null && qty > 0n ? { price, qty } : null;
}

function parseBatch(payload: unknown): LiveBatch | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as Record<string, unknown>;
  const phase = integer(data.phase);
  const numericId = integer(data.batch_id);
  const id = wireBigInt(data.batchId) ?? (numericId == null ? null : BigInt(numericId));
  if (id == null || phase == null || !PHASE_ORDER.includes(phase)) return null;
  const verifiedPhase = hasAuctionResults(phase);

  return {
    id,
    phase,
    slot: integer(data.slot),
    ts: integer(data.ts),
    deadline: integer(data.commitDeadlineSlot),
    windowSlots: integer(data.collectionWindowSlots),
    posts: integer(data.totalCommitments),
    bid: verifiedPhase ? result(data.bidClearingPrice, data.matchedBidQty) : null,
    ask: verifiedPhase ? result(data.askClearingPrice, data.matchedAskQty) : null,
  };
}

interface AuctionState {
  current: LiveBatch | null;
  previous: LiveBatch | null;
}

export function useLiveAuction() {
  const [auction, setAuction] = useState<AuctionState>({ current: null, previous: null });
  const pending = useRef<AbortController | null>(null);

  const onBatch = useCallback((payload: unknown) => {
    const next = parseBatch(payload);
    if (!next) return;
    setAuction((prior) => {
      const { current, previous } = prior;
      if (current && next.id < current.id) {
        return hasAuctionResults(next.phase) && next.id + 1n === current.id
          && (previous?.id !== next.id || !isOlderThan(next, previous))
          ? { current, previous: next } : prior;
      }
      if (current?.id === next.id && isOlderThan(next, current)) return prior;
      return {
        current: next,
        previous: current && current.id !== next.id && hasAuctionResults(current.phase)
          ? current : previous,
      };
    });
  }, []);

  const refresh = useCallback(() => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    void fetch(`${config.indexerUrl}/api/batch/current`, { signal: request.signal })
      .then((response) => response.ok ? response.json() : null)
      .then((data: unknown) => {
        if (!request.signal.aborted) onBatch(data);
      })
      .catch(() => {
        // The existing socket can recover the next live snapshot.
      });
  }, [onBatch]);

  useEffect(() => {
    refresh();
    return () => pending.current?.abort();
  }, [refresh]);

  return { ...auction, onBatch, refresh };
}

function isOlderThan(next: LiveBatch, current: LiveBatch): boolean {
  return PHASE_ORDER.indexOf(next.phase) < PHASE_ORDER.indexOf(current.phase)
    || (next.phase === current.phase && current.slot != null && next.slot == null)
    || (next.slot != null && current.slot != null && next.slot < current.slot)
    || (next.slot === current.slot && next.ts != null && current.ts != null && next.ts < current.ts);
}

'use client';

import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import type { MyFillsData, UserFill } from '@/lib/stores/useMyFillsStore';
import { formatAuctionPrice } from '@/lib/trade/auctionPrice';

function identity(fill: UserFill) {
  // Older indexers omit the index. Their identical fills can share a notice.
  const entry = fill.fill_index ?? [fill.taker_side, fill.role, fill.price, fill.qty].join(':');
  return `${fill.batch_id}:${fill.slot}:${fill.tx_signature}:${entry}`;
}

export function useAuctionFillToasts(wallet: string | null, data: MyFillsData) {
  const seen = useRef<{ wallet: string; fills: Set<string> } | null>(null);
  const { fills, lastFetchedAt, error } = data;

  useEffect(() => {
    if (seen.current?.wallet !== wallet) seen.current = null;
    if (!wallet || lastFetchedAt == null || error) return;
    const previous = seen.current;
    seen.current = { wallet, fills: new Set(fills.map(identity)) };
    // The first response establishes history for this wallet.
    if (!previous) return;

    for (const fill of fills) {
      if (previous.fills.has(identity(fill))) continue;
      if (!Number.isSafeInteger(fill.batch_id) || fill.batch_id < 0
        || !Number.isSafeInteger(fill.price) || fill.price <= 0 || !(fill.qty > 0)
        || (fill.taker_side !== 0 && fill.taker_side !== 1)) continue;

      // The indexer's taker side is decoded from the result's auction byte,
      // including on maker rows. The fill already carries that auction's price.
      const auction = fill.taker_side === 1 ? 'Bid auction' : 'Ask auction';
      toast.success(`Fill settled · Batch #${fill.batch_id}`, {
        id: `${wallet}:${identity(fill)}`,
        description: `${auction} · ${formatAuctionPrice(BigInt(fill.price))}`,
      });
    }
  }, [wallet, fills, lastFetchedAt, error]);
}

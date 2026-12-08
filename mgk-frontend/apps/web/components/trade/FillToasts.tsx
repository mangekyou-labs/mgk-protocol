'use client';

import { useEffect, useRef } from 'react';
import { toast } from 'sonner';

import type { UserFill } from '@/lib/stores/useMyFillsStore';

/** An original limit proven to belong to exactly the filled order (scaled 1e6 USD). */
export interface VerifiedLimit {
  limit: number;
}

interface Props {
  /** The user's indexed fills, already polled by the trade page; no new fetching here. */
  fills: UserFill[];
  /** True once the first fills response has arrived; that response is history, not news. */
  ready: boolean;
  /**
   * Seam for verified placement linkage (ticket #115). Return the limit only
   * when the placement is bound to this fill's market, book, participant and
   * order ID. Unset or null means the limit is unknown and improvement is omitted.
   */
  limitFor?: (fill: UserFill) => VerifiedLimit | null;
}

const usd = (scaled: number) => `$${(scaled / 1_000_000).toFixed(2)}`;
const fillKey = (f: UserFill) =>
  `${f.tx_signature}:${f.slot}:${f.batch_id}:${f.role}:${f.taker_side}:${f.price}:${f.qty}`;

/** 0 = buy side (bid auction), 1 = sell side (ask auction), from the user's point of view. */
const userSide = (f: UserFill) => (f.role === 'maker' ? 1 - f.taker_side : f.taker_side);

/**
 * Raises a toast when a new fill of the user's own appears. One toast per
 * auction (bid or ask) per batch, priced at that auction's own fill price.
 */
export function FillToasts({ fills, ready, limitFor }: Props) {
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!ready) return;
    if (seen.current === null) {
      seen.current = new Set(fills.map(fillKey));
      return;
    }
    const known = seen.current;
    const fresh = fills.filter((f) => !known.has(fillKey(f)));
    if (fresh.length === 0) return;
    fresh.forEach((f) => known.add(fillKey(f)));

    const groups = new Map<string, UserFill[]>();
    for (const f of fresh) {
      const k = `${f.batch_id}:${userSide(f)}`;
      groups.set(k, [...(groups.get(k) ?? []), f]);
    }
    for (const [k, group] of groups) {
      const first = group[0];
      const side = userSide(first);
      // Wallet, side and batch cannot identify one order, so improvement needs
      // a single fill in the group plus a verified original limit.
      const verified = group.length === 1 && limitFor ? limitFor(first) : null;
      const improvement =
        verified === null
          ? null
          : side === 0
            ? verified.limit - first.price
            : first.price - verified.limit;
      toast.success(`${side === 0 ? 'Bid' : 'Ask'} auction filled · Batch ${first.batch_id}`, {
        id: `fill-${k}-${fillKey(first)}`,
        testId: 'fill-toast',
        duration: 8_000,
        description: (
          <span>
            Clearing price {usd(first.price)}
            {improvement !== null && ` · Price improvement ${usd(improvement)}`}
          </span>
        ),
      });
    }
  }, [fills, ready, limitFor]);

  return null;
}

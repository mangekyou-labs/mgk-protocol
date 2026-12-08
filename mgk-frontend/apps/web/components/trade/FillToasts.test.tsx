import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { toast } from 'sonner';

import { TxToaster } from '@/components/common/TxToast';
import type { UserFill } from '@/lib/stores/useMyFillsStore';

import { FillToasts, type VerifiedLimit } from './FillToasts';

afterEach(() => act(() => { toast.dismiss(); }));

function fill(over: Partial<UserFill> = {}): UserFill {
  return {
    slot: 100,
    batch_id: 7,
    instrument_id: 0,
    taker_side: 0,
    price: 150_000_000,
    qty: 1_000_000,
    role: 'taker',
    tx_signature: 'sigA',
    ts_estimate: 0,
    ...over,
  };
}

function setup(limitFor?: (f: UserFill) => VerifiedLimit | null) {
  const view = (fills: UserFill[], ready = true) => (
    <>
      <TxToaster />
      <FillToasts fills={fills} ready={ready} limitFor={limitFor} />
    </>
  );
  const utils = render(view([]));
  return { show: (fills: UserFill[]) => utils.rerender(view(fills)), utils };
}

describe('FillToasts', () => {
  it('names the bid auction, batch and clearing price for a new buy fill, without improvement', async () => {
    const { show } = setup();
    show([fill()]);
    expect(await screen.findByText('Bid auction filled · Batch 7')).toBeInTheDocument();
    expect(screen.getByText(/Clearing price \$150\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/improvement/i)).toBeNull();
  });

  it('uses the ask auction for a sell fill and for a maker whose counterparty bought', async () => {
    const { show } = setup();
    show([fill({ taker_side: 1 }), fill({ batch_id: 8, taker_side: 0, role: 'maker', tx_signature: 'sigB' })]);
    expect(await screen.findByText('Ask auction filled · Batch 7')).toBeInTheDocument();
    expect(screen.getByText('Ask auction filled · Batch 8')).toBeInTheDocument();
  });

  it('shows each auction own clearing price when bid and ask fill in one batch', async () => {
    const { show } = setup();
    show([
      fill({ price: 150_000_000, tx_signature: 'b' }),
      fill({ price: 149_500_000, taker_side: 1, tx_signature: 'a' }),
    ]);
    expect(await screen.findByText(/Clearing price \$150\.00/)).toBeInTheDocument();
    expect(screen.getByText(/Clearing price \$149\.50/)).toBeInTheDocument();
  });

  it('does not toast history already present at first load', async () => {
    render(
      <>
        <TxToaster />
        <FillToasts fills={[fill()]} ready={true} />
      </>,
    );
    // first ready render seeds the baseline
    expect(screen.queryByText(/auction filled/)).toBeNull();
  });

  it('shows buy improvement as limit minus fill price when the limit is verified', async () => {
    const { show } = setup(() => ({ limit: 151_000_000 }));
    show([fill()]);
    expect(await screen.findByText(/Price improvement \$1\.00/)).toBeInTheDocument();
  });

  it('shows sell improvement as fill price minus limit', async () => {
    const { show } = setup(() => ({ limit: 149_000_000 }));
    show([fill({ taker_side: 1 })]);
    expect(await screen.findByText(/Price improvement \$1\.00/)).toBeInTheDocument();
  });

  it('omits improvement when the limit is unknown', async () => {
    const { show } = setup(() => null);
    show([fill()]);
    expect(await screen.findByText('Bid auction filled · Batch 7')).toBeInTheDocument();
    expect(screen.queryByText(/improvement/i)).toBeNull();
  });

  it('omits improvement when several same-side fills share the batch, even with a limit', async () => {
    const { show } = setup(() => ({ limit: 151_000_000 }));
    show([fill({ tx_signature: 'a' }), fill({ tx_signature: 'b', qty: 2_000_000 })]);
    expect(await screen.findByText('Bid auction filled · Batch 7')).toBeInTheDocument();
    expect(screen.queryByText(/improvement/i)).toBeNull();
  });

  it('makes no front-running or MEV claims', async () => {
    const { show } = setup();
    show([fill()]);
    await screen.findByText('Bid auction filled · Batch 7');
    expect(document.body.textContent).not.toMatch(/front-?run|MEV/i);
  });
});

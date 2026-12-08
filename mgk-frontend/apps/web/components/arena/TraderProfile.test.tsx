import { render, screen, waitFor, within } from '@testing-library/react';
import { PublicKey } from '@solana/web3.js';
import { afterEach, expect, it, vi } from 'vitest';

import { TraderProfile } from './TraderProfile';

const mocks = vi.hoisted(() => ({ publicKey: null as PublicKey | null }));
vi.mock('@solana/wallet-adapter-react', () => ({ useWallet: () => ({ publicKey: mocks.publicKey }) }));

const wallet = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const start = Date.parse('2026-12-07T00:00:00Z') / 1000;
const zero = { taker: 0, maker: 0, streakBonus: 0, refereeBonus: 0, referralShare: 0 };
const profile = (extra = {}) => ({
  wallet: wallet(2), portfolio: wallet(3), disqualified: false,
  season: { status: 'ranked', reason: null, rank: 4 },
  referral: { count: 0, points: 0, referees: [], referredBy: null },
  streak: 3, streakMultiplier: 1.2,
  breakdown: { ...zero, taker: 600, streakBonus: 60 }, points: 660,
  weeks: [
    { week: 1, points: 200, rank: 9, notional: 5000, breakdown: { ...zero, taker: 190, streakBonus: 10 } },
    { week: 2, points: 460, rank: 2, notional: 8000, breakdown: { ...zero, taker: 410, streakBonus: 50 } },
  ],
  fills: [
    { orderId: '412', batchId: '77', week: 2, role: 'taker', price: 101.5, qty: 2, notional: 203, blockTime: start + 3600, signature: 'sigA' },
  ],
  freshness: { status: 'fresh' },
  ...extra,
});

function serve(body: unknown) {
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => body }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
afterEach(() => {
  vi.unstubAllGlobals();
  mocks.publicKey = null;
});

it('shows a disconnected visitor the breakdown without a maker line, streak, weekly history and fills with order ids', async () => {
  const fetcher = serve(profile());
  render(<TraderProfile wallet={wallet(2)} />);
  const breakdown = await screen.findByRole('region', { name: 'Points breakdown' });
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining(`/api/arena/traders/${wallet(2)}`), expect.anything());
  expect(within(breakdown).getByText('Taker base')).toBeInTheDocument();
  expect(within(breakdown).getByText('Streak bonus')).toBeInTheDocument();
  expect(within(breakdown).queryByText('Maker base')).toBeNull();
  expect(within(breakdown).queryByText('Referee bonus')).toBeNull();
  expect(within(breakdown).getByText('660.0')).toBeInTheDocument();
  expect(screen.getByText('3d')).toBeInTheDocument();
  expect(screen.getByText('1.2×')).toBeInTheDocument();
  expect(screen.getByText('#4')).toBeInTheDocument();
  const history = screen.getByRole('region', { name: 'Weekly history' });
  expect(within(history).getAllByRole('row')).toHaveLength(1 + 2);
  const fills = screen.getByRole('region', { name: 'Recent fills' });
  expect(within(fills).getByText('412')).toBeInTheDocument();
  expect(within(fills).getByText('77')).toBeInTheDocument();
  expect(screen.queryByText('Your profile')).toBeNull();
});

it('shows the maker, referee and referral lines when they are non-zero', async () => {
  serve(profile({ breakdown: { taker: 500, maker: 90, streakBonus: 60, refereeBonus: 20, referralShare: 5 }, points: 675 }));
  render(<TraderProfile wallet={wallet(2)} />);
  const breakdown = await screen.findByRole('region', { name: 'Points breakdown' });
  for (const label of ['Taker base', 'Maker base', 'Streak bonus', 'Referee bonus', 'Referral share']) {
    expect(within(breakdown).getByText(label)).toBeInTheDocument();
  }
});

it('labels the connected viewer own profile', async () => {
  mocks.publicKey = new PublicKey(wallet(2));
  serve(profile());
  render(<TraderProfile wallet={wallet(2)} />);
  expect(await screen.findByText('Your profile')).toBeInTheDocument();
});

it('shows a liquidated badge for a disqualified trader who keeps weekly points', async () => {
  serve(profile({ disqualified: true, season: { status: 'disqualified', reason: null, rank: null } }));
  render(<TraderProfile wallet={wallet(2)} />);
  expect(await screen.findByText('Liquidated')).toBeInTheDocument();
  expect(screen.getByTestId('season-status')).toHaveTextContent('Off the season board');
  expect(screen.getByRole('region', { name: 'Points breakdown' })).toBeInTheDocument();
});

it('distinguishes unranked, unavailable and provisional season states', async () => {
  const cases: [string, string][] = [
    ['unranked', 'Unranked this season'],
    ['unavailable', 'Season PnL unavailable'],
    ['provisional', 'Season standing provisional'],
  ];
  for (const [status, text] of cases) {
    serve(profile({ season: { status, reason: null, rank: null } }));
    const { unmount } = render(<TraderProfile wallet={wallet(2)} />);
    await waitFor(() => expect(screen.getByTestId('season-status')).toHaveTextContent(text));
    expect(screen.queryByText('Liquidated')).toBeNull();
    unmount();
  }
});

it('shows a referral-only wallet its referral count and earnings with no fills', async () => {
  serve(profile({
    portfolio: null, streak: 0, streakMultiplier: 1, season: { status: 'unranked', reason: null, rank: null },
    breakdown: { ...zero, referralShare: 25 }, points: 25, weeks: [{ week: 1, points: 25, rank: null, notional: 0, breakdown: { ...zero, referralShare: 25 } }],
    fills: [], referral: { count: 1, points: 25, referees: [{ wallet: wallet(5), points: 25 }], referredBy: null },
  }));
  render(<TraderProfile wallet={wallet(2)} />);
  const referrals = await screen.findByRole('region', { name: 'Referrals' });
  expect(within(referrals).getByText('1')).toBeInTheDocument();
  expect(within(referrals).getByText('25.0')).toBeInTheDocument();
  expect(screen.getByText('No settled fills yet.')).toBeInTheDocument();
  expect(screen.getByText('Referral share')).toBeInTheDocument();
});

it('rejects an invalid wallet without calling the indexer', () => {
  const fetcher = serve(profile());
  render(<TraderProfile wallet="not-a-wallet" />);
  expect(screen.getByText('That is not a valid wallet address.')).toBeInTheDocument();
  expect(fetcher).not.toHaveBeenCalled();
});

it('warns when indexer data is stale', async () => {
  serve(profile({ freshness: { status: 'stale' } }));
  render(<TraderProfile wallet={wallet(2)} />);
  expect(await screen.findByText('Indexer data is stale.')).toBeInTheDocument();
});

it('shows the no-season state when the indexer has no season scheduled', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ error: 'No Arena season scheduled' }) })));
  render(<TraderProfile wallet={wallet(2)} />);
  expect(await screen.findByText('No Arena season is scheduled yet.')).toBeInTheDocument();
  expect(screen.queryByText('Loading profile…')).toBeNull();
  expect(screen.queryByText(/unavailable right now/)).toBeNull();
});

it('still shows the retrying message after repeated genuine failures', async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    render(<TraderProfile wallet={wallet(2)} />);
    await vi.advanceTimersByTimeAsync(15_000 * 10);
    expect(screen.getByText('This profile is unavailable right now. Retrying…')).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

import { render, screen, waitFor, within } from '@testing-library/react';
import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ArenaDesk } from './ArenaDesk';

const mocks = vi.hoisted(() => ({ publicKey: null as PublicKey | null }));
vi.mock('@solana/wallet-adapter-react', () => ({ useWallet: () => ({ publicKey: mocks.publicKey }) }));

const wallet = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
const start = Date.parse('2026-12-07T00:00:00Z') / 1000;
const season = { start, end: start + 3 * 604_800, weeks: 3, weeklyPot: 1_000_000, currentWeek: 1, defaultWeek: 1 };
const row = (n: number, points: number, extra = {}) => ({
  rank: n, wallet: wallet(10 + n).toBase58(), portfolio: wallet(40 + n).toBase58(), notional: 1000 * (20 - n),
  points, streak: 2, streakMultiplier: 1.1,
  breakdown: { taker: points * 0.8, maker: 0, streakBonus: points * 0.2, refereeBonus: 0, referralShare: 0 },
  ...extra,
});
const leaders = Array.from({ length: 10 }, (_, i) => row(i + 1, 1000 - i * 10));
const standings = (viewer: unknown, rows: unknown[] = leaders) => ({
  week: 1, start, end: start + 604_800, phase: 'active', scoring: 'preview',
  coverage: { status: 'verified', reason: null, throughBlockTime: start + 60 },
  freshness: { status: 'fresh' }, allocatedPoints: 1_000_000, rows, viewer,
});

function serve(leaderboard: (query: URLSearchParams) => unknown) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const parsed = new URL(url);
    const body = parsed.pathname === '/api/arena/season' ? { season } : leaderboard(parsed.searchParams);
    return { ok: true, json: async () => body };
  }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: (start + 3600) * 1000 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  mocks.publicKey = null;
});

it('renders the preview desk with pot, countdown, week selector and devnet notice for a disconnected visitor', async () => {
  serve(() => standings(null));
  render(<ArenaDesk />);
  expect(await screen.findByText('Weekly standings')).toBeInTheDocument();
  expect(screen.getByText('Preview')).toBeInTheDocument();
  expect(screen.getByText(/not a token/)).toBeInTheDocument();
  expect(screen.getByText('1,000,000.0 pts')).toBeInTheDocument();
  expect(screen.getByText('6d 23h 0m')).toBeInTheDocument();
  expect(screen.getAllByRole('option')).toHaveLength(3);
  expect(screen.getByText('Connect a wallet to see your standing.')).toBeInTheDocument();
  expect(screen.getByTestId('coverage-label')).toHaveTextContent('Estimated');
  expect(screen.queryByTestId('viewer-row')).toBeNull();
});

it('pins the real row of a ranked viewer outside the displayed leaders and shows the breakdown', async () => {
  const viewer = row(37, 12.5, { breakdown: { taker: 8, maker: 0, streakBonus: 2.5, refereeBonus: 0.5, referralShare: 1.5 } });
  mocks.publicKey = new PublicKey(viewer.wallet);
  const query = vi.fn();
  serve((params) => { query(params.get('viewer')); return standings(viewer); });
  render(<ArenaDesk />);
  const pinned = await screen.findByTestId('viewer-row');
  expect(query).toHaveBeenCalledWith(viewer.wallet);
  expect(within(pinned).getByText('37')).toBeInTheDocument();
  expect(within(pinned).getByText('12.5')).toBeInTheDocument();
  expect(screen.getAllByRole('row')).toHaveLength(1 + 10 + 1);
  const panel = screen.getByRole('complementary', { name: 'Your Arena activity' });
  expect(within(panel).getByText('#37')).toBeInTheDocument();
  expect(within(panel).getByText('Referee bonus')).toBeInTheDocument();
  expect(within(panel).getByText('Referral share')).toBeInTheDocument();
  expect(within(panel).queryByText('Maker base')).toBeNull();
});

it('shows a connected viewer without a weekly rank as unranked and pins no row', async () => {
  const stranger = wallet(99);
  mocks.publicKey = stranger;
  serve(() => standings({ wallet: stranger.toBase58(), rank: null }));
  render(<ArenaDesk />);
  expect(await screen.findByTestId('viewer-unranked')).toHaveTextContent('Unranked this week');
  expect(screen.queryByTestId('viewer-row')).toBeNull();
  const panel = screen.getByRole('complementary', { name: 'Your Arena activity' });
  expect(within(panel).queryByText(/^#\d+$/)).toBeNull();
  expect(screen.getAllByRole('row')).toHaveLength(1 + 10);
});

it('shows referral-only points for an unranked referrer', async () => {
  const referrer = wallet(98);
  mocks.publicKey = referrer;
  serve(() => standings({ wallet: referrer.toBase58(), rank: null, points: 66.5, breakdown: { referralShare: 66.5 } }));
  render(<ArenaDesk />);
  expect(await screen.findByTestId('viewer-unranked')).toHaveTextContent('Referral points: 66.5');
  expect(screen.queryByTestId('viewer-row')).toBeNull();
});

it('marks incomplete history unavailable instead of showing ranks', async () => {
  const stranger = wallet(99);
  mocks.publicKey = stranger;
  serve(() => ({ ...standings({ wallet: stranger.toBase58(), rank: null }, []), allocatedPoints: null,
    coverage: { status: 'incomplete', reason: 'settlement-gap', throughBlockTime: null } }));
  render(<ArenaDesk />);
  await waitFor(() => expect(screen.getByTestId('coverage-label')).toHaveTextContent('Unavailable'));
  expect(screen.getByText(/permanent gap/)).toBeInTheDocument();
  expect(screen.queryByTestId('viewer-unranked')).toBeNull();
  expect(screen.getByText('Your standing is unavailable for this period.')).toBeInTheDocument();
});

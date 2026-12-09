import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ArenaDesk } from './ArenaDesk';

const mocks = vi.hoisted(() => ({ publicKey: null as PublicKey | null }));
vi.mock('@solana/wallet-adapter-react', () => ({ useWallet: () => ({ publicKey: mocks.publicKey }) }));

// The guide reads the same RPC-backed readiness and portfolio hooks as the Trade ticket; mock only those boundaries.
vi.mock('@/lib/hooks/useReadiness', () => ({
  useReadiness: () => ({ walletLamports: null, lowFeeBalance: false, signingBlockedReason: null, error: null }),
}));
vi.mock('@/lib/stores/usePortfolioStore', () => ({ usePortfolioPolling: () => ({ data: null, loading: false, error: null }) }));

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

it('badges a liquidated trader in the weekly table and the viewer panel while keeping their points', async () => {
  const victim = row(2, 900, { disqualified: true });
  const recipient = row(3, 800, { disqualified: false });
  mocks.publicKey = new PublicKey(victim.wallet);
  serve(() => standings(victim, [row(1, 1000), victim, recipient]));
  render(<ArenaDesk />);
  const table = await screen.findByRole('table');
  const rows = within(table).getAllByRole('row');
  expect(within(rows[2]!).getByText('Liquidated')).toBeInTheDocument();
  expect(within(rows[2]!).getByText('900.0')).toBeInTheDocument();
  expect(within(table).getAllByText('Liquidated')).toHaveLength(1);
  const panel = screen.getByRole('complementary', { name: 'Your Arena activity' });
  expect(within(panel).getByText('Liquidated')).toBeInTheDocument();
  expect(within(panel).getByText('#2')).toBeInTheDocument();
});

it('badges an unranked liquidated viewer without hiding their referral points', async () => {
  const stranger = wallet(99);
  mocks.publicKey = stranger;
  serve(() => standings({ wallet: stranger.toBase58(), rank: null, disqualified: true, points: 12, breakdown: { referralShare: 12 } }));
  render(<ArenaDesk />);
  const panel = await screen.findByRole('complementary', { name: 'Your Arena activity' });
  expect(await within(panel).findByText('Liquidated')).toBeInTheDocument();
  expect(within(panel).getByText(/Referral points: 12\.0/)).toBeInTheDocument();
});

it('shows a takeover recipient with weekly rank and no liquidation badge', async () => {
  const recipient = row(3, 800, { disqualified: false });
  mocks.publicKey = new PublicKey(recipient.wallet);
  serve(() => standings(recipient, [row(1, 1000), recipient]));
  render(<ArenaDesk />);
  await screen.findByRole('table');
  expect(screen.queryByText('Liquidated')).toBeNull();
  expect(screen.getByText('#3')).toBeInTheDocument();
});

const seasonRow = (n: number, extra = {}) => ({
  rank: n, wallet: wallet(10 + n).toBase58(), portfolio: wallet(40 + n).toBase58(), status: 'ranked',
  reason: null, arenaScore: 400 - n * 10, seasonPnl: 100 - n, notional: 5000 - n * 100, points: 900 - n, streak: 3, streakMultiplier: 1.2,
  ...extra,
});
const seasonStandings = (viewer: unknown, rows: unknown[] = [seasonRow(1), seasonRow(2)], extra = {}) => ({
  scope: 'season', phase: 'active', scoring: 'preview',
  coverage: { status: 'verified', reason: null, throughBlockTime: start + 60 },
  freshness: { status: 'fresh' }, valuation: { price: 115, blockTime: start + 100, label: 'last clearing price' },
  opening: null, rows, viewer, ...extra,
});
const bySeason = (season: unknown) => (params: URLSearchParams) =>
  params.get('scope') === 'season' ? season : standings(null);

it('switches between week and season standings with the valuation reference and score formula', async () => {
  const user = userEvent.setup();
  const scopes = vi.fn();
  serve((params) => { scopes(params.get('scope')); return bySeason(seasonStandings(null))(params); });
  render(<ArenaDesk />);
  expect(await screen.findByText('Weekly standings')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Week' })).toHaveAttribute('aria-selected', 'true');
  await user.click(screen.getByRole('tab', { name: 'Season' }));
  expect(await screen.findByText('Season standings')).toBeInTheDocument();
  expect(screen.queryByText('Weekly standings')).toBeNull();
  expect(screen.getByRole('tab', { name: 'Season' })).toHaveAttribute('aria-selected', 'true');
  expect(scopes).toHaveBeenCalledWith('season');
  const table = screen.getByRole('table');
  expect(within(table).getByText('Score')).toBeInTheDocument();
  expect(within(table).getByText('Season PnL')).toBeInTheDocument();
  expect(within(table).getByText('$99')).toBeInTheDocument();
  expect(screen.getByText(/last clearing price/i)).toHaveTextContent('$115.00');
  expect(screen.getByText(/PnL × volume/)).toBeInTheDocument();
  await user.click(screen.getByRole('tab', { name: 'Week' }));
  expect(await screen.findByText('Weekly standings')).toBeInTheDocument();
});

it('pins a ranked viewer in the season table and withholds a rank when season PnL is unavailable', async () => {
  const user = userEvent.setup();
  const viewer = seasonRow(37);
  mocks.publicKey = new PublicKey(viewer.wallet);
  serve(bySeason(seasonStandings(viewer)));
  const { unmount } = render(<ArenaDesk />);
  await user.click(await screen.findByRole('tab', { name: 'Season' }));
  const pinned = await screen.findByTestId('viewer-row');
  expect(within(pinned).getByText('37')).toBeInTheDocument();
  unmount();

  serve(bySeason(seasonStandings({ wallet: viewer.wallet, rank: null, status: 'unavailable', reason: 'takeover',
    seasonPnl: null, arenaScore: null, points: 321.5 })));
  render(<ArenaDesk />);
  await user.click(await screen.findByRole('tab', { name: 'Season' }));
  const panel = await screen.findByRole('complementary', { name: 'Your Arena activity' });
  expect(await within(panel).findByText(/Season PnL is unavailable/)).toBeInTheDocument();
  expect(within(panel).getByText('321.5')).toBeInTheDocument();
  expect(within(panel).queryByText(/^#\d+$/)).toBeNull();
  expect(screen.queryByTestId('viewer-row')).toBeNull();
});

it('shows a liquidated viewer as disqualified and withholds rankings until history is verified', async () => {
  const user = userEvent.setup();
  const stranger = wallet(99);
  mocks.publicKey = stranger;
  serve(bySeason(seasonStandings({ wallet: stranger.toBase58(), rank: null, status: 'disqualified', points: 50 })));
  const first = render(<ArenaDesk />);
  await user.click(await screen.findByRole('tab', { name: 'Season' }));
  expect(await screen.findByText(/liquidated this season/i)).toBeInTheDocument();
  first.unmount();

  serve(bySeason(seasonStandings({ wallet: stranger.toBase58(), rank: null, status: 'unranked' }, [],
    { coverage: { status: 'recoverable', reason: 'liquidation-capture', throughBlockTime: null } })));
  render(<ArenaDesk />);
  await user.click(await screen.findByRole('tab', { name: 'Season' }));
  expect(await screen.findByText(/Season rankings open once/)).toBeInTheDocument();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.getByTestId('coverage-label')).toHaveTextContent('Provisional');
});

it('links every standings row to the trader profile in both scopes', async () => {
  const user = userEvent.setup();
  serve(bySeason(seasonStandings(null)));
  render(<ArenaDesk />);
  const weekLink = await screen.findByRole('link', { name: new RegExp(wallet(11).toBase58().slice(0, 4)) });
  expect(weekLink).toHaveAttribute('href', `/arena/${wallet(11).toBase58()}`);
  await user.click(screen.getByRole('tab', { name: 'Season' }));
  await screen.findByText('Season standings');
  const seasonLink = screen.getByRole('link', { name: new RegExp(seasonRow(1).wallet.slice(0, 4)) });
  expect(seasonLink).toHaveAttribute('href', `/arena/${seasonRow(1).wallet}`);
});

it('shows the entry guide, open with step 1 current, when no season is scheduled', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ season: null }) })));
  render(<ArenaDesk />);
  expect(await screen.findByText('No Arena season is scheduled yet.')).toBeInTheDocument();
  const guide = screen.getByTestId('arena-guide');
  expect(guide).toHaveAttribute('open');
  expect(within(guide).getAllByRole('listitem')).toHaveLength(5);
  expect(within(guide).getAllByRole('listitem')[0]).toHaveAttribute('data-step-state', 'current');
});

it('keeps the guide open for an unranked viewer and collapses it once ranked', async () => {
  const stranger = wallet(99);
  mocks.publicKey = stranger;
  serve(() => standings({ wallet: stranger.toBase58(), rank: null }));
  const first = render(<ArenaDesk />);
  await screen.findByTestId('viewer-unranked');
  expect(screen.getByTestId('arena-guide')).toHaveAttribute('open');
  first.unmount();

  const viewer = row(37, 12.5);
  mocks.publicKey = new PublicKey(viewer.wallet);
  serve(() => standings(viewer));
  render(<ArenaDesk />);
  await screen.findByTestId('viewer-row');
  expect(screen.getByTestId('arena-guide')).not.toHaveAttribute('open');
  expect(screen.getByText('How to enter the Arena')).toBeInTheDocument();
});

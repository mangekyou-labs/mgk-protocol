import { act, render, screen, within } from '@testing-library/react';
import type * as sdk from '@mgk/sdk';
import { beforeEach, expect, it, vi } from 'vitest';

import { ArenaGuide } from './ArenaGuide';

const mocks = vi.hoisted(() => ({
  connected: false,
  funding: { walletLamports: 1_000_000_000n as bigint | null, lowFeeBalance: false, signingBlockedReason: null as string | null, error: null as string | null },
  portfolio: null as { equity: bigint } | null,
  portfolioError: null as string | null,
}));
vi.mock('@solana/wallet-adapter-react', () => ({ useWallet: () => ({ connected: mocks.connected }) }));
vi.mock('@/lib/hooks/useReadiness', () => ({ useReadiness: () => mocks.funding }));
vi.mock('@/lib/stores/usePortfolioStore', () => ({
  usePortfolioPolling: () => ({ data: mocks.portfolio as sdk.state.PortfolioState | null, loading: false, error: mocks.portfolioError }),
}));

beforeEach(() => {
  mocks.connected = false;
  mocks.funding = { walletLamports: 1_000_000_000n, lowFeeBalance: false, signingBlockedReason: null, error: null };
  mocks.portfolio = null;
  mocks.portfolioError = null;
});

const steps = () => screen.getAllByRole('listitem');
const state = (step: HTMLElement) => step.getAttribute('data-step-state');

it('shows the five steps to a disconnected visitor with step 1 current', () => {
  render(<ArenaGuide ranked={false} />);
  expect(steps()).toHaveLength(5);
  expect(steps().map(state)).toEqual(['current', 'upcoming', 'upcoming', 'upcoming', 'upcoming']);
  expect(within(steps()[0]!).getByText(/\?ref=/)).toBeInTheDocument();
  expect(within(steps()[0]!).getByText(/before creating a portfolio/)).toBeInTheDocument();
});

it('marks a connected wallet without collateral as on the deposit step', () => {
  mocks.connected = true;
  render(<ArenaGuide ranked={false} />);
  expect(steps().map(state)).toEqual(['done', 'current', 'upcoming', 'upcoming', 'upcoming']);
});

it('marks steps 1-2 done and step 3 current for a connected wallet with collateral, using the trade-ticket readiness', () => {
  mocks.connected = true;
  mocks.portfolio = { equity: 100_000_000n };
  render(<ArenaGuide ranked={false} />);
  expect(steps().map(state)).toEqual(['done', 'done', 'current', 'upcoming', 'upcoming']);
  expect(within(steps()[2]!).getByRole('link', { name: /live auction/i })).toHaveAttribute('href', '/trade?view=auction');
});

it('keeps step 2 current when the wallet is blocked, as the trade ticket does', () => {
  mocks.connected = true;
  mocks.portfolio = { equity: 100_000_000n };
  mocks.funding.signingBlockedReason = 'Wrong cluster. Select a devnet RPC.';
  render(<ArenaGuide ranked={false} />);
  expect(steps().map(state)).toEqual(['done', 'current', 'upcoming', 'upcoming', 'upcoming']);
});

it('shows only the existing external fee-SOL faucet link, and no in-app funding', () => {
  mocks.connected = true;
  mocks.funding.lowFeeBalance = true;
  render(<ArenaGuide ranked={false} />);
  const links = screen.getAllByRole('link').filter((a) => a.getAttribute('href')?.startsWith('http'));
  expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://faucet.solana.com/']);
  expect(screen.getByText(/Not enough SOL for network fees/)).toBeInTheDocument();
  // The only mention is the step 5 disclaimer.
  expect(screen.queryAllByText(/airdrop/i).map((el) => el.textContent)).toEqual([expect.stringContaining('never a token, airdrop or claim')]);
  expect(screen.queryByRole('button', { name: /fund|airdrop|faucet/i })).toBeNull();
});

it('states the scoring rules in glossary terms and promises no token', () => {
  render(<ArenaGuide ranked={false} />);
  const text = screen.getByTestId('arena-guide').textContent ?? '';
  expect(text).toMatch(/settled fill notional/);
  expect(text).toMatch(/streak/i);
  expect(text).toMatch(/referral/i);
  expect(text).toMatch(/arena score/i);
  expect(text).toMatch(/season PnL/);
  expect(text).toMatch(/liquidation keeps your weekly points/i);
  expect(text).toMatch(/devnet-only/i);
  expect(text).toMatch(/never a token, airdrop or claim/i);
  expect(text).not.toMatch(/mainnet|redeem|convert/i);
});

it('opens a collapsed guide when the page is opened at #how-to-enter, and on a later hash change', () => {
  window.history.replaceState(null, '', '/arena#how-to-enter');
  const { unmount } = render(<ArenaGuide ranked />);
  expect(screen.getByTestId('arena-guide')).toHaveAttribute('open');
  unmount();

  window.history.replaceState(null, '', '/arena');
  render(<ArenaGuide ranked />);
  expect(screen.getByTestId('arena-guide')).not.toHaveAttribute('open');
  act(() => {
    window.location.hash = '#how-to-enter';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(screen.getByTestId('arena-guide')).toHaveAttribute('open');
  window.history.replaceState(null, '', '/');
});

it('is open for an unranked viewer and collapsed to a "How to enter" summary once ranked', () => {
  const { rerender } = render(<ArenaGuide ranked={false} />);
  expect(screen.getByTestId('arena-guide')).toHaveAttribute('open');
  rerender(<ArenaGuide ranked />);
  expect(screen.getByTestId('arena-guide')).not.toHaveAttribute('open');
  expect(screen.getByText('How to enter the Arena')).toBeInTheDocument();
});

it('renders a single-column layout at 390 px and no unconditional animation for reduced motion', () => {
  mocks.connected = true;
  render(<ArenaGuide ranked={false} />);
  const list = screen.getByRole('list');
  const classes = list.className.split(/\s+/);
  expect(classes).toContain('grid-cols-1');
  expect(classes.some((c) => /^min-w-\[/.test(c) || /^w-\[\d/.test(c))).toBe(false);
  const tokens = Array.from(screen.getByTestId('arena-guide').querySelectorAll('*')).flatMap((el) => (el.getAttribute('class') ?? '').split(/\s+/));
  expect(tokens.filter((c) => /(^|:)animate-/.test(c) && !c.startsWith('motion-safe:'))).toEqual([]);
  expect(tokens.filter((c) => /(^|:)(transition|duration)/.test(c) && !c.startsWith('motion-safe:'))).toEqual([]);
});

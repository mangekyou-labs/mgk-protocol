import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ReceiptCard } from './ReceiptCard';

const WALLET = 'DdqGmK5uamYN5vmuZrzpQhKeehLdwtPLVJdhu5P2iJKC';
const link = `https://mgk.example/?ref=${WALLET}`;

it('states the fill facts, devnet test funds and the owner referral link', () => {
  render(<ReceiptCard referral={link} receipt={{ kind: 'fill', wallet: WALLET, market: 0, batchId: 12, signature: 's', fillIndex: 1,
    side: 'sell', role: 'maker', price: 1234.5, qty: 250, blockTime: 1_800_000_000 }} />);
  expect(screen.getByText('SELL')).toBeInTheDocument();
  expect(screen.getByText('0.25 SOL')).toBeInTheDocument();
  expect(screen.getByText('$1,234.50')).toBeInTheDocument();
  expect(screen.getByText('Batch #12')).toBeInTheDocument();
  expect(screen.getByText('Maker fill')).toBeInTheDocument();
  expect(screen.getByText('2027-01-15 08:00 UTC')).toBeInTheDocument();
  expect(screen.getByText(/devnet test funds/i)).toBeInTheDocument();
  expect(screen.getByText(link)).toBeInTheDocument();
  expect(screen.queryByText(/rank|leverage|improvement|pnl/i)).toBeNull();
});

it('shows a flat position without an entry price', () => {
  render(<ReceiptCard referral={link} receipt={{ kind: 'position', wallet: WALLET, market: 0, batchId: 3, side: 'flat', size: 0,
    entryPrice: null, blockTime: 1_800_000_000 }} />);
  expect(screen.getByText('FLAT')).toBeInTheDocument();
  expect(screen.getByText('After batch #3')).toBeInTheDocument();
  expect(screen.queryByText('Entry')).toBeNull();
});

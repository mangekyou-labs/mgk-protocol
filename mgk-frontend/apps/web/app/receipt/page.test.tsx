import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'mgk.example' }) }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND'); },
}));

import ReceiptPage, { generateMetadata } from './page';

const WALLET = 'DdqGmK5uamYN5vmuZrzpQhKeehLdwtPLVJdhu5P2iJKC';
const SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const fill = { kind: 'fill', wallet: WALLET, market: 0, batchId: 12, signature: SIG, fillIndex: 1, side: 'buy', role: 'taker',
  price: 150.4, qty: 2500, blockTime: 1_800_000_000 };
const query = { wallet: WALLET, market: '0', batch: '12', signature: SIG, index: '1' };
const props = (search: Record<string, string>) => ({ searchParams: Promise.resolve(search) });

function indexer(status: number, body: unknown = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
}

afterEach(() => vi.unstubAllGlobals());

it('shows the card with the devnet disclaimer, referral link and a prefilled Share to X action', async () => {
  indexer(200, fill);
  render(await ReceiptPage(props(query)));

  expect(screen.getByRole('img', { name: /Bought 2.5 SOL at \$150.40 in batch #12/ })).toHaveAttribute(
    'src', expect.stringContaining('/receipt/image?'));
  expect(screen.getByText(/devnet test funds/i)).toBeInTheDocument();
  expect(screen.getByText(`https://mgk.example/?ref=${WALLET}`)).toBeInTheDocument();
  expect(screen.queryByText(/rank|leverage|improvement/i)).toBeNull();

  const share = screen.getByRole('link', { name: 'Share to X' });
  const intent = new URL(share.getAttribute('href')!);
  expect(intent.origin + intent.pathname).toBe('https://x.com/intent/post');
  expect(intent.searchParams.get('text')).toMatch(/Bought 2.5 SOL at \$150.40 in batch #12/);
  const shared = new URL(intent.searchParams.get('url')!);
  expect(shared.origin + shared.pathname).toBe('https://mgk.example/receipt');
  expect(shared.searchParams.get('ref')).toBe(WALLET);
  expect(shared.searchParams.get('index')).toBe('1');
  expect(screen.getByRole('link', { name: /Trade on mgk/ })).toHaveAttribute('href', `/trade?ref=${WALLET}`);
});

it('describes a position snapshot as of its batch', async () => {
  indexer(200, { kind: 'position', wallet: WALLET, market: 0, batchId: 12, side: 'long', size: 2000, entryPrice: 110,
    blockTime: 1_800_000_000 });
  render(await ReceiptPage(props({ wallet: WALLET, market: '0', batch: '12' })));
  expect(screen.getByRole('img', { name: /Long 2 SOL from \$110.00 after batch #12/ })).toBeInTheDocument();
});

it('serves social-preview metadata pointing at the card image', async () => {
  indexer(200, fill);
  const metadata = await generateMetadata(props(query));
  const image = new URL(String((metadata.openGraph?.images as { url: string }[])[0]!.url));
  expect(image.origin + image.pathname).toBe('https://mgk.example/receipt/image');
  expect(image.searchParams.get('signature')).toBe(SIG);
  expect(image.searchParams.has('ref')).toBe(false);
  expect(metadata.twitter).toMatchObject({ card: 'summary_large_image' });
});

it('is not found when the snapshot cannot be verified or the reference is invalid', async () => {
  indexer(404);
  await expect(ReceiptPage(props(query))).rejects.toThrow('NEXT_NOT_FOUND');
  await expect(ReceiptPage(props({ wallet: 'nope', market: '0', batch: '1' }))).rejects.toThrow('NEXT_NOT_FOUND');
});

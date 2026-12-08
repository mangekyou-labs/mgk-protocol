import { describe, expect, it } from 'vitest';
import { parseReceiptRef, receiptQuery, referralLink, xIntentUrl } from './receipt';

const WALLET = 'DdqGmK5uamYN5vmuZrzpQhKeehLdwtPLVJdhu5P2iJKC';
const SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';

describe('receipt references', () => {
  it('round-trips a fill reference through its query', () => {
    const ref = { wallet: WALLET, market: 0, batch: 12, signature: SIG, index: 3 };
    expect(parseReceiptRef(Object.fromEntries(receiptQuery(ref)))).toEqual(ref);
  });

  it('round-trips a position reference', () => {
    const ref = { wallet: WALLET, market: 0, batch: 12 };
    expect(parseReceiptRef(Object.fromEntries(receiptQuery(ref)))).toEqual(ref);
  });

  it.each([
    [{ wallet: 'nope', market: '0', batch: '1' }],
    [{ wallet: WALLET, market: '0', batch: '-1' }],
    [{ wallet: WALLET, market: 'x', batch: '1' }],
    [{ wallet: WALLET, market: '0', batch: '1', signature: SIG }],
    [{ wallet: WALLET, market: '0', batch: '1', signature: '../etc', index: '0' }],
    [{ wallet: WALLET, market: '0', batch: '1.5' }],
  ])('rejects %j', (query) => {
    expect(parseReceiptRef(query)).toBeNull();
  });

  it('ignores unrelated query parameters such as ref so they cannot change the image', () => {
    expect(parseReceiptRef({ wallet: WALLET, market: '0', batch: '1', ref: WALLET, utm: 'x' }))
      .toEqual({ wallet: WALLET, market: 0, batch: 1 });
  });
});

describe('sharing', () => {
  it('builds the owner referral link from the app URL', () => {
    expect(referralLink('https://mgk.example', WALLET)).toBe(`https://mgk.example/?ref=${WALLET}`);
  });

  it('opens an X intent with the prefilled text and the share-page link', () => {
    const url = new URL(xIntentUrl('Filled on mgk devnet', 'https://mgk.example/receipt?a=1&b=2'));
    expect(url.origin + url.pathname).toBe('https://x.com/intent/post');
    expect(url.searchParams.get('text')).toBe('Filled on mgk devnet');
    expect(url.searchParams.get('url')).toBe('https://mgk.example/receipt?a=1&b=2');
  });
});

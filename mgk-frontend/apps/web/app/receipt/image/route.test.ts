// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { GET } from './route';

const WALLET = 'DdqGmK5uamYN5vmuZrzpQhKeehLdwtPLVJdhu5P2iJKC';
const SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const fill = { kind: 'fill', wallet: WALLET, market: 0, batchId: 12, signature: SIG, fillIndex: 1, side: 'buy', role: 'taker',
  price: 150.4, qty: 2500, blockTime: 1_800_000_000 };

const request = (query: string) => new Request(`https://mgk.example/receipt/image?${query}`);
const fillQuery = `wallet=${WALLET}&market=0&batch=12&signature=${SIG}&index=1`;

/** Stubs the indexer only; next/og loads its own wasm through fetch. */
function indexer(status: number, body: unknown = {}) {
  const realFetch = globalThis.fetch;
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    String(input).includes('/api/arena/receipts/') ? new Response(JSON.stringify(body), { status }) : realFetch(input, init));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

it('draws a PNG for a verified fill and asks the indexer only for the validated reference', async () => {
  const fetchMock = indexer(200, fill);
  const response = await GET(request(`${fillQuery}&ref=ignored&rank=1`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/png');
  const png = new Uint8Array(await response.arrayBuffer());
  expect([...png.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
  const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
  expect(url.pathname).toBe('/api/arena/receipts/fill');
  expect([...url.searchParams.keys()].sort()).toEqual(['batch', 'index', 'market', 'signature', 'wallet']);
});

it('caches a verified card as immutable so the X preview stays correct', async () => {
  indexer(200, fill);
  expect((await GET(request(fillQuery))).headers.get('cache-control')).toContain('immutable');
});

it('draws a position card for a verified snapshot', async () => {
  const fetchMock = indexer(200, { kind: 'position', wallet: WALLET, market: 0, batchId: 12, side: 'long', size: 2000,
    entryPrice: 110, blockTime: 1_800_000_000 });
  const response = await GET(request(`wallet=${WALLET}&market=0&batch=12`));
  expect(response.status).toBe(200);
  expect(new URL(String((fetchMock.mock.calls[0] as unknown[])[0])).pathname).toBe('/api/arena/receipts/position');
});

it('returns 404 without caching when the indexer cannot verify the snapshot', async () => {
  indexer(404);
  const response = await GET(request(`wallet=${WALLET}&market=0&batch=12`));
  expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('returns 400 for an invalid reference without calling the indexer', async () => {
  const fetchMock = indexer(200, fill);
  expect((await GET(request('wallet=nope&market=0&batch=1'))).status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('returns 502 when the indexer fails', async () => {
  indexer(500);
  expect((await GET(request(fillQuery))).status).toBe(502);
});

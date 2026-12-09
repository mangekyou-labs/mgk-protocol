import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchArenaTrader } from './arena';

const respond = (status: number, body: string) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe('fetchArenaTrader', () => {
  it('resolves to null when the indexer has no season scheduled', async () => {
    respond(404, JSON.stringify({ error: 'No Arena season scheduled' }));
    await expect(fetchArenaTrader('wallet', signal)).resolves.toBeNull();
  });

  it('keeps any other 404 a failure so the caller retries', async () => {
    respond(404, JSON.stringify({ error: 'Not Found' }));
    await expect(fetchArenaTrader('wallet', signal)).rejects.toThrow('Indexer 404');
  });

  it('keeps a 404 without a JSON body a failure', async () => {
    respond(404, '<html>gateway</html>');
    await expect(fetchArenaTrader('wallet', signal)).rejects.toThrow('Indexer 404');
  });

  it('returns the profile on success', async () => {
    respond(200, JSON.stringify({ wallet: 'wallet' }));
    await expect(fetchArenaTrader('wallet', signal)).resolves.toEqual({ wallet: 'wallet' });
  });
});

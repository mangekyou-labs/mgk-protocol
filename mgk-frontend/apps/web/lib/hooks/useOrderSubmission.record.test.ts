// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { Keypair, PublicKey } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const wallet = Keypair.generate().publicKey;
const registry = Keypair.generate().publicKey;
const confirmSignature = vi.hoisted(() => vi.fn());
const safeSend = vi.hoisted(() => vi.fn());
const record = vi.hoisted(() => vi.fn());
// Book bytes the RPC mock serves: the initial read, then the re-read inside the builder.
const book = vi.hoisted(() => ({ initial: new Uint8Array() as Uint8Array, atBuild: new Uint8Array() as Uint8Array }));

vi.mock('@solana/wallet-adapter-react', () => ({
  useWallet: () => ({ publicKey: wallet, sendTransaction: vi.fn() }),
  useConnection: () => ({ connection: {
    getMultipleAccountsInfo: async () => [{ data: new Uint8Array() }, { data: new Uint8Array() }, { data: book.initial }, { data: new Uint8Array() }],
    getAccountInfo: async () => ({ data: book.atBuild }),
  } }),
}));
vi.mock('@/lib/hooks/useSafeTransaction', () => ({ useSafeTransaction: () => safeSend }));
vi.mock('@/lib/submittedOrders', () => ({ recordSubmittedOrder: record }));
vi.mock('@/lib/onchainAccounts', () => ({ resolveRegistryAddress: () => registry }));
vi.mock('@/lib/batchWindow', async importOriginal => ({
  ...(await importOriginal<object>()),
  awaitOpenWindow: async () => ({ batchPda: Keypair.generate().publicKey, batchId: 5n }),
}));
vi.mock('@mgk/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@mgk/sdk')>();
  return { ...actual, confirmSignature, state: { ...actual.state, readInstrumentOracle: () => new PublicKey(new Uint8Array(32).fill(9)) } };
});

import { encodeBook } from '@/lib/testing/encodeBook';
import { usePostOrder } from './useOrderSubmission';

const params = { instrumentId: 0, side: 'buy' as const, price: 151_000_000n, qty: 1_000_000n, reduceOnly: false };

const fullBook = () => encodeBook(Array.from({ length: 12 }, () => ({})));

beforeEach(() => {
  book.initial = encodeBook([]);
  book.atBuild = encodeBook([]);
  record.mockReset();
  confirmSignature.mockReset();
  // The builder runs as the wallet flow would, then the signature comes back.
  safeSend.mockReset().mockImplementation(async (build: () => Promise<unknown>) => { await build(); return 'SIG'; });
});

describe('usePostOrder limit recording', () => {
  it('binds the limit to the confirmed signature and the PostOrder invocation position', async () => {
    confirmSignature.mockResolvedValue(undefined);
    const { result } = renderHook(() => usePostOrder());
    await result.current.post(params);
    // The compute-budget instruction precedes PostOrder, so PostOrder is invocation 1.
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      signature: 'SIG', invocationIndex: 1, market: registry.toBase58(), side: 'buy', limit: 151_000_000,
    }));
  });

  it('records nothing when confirmation fails', async () => {
    confirmSignature.mockRejectedValue(new Error('expired'));
    const { result } = renderHook(() => usePostOrder());
    await expect(result.current.post(params)).rejects.toThrow();
    expect(record).not.toHaveBeenCalled();
  });
});

describe('usePostOrder book capacity', () => {
  it('names a full book before waiting for the window', async () => {
    book.initial = fullBook();
    const { result } = renderHook(() => usePostOrder());
    await expect(result.current.post(params)).rejects.toThrow('The order book is full right now. Try again shortly.');
    expect(safeSend).not.toHaveBeenCalled();
  });

  it('names a book that filled while waiting for the window, before the wallet prompt', async () => {
    book.atBuild = fullBook();
    const { result } = renderHook(() => usePostOrder());
    await expect(result.current.post(params)).rejects.toThrow('The order book is full right now. Try again shortly.');
    expect(record).not.toHaveBeenCalled();
  });
});

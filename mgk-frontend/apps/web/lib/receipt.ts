import { PublicKey } from '@solana/web3.js';
import { config } from '@/lib/config';

export interface ReceiptRef {
  wallet: string;
  market: number;
  /** Settled batch ID: the fill's batch, or the batch a position is pinned to. */
  batch: number;
  /** A fill reference also carries its settlement signature and result-local fill index. */
  signature?: string;
  index?: number;
}

export type Receipt =
  | { kind: 'fill'; wallet: string; market: number; batchId: number; signature: string; fillIndex: number;
      side: 'buy' | 'sell'; role: 'taker' | 'maker'; price: number; qty: number; blockTime: number }
  | { kind: 'position'; wallet: string; market: number; batchId: number; side: 'long' | 'short' | 'flat';
      size: number; entryPrice: number | null; blockTime: number };

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const integer = (value: string | undefined) => (value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : null);

function isWallet(value: string | undefined): value is string {
  try { return !!value && new PublicKey(value).toBase58() === value; } catch { return false; }
}

/** Only the fields the indexer can check are accepted; anything else cannot change the card. */
export function parseReceiptRef(query: Record<string, string | string[] | undefined>): ReceiptRef | null {
  const one = (key: string) => (typeof query[key] === 'string' ? (query[key] as string) : undefined);
  const wallet = one('wallet');
  const market = integer(one('market'));
  const batch = integer(one('batch'));
  if (!isWallet(wallet) || market === null || batch === null) return null;
  const signature = one('signature');
  const index = integer(one('index'));
  if (signature === undefined && one('index') === undefined) return { wallet, market, batch };
  if (signature === undefined || !SIGNATURE.test(signature) || index === null) return null;
  return { wallet, market, batch, signature, index };
}

export function receiptQuery(ref: ReceiptRef): URLSearchParams {
  const query = new URLSearchParams({ wallet: ref.wallet, market: String(ref.market), batch: String(ref.batch) });
  if (ref.signature !== undefined) {
    query.set('signature', ref.signature);
    query.set('index', String(ref.index));
  }
  return query;
}

export const referralLink = (origin: string, wallet: string) => `${origin}/?ref=${wallet}`;

export function xIntentUrl(text: string, url: string): string {
  return `https://x.com/intent/post?${new URLSearchParams({ text, url })}`;
}

/** App origin for absolute links: the configured public URL, else the request's own host. */
export function appOrigin(headers: { get(name: string): string | null }): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (configured) return configured.replace(/\/$/, '');
  const host = headers.get('x-forwarded-host') ?? headers.get('host') ?? 'localhost:3000';
  const proto = headers.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
}

/** The verified snapshot, or null when the indexer cannot vouch for it. */
export async function fetchReceipt(ref: ReceiptRef): Promise<Receipt | null> {
  const path = ref.signature === undefined ? 'position' : 'fill';
  const response = await fetch(`${config.indexerUrl}/api/arena/receipts/${path}?${receiptQuery(ref)}`, {
    headers: { accept: 'application/json' },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Indexer ${response.status}`);
  return (await response.json()) as Receipt;
}

const SOL_LOTS = 1_000;
const trim = (value: number) => value.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 3 });

/** Demo market sizes are in lots; 1,000 lots = 1 SOL. */
export const formatSize = (lots: number) => `${trim(lots / SOL_LOTS)} SOL`;

export const formatUsd = (value: number) =>
  `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const formatUtc = (seconds: number) => `${new Date(seconds * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC`;

export const shortWallet = (wallet: string) => `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;

/** One plain-language line per card, reused for alt text and the prefilled post. */
export function describeReceipt(receipt: Receipt): string {
  if (receipt.kind === 'fill') {
    return `${receipt.side === 'buy' ? 'Bought' : 'Sold'} ${formatSize(receipt.qty)} at ${formatUsd(receipt.price)} in batch #${receipt.batchId}`;
  }
  if (receipt.side === 'flat') return `Flat after batch #${receipt.batchId}`;
  return `${receipt.side === 'long' ? 'Long' : 'Short'} ${formatSize(receipt.size)} from ${formatUsd(receipt.entryPrice ?? 0)} after batch #${receipt.batchId}`;
}

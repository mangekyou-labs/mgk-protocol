import { PublicKey, TransactionInstruction } from '@solana/web3.js';

const STORAGE_KEY = 'mgk:referrer';
const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

function isWallet(value: string): boolean {
  try { return new PublicKey(value).toBase58() === value; } catch { return false; }
}

/** Keep the first valid `?ref=` wallet until the portfolio is created. */
export function captureReferral(search: string): void {
  const ref = new URLSearchParams(search).get('ref');
  if (!ref || !isWallet(ref)) return;
  try {
    if (!localStorage.getItem(STORAGE_KEY)) localStorage.setItem(STORAGE_KEY, ref);
  } catch { /* storage can be unavailable; the referral is then simply not kept */ }
}

export function readReferral(): string | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored && isWallet(stored) ? stored : null;
  } catch { return null; }
}

export function clearReferral(): void {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* nothing to drop */ }
}

/** The memo the indexer decodes next to portfolio creation; a self-referral is never attached. */
export function referralMemo(referrer: string | null, wallet: PublicKey): TransactionInstruction | null {
  if (!referrer || referrer === wallet.toBase58()) return null;
  return new TransactionInstruction({ keys: [], programId: MEMO_PROGRAM, data: Buffer.from(`mgk-ref:${referrer}`, 'utf8') });
}

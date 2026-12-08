import { ImageResponse } from 'next/og';
import { ReceiptCard, CARD_SIZE } from '@/components/receipt/ReceiptCard';
import { appOrigin, fetchReceipt, parseReceiptRef, referralLink } from '@/lib/receipt';

const NO_STORE = { 'cache-control': 'no-store' };

/** A pinned snapshot never changes, so a verified card can be cached for good. */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const ref = parseReceiptRef(Object.fromEntries(searchParams));
  if (!ref) return Response.json({ error: 'Invalid receipt reference' }, { status: 400, headers: NO_STORE });

  let receipt;
  try {
    receipt = await fetchReceipt(ref);
  } catch {
    return Response.json({ error: 'Indexer unavailable' }, { status: 502, headers: NO_STORE });
  }
  if (!receipt) return Response.json({ error: 'No verifiable snapshot' }, { status: 404, headers: NO_STORE });

  return new ImageResponse(<ReceiptCard receipt={receipt} referral={referralLink(appOrigin(request.headers), ref.wallet)} />, {
    ...CARD_SIZE,
    headers: { 'cache-control': 'public, max-age=31536000, immutable' },
  });
}

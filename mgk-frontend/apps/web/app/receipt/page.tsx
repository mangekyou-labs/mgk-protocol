import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import {
  appOrigin, describeReceipt, fetchReceipt, parseReceiptRef, receiptQuery, referralLink, xIntentUrl,
  type Receipt, type ReceiptRef,
} from '@/lib/receipt';

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

async function load({ searchParams }: Props): Promise<{ ref: ReceiptRef; receipt: Receipt; origin: string }> {
  const ref = parseReceiptRef(await searchParams);
  if (!ref) notFound();
  const receipt = await fetchReceipt(ref);
  if (!receipt) notFound();
  return { ref, receipt, origin: appOrigin(await headers()) };
}

/** The shared destination keeps `ref` so a visitor's referral is captured on arrival. */
const sharePageUrl = (origin: string, ref: ReceiptRef) => `${origin}/receipt?${new URLSearchParams([...receiptQuery(ref), ['ref', ref.wallet]])}`;

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { ref, receipt, origin } = await load(props);
  const title = `mgk devnet receipt: ${describeReceipt(receipt)}`;
  const description = 'A batch auction receipt from mgk on Solana devnet. Test funds only.';
  const images = [{ url: `${origin}/receipt/image?${receiptQuery(ref)}`, width: 1200, height: 630, alt: describeReceipt(receipt) }];
  return {
    title,
    description,
    openGraph: { title, description, url: sharePageUrl(origin, ref), images },
    twitter: { card: 'summary_large_image', title, description, images: images.map(image => image.url) },
  };
}

export default async function ReceiptPage(props: Props) {
  const { ref, receipt, origin } = await load(props);
  const summary = describeReceipt(receipt);
  const referral = referralLink(origin, ref.wallet);
  const share = xIntentUrl(`${summary} on mgk devnet`, sharePageUrl(origin, ref));
  const button = 'inline-flex min-h-10 items-center rounded border px-4 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-6">
      {/* eslint-disable-next-line @next/next/no-img-element -- the card is already a rendered PNG */}
      <img src={`/receipt/image?${receiptQuery(ref)}`} alt={summary} width={1200} height={630}
        className="w-full rounded border border-border" />
      <p className="text-text-muted text-sm">
        Devnet test funds only. This receipt shows one pinned snapshot and does not change when standings do.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <a href={share} target="_blank" rel="noopener noreferrer" className={`${button} border-accent bg-accent text-white`}>Share to X</a>
        <a href={`/trade?ref=${ref.wallet}`} className={`${button} border-border text-text hover:bg-surface-2`}>Trade on mgk</a>
      </div>
      <p className="text-text-faint break-all font-mono text-xs">Referral link: <code>{referral}</code></p>
    </main>
  );
}

import { formatUtc, shortWallet } from '@/lib/arena';
import { formatSize, formatUsd, type Receipt } from '@/lib/receipt';

export const CARD_SIZE = { width: 1200, height: 630 } as const;

// Inline styles only: next/og (satori) draws this component, and the share page renders it as plain HTML in tests.
const colors = { bg: '#0a0a0a', surface: '#111111', border: '#2a2a2a', text: '#e5e5e5', muted: '#a3a3a3', bull: '#22c55e', bear: '#ef4444', warn: '#f59e0b' };
const mono = 'ui-monospace, Menlo, monospace';

const Fact = ({ label, value }: { label: string; value: string }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    <span style={{ fontSize: 22, color: colors.muted, textTransform: 'uppercase', letterSpacing: 2 }}>{label}</span>
    <span style={{ fontSize: 44, fontFamily: mono, color: colors.text }}>{value}</span>
  </div>
);

/** A snapshot card. It states only what the pinned fill or position snapshot proves. */
export function ReceiptCard({ receipt, referral }: { receipt: Receipt; referral: string }) {
  const market = receipt.market === 0 ? 'SOL-PERP' : `Market ${receipt.market}`;
  const side = receipt.side.toUpperCase();
  const tone = side === 'BUY' || side === 'LONG' ? colors.bull : side === 'FLAT' ? colors.muted : colors.bear;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', width: CARD_SIZE.width, height: CARD_SIZE.height,
      padding: 56, background: colors.bg, color: colors.text, fontFamily: 'Inter, sans-serif', border: `2px solid ${colors.border}` }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <span style={{ fontSize: 40, fontWeight: 700 }}>mgk</span>
          <span style={{ fontSize: 26, color: colors.muted }}>{market} · batch auction receipt</span>
        </div>
        <span style={{ fontSize: 22, color: colors.warn, border: `2px solid ${colors.warn}`, padding: '6px 16px', borderRadius: 8 }}>DEVNET</span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 36 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 28 }}>
          <span style={{ fontSize: 96, fontWeight: 700, color: tone }}>{side}</span>
          {receipt.kind === 'fill'
            ? <span style={{ fontSize: 40, color: colors.muted }}>{receipt.role === 'maker' ? 'Maker fill' : 'Taker fill'}</span>
            : null}
        </div>
        <div style={{ display: 'flex', gap: 72 }}>
          {receipt.kind === 'fill' ? (
            <>
              <Fact label="Size" value={formatSize(receipt.qty)} />
              <Fact label="Price" value={formatUsd(receipt.price)} />
            </>
          ) : receipt.side === 'flat' ? null : (
            <>
              <Fact label="Size" value={formatSize(receipt.size)} />
              <Fact label="Entry" value={formatUsd(receipt.entryPrice ?? 0)} />
            </>
          )}
          <Fact label={receipt.kind === 'fill' ? 'Batch' : 'As of'} value={receipt.kind === 'fill' ? `Batch #${receipt.batchId}` : `After batch #${receipt.batchId}`} />
        </div>
        <div style={{ display: 'flex', gap: 16, fontSize: 24, color: colors.muted }}>
          <span>{formatUtc(receipt.blockTime)}</span>
          <span>{shortWallet(receipt.wallet)}</span>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, borderTop: `2px solid ${colors.border}`, paddingTop: 24 }}>
        <span style={{ fontSize: 22, color: colors.warn }}>Devnet test funds. No real money, token or airdrop.</span>
        <span style={{ fontSize: 28, fontFamily: mono }}>{referral}</span>
      </div>
    </div>
  );
}

import type * as sdk from '@mgk/sdk';

export type ReadinessStage = 'connect' | 'deposit' | 'trade';

/** The one place that decides how far a wallet is from placing an order; the Trade ticket and the Arena guide both read it. */
export function readinessStage({ connected, funding, portfolio, error }: {
  connected: boolean;
  funding: { walletLamports: bigint | null; lowFeeBalance: boolean; signingBlockedReason: string | null };
  portfolio: sdk.state.PortfolioState | null;
  error?: string | null;
}): ReadinessStage {
  if (!connected) return 'connect';
  const hasCollateral = portfolio !== null && portfolio.equity > 0n;
  const ready = funding.walletLamports !== null && !funding.lowFeeBalance && hasCollateral && !error && !funding.signingBlockedReason;
  return ready ? 'trade' : 'deposit';
}

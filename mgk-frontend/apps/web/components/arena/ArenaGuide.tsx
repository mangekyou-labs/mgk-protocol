'use client';

import Link from 'next/link';
import { useEffect, useRef, type ReactNode } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';

import { LowFeeBalance } from '@/components/common/LowFeeBalance';
import { useReadiness } from '@/lib/hooks/useReadiness';
import { readinessStage } from '@/lib/readinessStage';
import { usePortfolioPolling } from '@/lib/stores/usePortfolioStore';
import { TRADE_POLL_INTERVAL_MS } from '@/lib/protocol';

type StepState = 'done' | 'current' | 'upcoming';

const link = 'underline decoration-border-strong underline-offset-2 hover:text-accent focus-visible:outline-2 focus-visible:outline-accent';

const STATE_LABEL: Record<StepState, string> = { done: 'Done', current: 'Current', upcoming: '' };

export function ArenaGuide({ ranked }: { ranked: boolean }) {
  const { connected } = useWallet();
  const funding = useReadiness();
  const { data: portfolio, error } = usePortfolioPolling(TRADE_POLL_INTERVAL_MS);
  const stage = readinessStage({ connected, funding, portfolio, error });
  const current = stage === 'connect' ? 0 : stage === 'deposit' ? 1 : 2;
  const stepState = (index: number): StepState => (index < current ? 'done' : index === current ? 'current' : 'upcoming');

  /** `icon` is a 24px line-icon path; decorative. */
  const steps: { title: string; icon: ReactNode; body: ReactNode }[] = [
    {
      title: 'Connect a wallet',
      icon: <path d="M3 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 0V6a2 2 0 0 1 2-2h12M16 14h2" />,
      body: (
        <>
          Connect your wallet to start. If you open a referral link (<code className="font-mono">/?ref=&lt;wallet&gt;</code>) before creating a
          portfolio, the referrer is credited.
        </>
      ),
    },
    {
      title: 'Create a portfolio and deposit collateral',
      icon: <path d="M12 3v12m0 0-4-4m4 4 4-4M4 19h16" />,
      body: (
        <>
          Deposit SOL collateral from the <Link href="/trade" className={link}>Trade ticket</Link>.
          {stage === 'deposit' && funding.lowFeeBalance && <span className="mt-1 block"><LowFeeBalance /></span>}
        </>
      ),
    },
    {
      title: 'Place a limit order',
      icon: <path d="M4 6h16M4 12h10M4 18h6m8-3 2 2 3-4" />,
      body: (
        <>
          Send a limit order from the Trade ticket. It joins the next batch auction; watch it in the{' '}
          <Link href="/trade?view=auction" className={link}>live auction view</Link>.
        </>
      ),
    },
    {
      title: 'Get filled',
      icon: <path d="M5 12.5 10 17.5 19 7M3 21h18" />,
      body: 'The fill toast shows your price improvement, and the receipt card can be shared to X.',
    },
    {
      title: 'Earn arena points',
      icon: <path d="m12 3 2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.5 6.6 19.5l1.2-6L3.3 9.3l6.1-.7L12 3Z" />,
      body: (
        <>
          Weekly arena points come from your settled fill notional, boosted by your daily streak and referrals. The season ranks by arena score,
          which is season PnL dampened by volume. A liquidation keeps your weekly points but removes you from the season ranking. Arena points are
          devnet-only and never a token, airdrop or claim.
        </>
      ),
    },
  ];

  const detailsRef = useRef<HTMLDetailsElement>(null);
  // Links to /arena#how-to-enter (e.g. from the trade page) must show the steps even when collapsed.
  useEffect(() => {
    const openIfTargeted = () => {
      if (window.location.hash === '#how-to-enter' && detailsRef.current) detailsRef.current.open = true;
    };
    openIfTargeted();
    window.addEventListener('hashchange', openIfTargeted);
    return () => window.removeEventListener('hashchange', openIfTargeted);
  }, []);

  return (
    <details
      ref={detailsRef}
      id="how-to-enter"
      data-testid="arena-guide"
      open={!ranked}
      className="mb-3 scroll-mt-3 rounded-md border border-border bg-surface-1"
    >
      <summary className="flex min-h-10 cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs font-medium focus-visible:outline-2 focus-visible:outline-accent">
        <span>How to enter the Arena</span>
        <span className="text-text-muted">{ranked ? 'You are on the board' : 'Five steps to your first points'}</span>
      </summary>
      <ol className="grid list-none grid-cols-1 gap-3 border-t border-border p-3 sm:grid-cols-2 lg:grid-cols-5">
        {steps.map((step, index) => {
          const state = stepState(index);
          return (
            <li
              key={step.title}
              data-step-state={state}
              aria-current={state === 'current' ? 'step' : undefined}
              className={`flex min-w-0 gap-3 rounded-md border p-3 text-xs lg:flex-col ${
                state === 'current' ? 'border-accent/50 bg-surface-3' : 'border-border bg-surface-2'
              } ${state === 'upcoming' ? 'text-text-muted' : 'text-text'}`}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                width="24"
                height="24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`h-6 w-6 shrink-0 ${state === 'current' ? 'text-accent motion-safe:animate-pulse' : ''}`}
              >
                {step.icon}
              </svg>
              <div className="min-w-0">
                <h3 className="font-medium text-text">
                  {index + 1}. {step.title}
                  <span className="ml-2 font-mono text-[10px] uppercase tracking-wide text-text-muted">
                    {STATE_LABEL[state]}
                  </span>
                </h3>
                <p className="mt-1 leading-relaxed">{step.body}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

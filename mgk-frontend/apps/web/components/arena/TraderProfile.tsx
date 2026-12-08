'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { PublicKey } from '@solana/web3.js';
import { useWallet } from '@solana/wallet-adapter-react';

import { ARENA_REFRESH_MS, fetchArenaTrader, formatUtc, shortWallet, type TraderProfile as Profile } from '@/lib/arena';
import { FAILURE_THRESHOLD, pollWhileVisible } from '@/lib/polling';

const points = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const qty = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });
const mutedLabel = 'text-[10px] font-medium uppercase tracking-wider text-text-muted';
const surface = 'min-w-0 rounded-md border border-border bg-surface-1';

function isWallet(value: string) {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

function useTrader(wallet: string, valid: boolean) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [failed, setFailed] = useState(false);
  const [noSeason, setNoSeason] = useState(false);
  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    let failures = 0;
    const tick = async () => {
      try {
        const next = await fetchArenaTrader(wallet, controller.signal);
        setNoSeason(next === null);
        if (next) setProfile(next);
        failures = 0;
        setFailed(false);
      } catch {
        if (!controller.signal.aborted && ++failures >= FAILURE_THRESHOLD) setFailed(true);
      }
    };
    void tick();
    const stop = pollWhileVisible(() => void tick(), ARENA_REFRESH_MS);
    return () => {
      controller.abort();
      stop();
    };
  }, [wallet, valid]);
  return { profile: profile?.wallet === wallet ? profile : null, failed, noSeason };
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className={mutedLabel}>{label}</dt>
      <dd className="mt-1 font-mono text-sm tabular-nums">{children}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={surface} aria-label={title}>
      <h2 className="border-b border-border px-3 py-2.5 text-xs font-medium">{title}</h2>
      {children}
    </section>
  );
}

function seasonStatus(profile: Profile) {
  const { status, rank } = profile.season;
  if (status === 'ranked') return `Season rank #${rank}`;
  if (status === 'disqualified') return 'Off the season board after a liquidation. Weekly points still count.';
  if (status === 'unavailable') return 'Season PnL unavailable. The opening position or price could not be verified; weekly points still count.';
  if (status === 'provisional') return 'Season standing provisional until history is verified.';
  return 'Unranked this season. Settled fills put you on the board.';
}

function Lines({ lines, total, totalLabel }: { lines: [string, number][]; total: number; totalLabel: string }) {
  return (
    <dl className="divide-y divide-border px-3">
      {lines.map(([label, value]) => (
        <div key={label} className="flex items-center justify-between gap-4 py-2 text-xs">
          <dt className="text-text-muted">{label}</dt>
          <dd className="font-mono tabular-nums">{points.format(value)}</dd>
        </div>
      ))}
      <div className="flex items-center justify-between gap-4 py-2 text-xs font-medium">
        <dt>{totalLabel}</dt>
        <dd className="font-mono tabular-nums">{points.format(total)}</dd>
      </div>
    </dl>
  );
}

function breakdownLines({ taker, maker, streakBonus, refereeBonus, referralShare }: Profile['breakdown']) {
  const lines: [string, number][] = [['Taker base', taker]];
  if (maker !== 0) lines.push(['Maker base', maker]);
  lines.push(['Streak bonus', streakBonus]);
  if (refereeBonus !== 0) lines.push(['Referee bonus', refereeBonus]);
  if (referralShare !== 0) lines.push(['Referral share', referralShare]);
  return lines;
}

const headerCell = 'px-3 py-2.5 font-medium';

export function TraderProfile({ wallet }: { wallet: string }) {
  const { publicKey } = useWallet();
  const viewer = publicKey?.toBase58() ?? null;
  const valid = isWallet(wallet);
  const { profile, failed, noSeason } = useTrader(wallet, valid);

  let body: ReactNode;
  if (!valid) {
    body = <p className="px-4 py-12 text-center text-xs text-text-muted">That is not a valid wallet address.</p>;
  } else if (noSeason) {
    body = <p className="px-4 py-12 text-center text-xs text-text-muted">No Arena season is scheduled yet.</p>;
  } else if (!profile) {
    body = <p className="px-4 py-12 text-center text-xs text-text-muted">{failed ? 'This profile is unavailable right now. Retrying…' : 'Loading profile…'}</p>;
  } else {
    body = (
      <div className="space-y-3">
        {profile.freshness.status === 'stale' && (
          <p role="status" className="rounded-md border border-warn/25 bg-warn/5 px-3 py-2 text-xs text-warn">Indexer data is stale.</p>
        )}
        <div className={surface}>
          <p data-testid="season-status" className="border-b border-border px-3 py-3 text-xs text-text-muted">
            {profile.disqualified && <span className="mr-2 rounded border border-warn/30 bg-warn/10 px-1.5 py-0.5 font-sans text-[10px] uppercase tracking-wide text-warn">Liquidated</span>}
            {seasonStatus(profile)}
          </p>
          <dl className="grid grid-cols-2 gap-3 px-3 py-4 sm:grid-cols-4">
            <Metric label="Season rank">{profile.season.rank != null ? `#${profile.season.rank}` : '—'}</Metric>
            <Metric label="Streak">{profile.streak}d</Metric>
            <Metric label="Multiplier">{profile.streakMultiplier.toFixed(1)}×</Metric>
            <Metric label="Season points">{points.format(profile.points)}</Metric>
          </dl>
        </div>
        <div className="grid min-w-0 items-start gap-3 lg:grid-cols-2">
          <Section title="Points breakdown">
            <Lines lines={breakdownLines(profile.breakdown)} total={profile.points} totalLabel="Season points" />
          </Section>
          <Section title="Referrals">
            <dl className="grid grid-cols-2 gap-3 px-3 py-4">
              <Metric label="Referred traders">{profile.referral.count}</Metric>
              <Metric label="Earned from referees">{points.format(profile.referral.points)}</Metric>
            </dl>
            {profile.referral.referredBy && (
              <p className="border-t border-border px-3 py-3 text-xs text-text-muted">
                Referred by <Link className="font-mono text-text underline" href={`/arena/${profile.referral.referredBy}`}>{shortWallet(profile.referral.referredBy)}</Link>
              </p>
            )}
          </Section>
        </div>
        <Section title="Weekly history">
          {profile.weeks.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-text-muted">No weeks scored yet.</p>
          ) : (
            <div className="overflow-x-auto" tabIndex={0}>
              <table className="w-full whitespace-nowrap text-left font-mono text-xs tabular-nums">
                <thead className="bg-surface-2">
                  <tr className={mutedLabel}>
                    <th scope="col" className={headerCell}>Week</th>
                    <th scope="col" className={`${headerCell} text-right`}>Rank</th>
                    <th scope="col" className={`${headerCell} text-right`}>Points</th>
                    <th scope="col" className={`${headerCell} text-right`}>Volume</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.weeks.map((week) => (
                    <tr key={week.week} className="border-t border-border">
                      <td className="px-3 py-2.5">Week {week.week}</td>
                      <td className="px-3 py-2.5 text-right text-text-muted">{week.rank != null ? `#${week.rank}` : '—'}</td>
                      <td className="px-3 py-2.5 text-right font-medium">{points.format(week.points)}</td>
                      <td className="px-3 py-2.5 text-right text-text-muted">{usd.format(week.notional)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
        <Section title="Recent fills">
          {profile.fills.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-text-muted">No settled fills yet.</p>
          ) : (
            <div className="overflow-x-auto" tabIndex={0}>
              <table className="w-full whitespace-nowrap text-left font-mono text-xs tabular-nums">
                <thead className="bg-surface-2">
                  <tr className={mutedLabel}>
                    <th scope="col" className={headerCell}>Order</th>
                    <th scope="col" className={headerCell}>Batch</th>
                    <th scope="col" className={headerCell}>Role</th>
                    <th scope="col" className={`${headerCell} text-right`}>Price</th>
                    <th scope="col" className={`${headerCell} text-right`}>Size</th>
                    <th scope="col" className={`${headerCell} text-right`}>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.fills.map((fill) => (
                    <tr key={`${fill.signature}-${fill.orderId}`} className="border-t border-border">
                      <td className="px-3 py-2.5">{fill.orderId}</td>
                      <td className="px-3 py-2.5 text-text-muted">{fill.batchId}</td>
                      <td className="px-3 py-2.5 capitalize text-text-muted">{fill.role}</td>
                      <td className="px-3 py-2.5 text-right">{usd.format(fill.price)}</td>
                      <td className="px-3 py-2.5 text-right">{qty.format(fill.qty)}</td>
                      <td className="px-3 py-2.5 text-right text-text-muted">{formatUtc(fill.blockTime)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      </div>
    );
  }

  return (
    <main className="mx-auto w-full max-w-[1100px] flex-1 overflow-y-auto px-3 pb-6 pt-4 sm:px-5 sm:pt-6" data-testid="trader-profile">
      <Link href="/arena" className="text-xs text-text-muted underline">← Back to Arena</Link>
      <div className="mb-3 mt-2 flex flex-wrap items-center gap-2.5">
        <h1 className="text-base font-semibold sm:text-lg">{viewer === wallet ? 'Your profile' : 'Trader profile'}</h1>
        <span className="font-mono text-xs text-text-muted" title={wallet}>{shortWallet(wallet)}</span>
      </div>
      {body}
      <p className="mt-3 text-xs text-text-muted">Devnet only. Points are not a token and cannot be transferred.</p>
    </main>
  );
}

'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';

import {
  fetchArenaSeason,
  fetchArenaWeek,
  hasWeeklyRank,
  type ArenaRow,
  type ArenaSeasonInfo,
  type ArenaStandings,
} from '@/lib/arena';
import { FAILURE_THRESHOLD, pollWhileVisible } from '@/lib/polling';

const REFRESH_MS = 15_000;
const points = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const mutedLabel = 'text-[10px] font-medium uppercase tracking-wider text-text-muted';
const surface = 'min-w-0 rounded-md border border-border bg-surface-1';
const short = (wallet: string) => `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;
const weekRange = (season: ArenaSeasonInfo, week: number) => {
  const start = (season.start + (week - 1) * 604_800) * 1000;
  return `${day.format(start)}–${day.format(start + 604_800_000)}`;
};

function countdown(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className={mutedLabel}>{label}</dt>
      <dd className="mt-1 font-mono text-sm tabular-nums">{children}</dd>
    </div>
  );
}

function useArena(week: number | null, viewer: string | null) {
  const [season, setSeason] = useState<ArenaSeasonInfo | null | undefined>(undefined);
  const [standings, setStandings] = useState<ArenaStandings | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let failures = 0;
    const tick = async () => {
      try {
        if (week === null) setSeason((await fetchArenaSeason(controller.signal)).season);
        else setStandings(await fetchArenaWeek(week, viewer, controller.signal));
        failures = 0;
        setFailed(false);
      } catch {
        if (!controller.signal.aborted && ++failures >= FAILURE_THRESHOLD) setFailed(true);
      }
    };
    void tick();
    const stop = pollWhileVisible(() => void tick(), REFRESH_MS);
    return () => {
      controller.abort();
      stop();
    };
  }, [week, viewer]);

  return { season, standings: standings?.week === week ? standings : null, failed };
}

function Breakdown({ row }: { row: ArenaRow }) {
  const { taker, maker, streakBonus, refereeBonus, referralShare } = row.breakdown;
  const lines: [string, number][] = [['Taker base', taker]];
  if (maker !== 0) lines.push(['Maker base', maker]);
  lines.push(['Streak bonus', streakBonus]);
  if (refereeBonus !== 0) lines.push(['Referee bonus', refereeBonus]);
  if (referralShare !== 0) lines.push(['Referral share', referralShare]);
  return (
    <dl className="divide-y divide-border">
      {lines.map(([label, value]) => (
        <div key={label} className="flex items-center justify-between gap-4 py-2 text-xs">
          <dt className="text-text-muted">{label}</dt>
          <dd className="font-mono tabular-nums">{points.format(value)}</dd>
        </div>
      ))}
      <div className="flex items-center justify-between gap-4 py-2 text-xs font-medium">
        <dt>Weekly points</dt>
        <dd className="font-mono tabular-nums">{points.format(row.points)}</dd>
      </div>
    </dl>
  );
}

function ViewerPanel({ standings, wallet }: { standings: ArenaStandings; wallet: string | null }) {
  const { viewer, coverage } = standings;
  let body: ReactNode;
  if (!wallet) body = <p className="px-3 py-4 text-xs text-text-muted">Connect a wallet to see your standing.</p>;
  else if (coverage.status === 'incomplete') {
    body = <p className="px-3 py-4 text-xs text-text-muted">Your standing is unavailable for this period.</p>;
  } else if (!hasWeeklyRank(viewer)) {
    body = (
      <p className="px-3 py-4 text-xs text-text-muted" data-testid="viewer-unranked">
        Unranked this week. Settled fills in this week put you on the board.
        {viewer?.points ? <span className="mt-2 block font-mono tabular-nums text-text">Referral points: {points.format(viewer.points)}</span> : null}
      </p>
    );
  } else {
    body = (
      <>
        <dl className="grid grid-cols-3 gap-3 border-b border-border px-3 py-4">
          <Metric label="Week rank">#{viewer.rank}</Metric>
          <Metric label="Streak">{viewer.streak}d</Metric>
          <Metric label="Multiplier">{viewer.streakMultiplier.toFixed(1)}×</Metric>
        </dl>
        <div className="px-3 pt-3">
          <h3 className={mutedLabel}>Week points breakdown</h3>
          <Breakdown row={viewer} />
        </div>
      </>
    );
  }
  return (
    <aside className={`${surface} lg:sticky lg:top-3`} aria-label="Your Arena activity">
      <div className="flex min-h-10 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <h2 className="text-xs font-medium">Your Arena activity</h2>
        {wallet && <span className="font-mono text-xs text-text-muted">{short(wallet)}</span>}
      </div>
      {body}
    </aside>
  );
}

function StandingsTable({ standings, wallet }: { standings: ArenaStandings; wallet: string | null }) {
  const { rows, viewer } = standings;
  const pinned = hasWeeklyRank(viewer) && !rows.some((row) => row.wallet === viewer.wallet) ? viewer : null;
  const line = (row: ArenaRow, className: string, own: boolean) => (
    <tr key={row.wallet} className={className} data-testid={own ? 'viewer-row' : undefined}>
      <td className="px-3 py-2.5 text-text-muted">{row.rank}</td>
      <td className="px-3 py-2.5">
        {short(row.wallet)}
        {own && <span className="ml-2 font-sans text-[10px] text-text-muted">You</span>}
      </td>
      <td className="px-3 py-2.5 text-right font-medium">{points.format(row.points)}</td>
      <td className="px-3 py-2.5 text-right text-text-muted">{usd.format(row.notional)}</td>
      <td className="px-3 py-2.5 text-right text-text-muted">{row.streak}d</td>
    </tr>
  );
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Weekly standings">
      <table className="w-full min-w-[480px] whitespace-nowrap text-left font-mono text-xs tabular-nums">
        <caption className="sr-only">Weekly rankings with your row pinned</caption>
        <thead className="bg-surface-2">
          <tr className={mutedLabel}>
            <th scope="col" className="w-12 px-3 py-2.5 font-medium">Rank</th>
            <th scope="col" className="px-3 py-2.5 font-medium">Trader</th>
            <th scope="col" className="px-3 py-2.5 text-right font-medium">Points</th>
            <th scope="col" className="px-3 py-2.5 text-right font-medium">Volume</th>
            <th scope="col" className="px-3 py-2.5 text-right font-medium">Streak</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => line(row, row.wallet === wallet ? 'border-t border-border-strong bg-surface-3' : 'border-t border-border', row.wallet === wallet))}
        </tbody>
        {pinned && <tfoot>{line(pinned, 'border-t border-border-strong bg-surface-3', true)}</tfoot>}
      </table>
    </div>
  );
}

export function ArenaDesk() {
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  const [selected, setSelected] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const handle = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(handle);
  }, []);

  const { season } = useArena(null, null);
  const week = selected ?? season?.defaultWeek ?? null;
  const { standings, failed } = useArena(season ? week : null, wallet);

  let content: ReactNode;
  if (season === null) {
    content = <p className="px-4 py-12 text-center text-xs text-text-muted">No Arena season is scheduled yet.</p>;
  } else if (!season || !standings) {
    content = <p className="px-4 py-12 text-center text-xs text-text-muted">{failed ? 'Standings are unavailable right now. Retrying…' : 'Loading standings…'}</p>;
  } else {
    const { coverage } = standings;
    const label = coverage.status === 'incomplete' ? 'Unavailable'
      : coverage.status === 'recoverable' ? 'Provisional'
      : standings.phase === 'closed' ? 'Final' : 'Estimated';
    content = (
      <>
        {coverage.status === 'recoverable' && (
          <p role="status" className="mb-3 rounded-md border border-warn/25 bg-warn/5 px-3 py-2 text-xs text-warn">
            The indexer is catching up. These standings may change.
          </p>
        )}
        {standings.freshness.status === 'stale' && (
          <p role="status" className="mb-3 rounded-md border border-warn/25 bg-warn/5 px-3 py-2 text-xs text-warn">
            Indexer data is stale.
          </p>
        )}
        <div className="grid min-w-0 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_280px]">
          <section className={surface} aria-label="Weekly standings panel">
            <div className="flex min-h-10 items-center justify-between gap-2 border-b border-border px-3 py-2">
              <h2 className="text-xs font-medium">Weekly standings</h2>
              <span data-testid="coverage-label" className="text-xs text-text-muted">{label}</span>
            </div>
            {coverage.status === 'incomplete' ? (
              <p className="px-4 py-12 text-center text-xs text-text-muted">
                Standings unavailable. This period has a permanent gap in fill history.
              </p>
            ) : standings.rows.length === 0 ? (
              <p className="px-4 py-12 text-center text-xs text-text-muted">No settled fills in this week yet.</p>
            ) : (
              <StandingsTable standings={standings} wallet={wallet} />
            )}
          </section>
          <ViewerPanel standings={standings} wallet={wallet} />
        </div>
      </>
    );
  }

  return (
    <main className="mx-auto w-full max-w-[1380px] flex-1 overflow-y-auto px-3 pb-6 pt-4 sm:px-5 sm:pt-6" data-testid="arena-desk">
      <section className={`${surface} mb-3`} aria-label="Season details">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-base font-semibold sm:text-lg">Batch Arena</h1>
            <span className="rounded border border-devnet/30 bg-devnet/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-devnet">Devnet</span>
            <span className="rounded border border-border-strong px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-text-muted">Preview</span>
          </div>
          <span className="text-xs text-text-muted">Devnet only. Points are not a token and cannot be transferred.</span>
        </div>
        {season && (
          <dl className="grid grid-cols-2 gap-4 px-3 py-3 sm:grid-cols-3 sm:px-4">
            <Metric label="Weekly pot">{points.format(season.weeklyPot)} pts</Metric>
            <Metric label={week === season.currentWeek ? 'Week closes in' : 'Scoring week'}>
              {week === season.currentWeek && week !== null
                ? countdown(season.start + week * 604_800 - nowMs / 1000)
                : week !== null ? weekRange(season, week) : '—'}
            </Metric>
            <div className="min-w-0">
              <dt className={mutedLabel}><label htmlFor="arena-week">Week</label></dt>
              <dd className="mt-1">
                <select
                  id="arena-week"
                  value={week ?? ''}
                  onChange={(event) => setSelected(Number(event.target.value))}
                  className="rounded-md border border-border-strong bg-surface-2 px-2 py-1.5 text-xs text-text focus-visible:outline-2 focus-visible:outline-accent"
                >
                  {Array.from({ length: season.weeks }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>{`Week ${n} · ${weekRange(season, n)}`}</option>
                  ))}
                </select>
              </dd>
            </div>
          </dl>
        )}
      </section>
      {content}
    </main>
  );
}

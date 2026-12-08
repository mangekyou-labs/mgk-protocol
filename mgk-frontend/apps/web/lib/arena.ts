import { config } from '@/lib/config';

export interface ArenaSeasonInfo {
  start: number;
  end: number;
  weeks: number;
  weeklyPot: number;
  currentWeek: number | null;
  defaultWeek: number;
}

export interface ArenaRow {
  rank: number;
  wallet: string;
  portfolio: string;
  notional: number;
  points: number;
  streak: number;
  streakMultiplier: number;
  /** Liquidated as a victim this season; weekly points still count. */
  disqualified: boolean;
  breakdown: { taker: number; maker: number; streakBonus: number; refereeBonus: number; referralShare: number };
}

/** The indexer answers a viewer without a weekly row with a null rank. */
export type ArenaViewer =
  | ArenaRow
  | { wallet: string; rank: null; disqualified?: boolean; points?: number; breakdown?: { referralShare: number } };

export interface ArenaStandings {
  week: number;
  start: number;
  end: number;
  phase: 'upcoming' | 'active' | 'closed';
  scoring: 'official' | 'preview';
  coverage: {
    status: 'verified' | 'recoverable' | 'incomplete';
    reason: string | null;
    throughBlockTime: number | null;
  };
  freshness: { status: 'fresh' | 'stale' };
  allocatedPoints: number | null;
  rows: ArenaRow[];
  viewer: ArenaViewer | null;
}

export type ArenaSeasonResponse = { season: ArenaSeasonInfo | null };

export const hasWeeklyRank = (viewer: ArenaViewer | null): viewer is ArenaRow => viewer?.rank != null;

export const LEADER_LIMIT = 10;

async function getJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${config.indexerUrl}${path}`, { signal });
  if (!response.ok) throw new Error(`Indexer ${response.status}`);
  return (await response.json()) as T;
}

export const fetchArenaSeason = (signal: AbortSignal) => getJson<ArenaSeasonResponse>('/api/arena/season', signal);

export function fetchArenaWeek(week: number, viewer: string | null, signal: AbortSignal) {
  const query = new URLSearchParams({ scope: 'week', week: String(week), limit: String(LEADER_LIMIT) });
  if (viewer) query.set('viewer', viewer);
  return getJson<ArenaStandings>(`/api/arena/leaderboard?${query}`, signal);
}

export interface SeasonRow {
  rank: number | null;
  wallet: string;
  portfolio: string;
  status: 'ranked' | 'disqualified' | 'unavailable';
  reason: 'opening-inventory' | 'opening-price' | 'takeover' | null;
  arenaScore: number | null;
  seasonPnl: number | null;
  notional: number;
  points: number;
  streak: number;
  streakMultiplier: number;
}

/** A viewer the season board does not rank: unranked wallets carry only a status. */
export type SeasonViewer = SeasonRow | { wallet: string; rank: null; status: 'unranked' };

export interface SeasonStandings {
  scope: 'season';
  phase: 'upcoming' | 'active' | 'closed';
  scoring: 'official' | 'preview';
  coverage: ArenaStandings['coverage'];
  freshness: ArenaStandings['freshness'];
  valuation: { price: number; blockTime: number; label: string } | null;
  rows: (SeasonRow & { rank: number })[];
  viewer: SeasonViewer | null;
}

export const hasSeasonRank = (viewer: SeasonViewer | null): viewer is SeasonRow & { rank: number } => viewer?.rank != null;

export function fetchArenaSeasonStandings(viewer: string | null, signal: AbortSignal) {
  const query = new URLSearchParams({ scope: 'season', limit: String(LEADER_LIMIT) });
  if (viewer) query.set('viewer', viewer);
  return getJson<SeasonStandings>(`/api/arena/leaderboard?${query}`, signal);
}

export interface TraderBreakdown { taker: number; maker: number; streakBonus: number; refereeBonus: number; referralShare: number }

export interface TraderProfile {
  wallet: string;
  portfolio: string | null;
  disqualified: boolean;
  season: {
    status: 'ranked' | 'unranked' | 'disqualified' | 'unavailable' | 'provisional';
    reason: string | null;
    rank: number | null;
  };
  referral: { count: number; points: number; referees: { wallet: string; points: number }[]; referredBy: string | null };
  streak: number;
  streakMultiplier: number;
  breakdown: TraderBreakdown;
  points: number;
  weeks: { week: number; points: number; rank: number | null; notional: number; breakdown: TraderBreakdown }[];
  fills: {
    orderId: string; batchId: string; week: number; role: 'taker' | 'maker'; price: number; qty: number;
    notional: number; blockTime: number; signature: string;
  }[];
  freshness: { status: 'fresh' | 'stale' };
}

export const fetchArenaTrader = (wallet: string, signal: AbortSignal) =>
  getJson<TraderProfile>(`/api/arena/traders/${wallet}`, signal);

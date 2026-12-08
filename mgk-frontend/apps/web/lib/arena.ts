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
  breakdown: { taker: number; maker: number; streakBonus: number; refereeBonus: number; referralShare: number };
}

/** The indexer answers a viewer without a weekly row with a null rank. */
export type ArenaViewer =
  | ArenaRow
  | { wallet: string; rank: null; points?: number; breakdown?: { referralShare: number } };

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

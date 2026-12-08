import bs58 from 'bs58';
import type { VerifiedFill } from '../fillHistory.js';

const DAY = 86_400;
export const WEEK = 7 * DAY;
const RAW_NOTIONAL_PER_USD = 1e12;
const MULTIPLIER_SCALE = 10;
const MAKER_WEIGHT = 15n;
const TAKER_WEIGHT = 10n;
const BASE_MULTIPLIER = 10;
const MAX_MULTIPLIER = 15;
const REFERRER_SHARE = 0.1;
const REFEREE_BONUS = 0.05;
const BONUS_THRESHOLD = 1_000n * BigInt(RAW_NOTIONAL_PER_USD);

export interface ArenaSeason {
  start: number;
  weeks: number;
  weeklyPot: number;
  protocolMaker: string;
}

export interface ReferralWeek {
  referrer: string;
  points: number;
  referees: { wallet: string; points: number }[];
}

export interface WeeklyRow {
  rank: number;
  wallet: string;
  portfolio: string;
  notional: number;
  points: number;
  potSharePoints: number;
  streak: number;
  streakMultiplier: number;
  breakdown: {
    taker: number;
    maker: number;
    streakBonus: number;
    refereeBonus: number;
    referralShare: number;
  };
}

/** A streak stays alive through the day after the last fill, since today is not over yet. */
const ALIVE_IDLE_DAYS = 1;

type Streak = { lastDay: number; days: number; multiplier: number };
type TraderWeek = Streak & {
  wallet: string;
  portfolio: string;
  taker: bigint;
  maker: bigint;
  bonus: bigint;
  notional: bigint;
};

const rawPoints = ({ taker, maker, bonus }: TraderWeek) => taker + maker + bonus;

export function scoreWeekly(
  config: ArenaSeason,
  fills: readonly VerifiedFill[],
  portfolioCreations: readonly { portfolio: string; wallet: string }[],
  throughTime: number,
  referrals: readonly { wallet: string; referrer: string }[] = [],
) {
  const referrerOf = new Map(referrals.map(({ wallet, referrer }) => [wallet, referrer]));
  const seasonNotional = new Map<string, bigint>();
  const bonusWeek = new Map<string, number>();
  const owners = new Map(portfolioCreations.map(({ portfolio, wallet }) => [portfolio, wallet]));
  const end = config.start + config.weeks * WEEK;
  const streaks = new Map<string, Streak>();
  const weeks = Array.from({ length: config.weeks }, () => ({
    traders: new Map<string, TraderWeek>(),
    unmatchedPortfolios: new Set<string>(),
  }));

  const eligibleFills = fills
    .filter(({ block_time }) => block_time >= config.start && block_time < end && block_time <= throughTime)
    .sort((a, b) => a.block_time - b.block_time);
  for (const fill of eligibleFills) {
    const portfolio = bs58.encode(fill.taker_pubkey);
    if (portfolio === config.protocolMaker) continue;
    const week = weeks[Math.floor((fill.block_time - config.start) / WEEK)]!;
    const wallet = owners.get(portfolio);
    if (!wallet) {
      week.unmatchedPortfolios.add(portfolio);
      continue;
    }

    const day = Math.floor(fill.block_time / DAY);
    let streak = streaks.get(wallet);
    if (!streak) {
      streak = { lastDay: day, days: 1, multiplier: BASE_MULTIPLIER };
    } else if (day !== streak.lastDay) {
      const missed = day - streak.lastDay - 1;
      streak = {
        lastDay: day,
        days: missed === 0 ? streak.days + 1 : 1,
        multiplier: Math.min(MAX_MULTIPLIER, Math.max(BASE_MULTIPLIER, streak.multiplier - missed) + 1),
      };
    }
    streaks.set(wallet, streak);

    const notional = BigInt(fill.price) * BigInt(fill.qty);
    const maker = fill.is_maker !== 0;
    const weighted = notional * (maker ? MAKER_WEIGHT : TAKER_WEIGHT);
    const trader = week.traders.get(wallet) ?? { wallet, portfolio, ...streak, taker: 0n, maker: 0n, bonus: 0n, notional: 0n };
    if (maker) trader.maker += weighted * BigInt(MULTIPLIER_SCALE);
    else trader.taker += weighted * BigInt(MULTIPLIER_SCALE);
    trader.bonus += weighted * BigInt(streak.multiplier - BASE_MULTIPLIER);
    trader.notional += notional;
    const crossed = (seasonNotional.get(wallet) ?? 0n) + notional;
    seasonNotional.set(wallet, crossed);
    if (crossed >= BONUS_THRESHOLD && !bonusWeek.has(wallet)) bonusWeek.set(wallet, weeks.indexOf(week));
    Object.assign(trader, streak);
    week.traders.set(wallet, trader);
  }

  // Streaks as of now, clamped to the season end, whichever week the trader last filled in.
  const nowDay = Math.floor(Math.min(throughTime, end - 1) / DAY);
  const current = new Map([...streaks].map(([wallet, { lastDay, days, multiplier }]) => [wallet, {
    streak: nowDay - lastDay <= ALIVE_IDLE_DAYS ? days : 0,
    streakMultiplier: Math.max(BASE_MULTIPLIER, multiplier - (nowDay - lastDay)) / MULTIPLIER_SCALE,
  }]));

  const result = weeks.map(({ traders, unmatchedPortfolios }, index) => {
    const week = index + 1;
    const end = config.start + week * WEEK;
    const asOfDay = Math.floor(Math.min(throughTime, end - 1) / DAY);
    const ranked = [...traders.values()].sort((a, b) => {
      const difference = rawPoints(b) - rawPoints(a);
      if (difference !== 0n) return difference > 0n ? 1 : -1;
      return a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0;
    });
    const total = ranked.reduce((sum, row) => sum + rawPoints(row), 0n);
    const potShare = (value: bigint) => total === 0n ? 0 : Number(value) / Number(total) * config.weeklyPot;
    const referralTotals = new Map<string, ReferralWeek>();
    const bonuses = new Map<string, number>();
    for (const row of ranked) {
      const referrer = referrerOf.get(row.wallet);
      if (!referrer) continue;
      const pot = potShare(rawPoints(row));
      if (index >= (bonusWeek.get(row.wallet) ?? Infinity)) bonuses.set(row.wallet, pot * REFEREE_BONUS);
      // The share is taken from pot-share points only, so the referee bonus never stacks.
      const entry = referralTotals.get(referrer) ?? { referrer, points: 0, referees: [] };
      entry.points += pot * REFERRER_SHARE;
      entry.referees.push({ wallet: row.wallet, points: pot * REFERRER_SHARE });
      referralTotals.set(referrer, entry);
    }
    const rows: WeeklyRow[] = ranked.map(row => {
      const idleDays = asOfDay - row.lastDay;
      const potSharePoints = potShare(rawPoints(row));
      const refereeBonus = bonuses.get(row.wallet) ?? 0;
      const referralShare = referralTotals.get(row.wallet)?.points ?? 0;
      return {
        rank: 0,
        wallet: row.wallet,
        portfolio: row.portfolio,
        notional: Number(row.notional) / RAW_NOTIONAL_PER_USD,
        points: potSharePoints + refereeBonus + referralShare,
        potSharePoints,
        streak: idleDays <= ALIVE_IDLE_DAYS ? row.days : 0,
        streakMultiplier: Math.max(BASE_MULTIPLIER, row.multiplier - idleDays) / MULTIPLIER_SCALE,
        breakdown: {
          taker: potShare(row.taker),
          maker: potShare(row.maker),
          streakBonus: potShare(row.bonus),
          refereeBonus,
          referralShare,
        },
      };
    }).sort((a, b) => b.points - a.points || (a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0))
      .map((row, i) => ({ ...row, rank: i + 1 }));
    return { week, start: end - WEEK, end, allocatedPoints: total === 0n ? 0 : config.weeklyPot, rows,
      referrals: [...referralTotals.values()],
      unmatchedPortfolios: [...unmatchedPortfolios].sort() };
  });
  return Object.assign(result, { currentStreaks: current });
}

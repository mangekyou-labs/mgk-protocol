import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { loadArenaSeason } from '../config.js';
import type { VerifiedFill } from '../fillHistory.js';
import { scoreWeekly } from './weekly.js';

const addresses = [1, 2, 3, 4, 5, 6].map(n => new PublicKey(new Uint8Array(32).fill(n)));
const [maker, ari, beau, ariWallet, beauWallet, unknown] = addresses.map(key => key.toBase58()) as [string, string, string, string, string, string];
const start = Date.parse('2026-12-07T00:00:00Z') / 1000;
const day = 86_400;
const config = { start, weeks: 3, weeklyPot: 1_000, protocolMaker: maker };
const creators = [{ portfolio: ari, wallet: ariWallet }, { portfolio: beau, wallet: beauWallet }];

function fill(portfolio: string, block_time: number, qty = 1, is_maker = 0): VerifiedFill {
  return {
    slot: 500 + block_time - start, batch_id: 1, fill_index: 0, instrument_id: 0,
    taker_side: 0, price: 100_000_000, qty: qty * 1_000_000,
    taker_pubkey: new PublicKey(portfolio).toBuffer(), maker_pubkey: new PublicKey(portfolio).toBuffer(),
    tx_signature: Buffer.alloc(0), is_maker, order_id: '1', block_time, tx_position: null, ix_position: null,
  };
}

describe('weekly Arena standings', () => {
  it('validates season configuration and identifies the protocol maker from the manifest', () => {
    expect(loadArenaSeason(maker, {})).toBeNull();
    expect(loadArenaSeason(maker, { ARENA_SEASON_START: '2026-12-07T00:00:00Z', ARENA_SEASON_WEEKS: '3' }))
      .toEqual({ ...config, weeklyPot: 1_000_000 });
    for (const input of [
      { ARENA_SEASON_START: '2026-12-08T00:00:00Z' },
      { ARENA_SEASON_START: '2026-12-07T00:00:01Z' },
      { ARENA_SEASON_START: '2026-12-07T00:00:00' },
      { ARENA_SEASON_START: '2026-12-07T00:00:00Z', ARENA_SEASON_WEEKS: '1.5' },
      { ARENA_SEASON_START: '2026-12-07T00:00:00Z', ARENA_WEEKLY_POT: '0' },
    ]) {
      expect(() => loadArenaSeason(maker, { ARENA_SEASON_WEEKS: '3', ...input })).toThrow();
    }
  });

  it('uses one multiplier per day and carries it across weeks while excluding the protocol maker per fill', () => {
    const sunday = start + 6 * day;
    const monday = sunday + day;
    const result = scoreWeekly(config, [
      fill(ari, sunday - day), fill(ari, sunday), fill(ari, sunday + 1),
      fill(ari, monday), fill(maker, monday, 1_000, 1), fill(beau, monday, 1, 1),
      fill(unknown, monday), fill(ari, start + 21 * day),
    ], creators, start + 21 * day);

    expect(result[0]?.rows[0]?.breakdown).toMatchObject({ taker: 937.5, streakBonus: 62.5 });
    expect(result[1]).toMatchObject({ unmatchedPortfolios: [unknown], allocatedPoints: 1_000 });
    expect(result[1]?.rows.map(row => row.wallet)).toEqual([beauWallet, ariWallet]);
    expect(result[1]?.rows[1]?.points).toBeCloseTo(444.444444, 6);
    expect(result[1]?.rows[1]?.breakdown.streakBonus).toBeCloseTo(74.074074, 6);
    expect(result[2]).toMatchObject({ rows: [], allocatedPoints: 0 });
  });

  it('decays after missed days, applies the cap, and breaks ties by ascending wallet address', () => {
    const fills = [0, 1, 2, 3, 4, 5, 6, 10].flatMap(n => [
      fill(beau, start + n * day), fill(ari, start + n * day),
    ]);
    const result = scoreWeekly(config, fills, creators, start + 10 * day);
    expect(result[0]?.rows[0]?.breakdown.streakBonus).toBeCloseTo(111.111111, 6);
    expect(result[1]?.rows.map(row => [row.rank, row.wallet])).toEqual(
      [ariWallet, beauWallet].sort().map((wallet, i) => [i + 1, wallet]),
    );
    expect(result[1]?.rows[0]).toMatchObject({ streak: 1, streakMultiplier: 1.3, points: 500 });
  });
});

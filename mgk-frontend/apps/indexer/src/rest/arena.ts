import type { FastifyInstance } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { readArenaFreshness, readArenaSeason, readWeeklyStandings } from '../arena/standings.js';
import type { ArenaSeason } from '../arena/weekly.js';
import type { Store } from '../store.js';
import type { SyncerRuntimeHealth } from '../syncer.js';

interface ArenaOptions {
  store: Store;
  season: ArenaSeason | null;
  getRuntimeHealth: () => SyncerRuntimeHealth;
  now?: () => number;
}

export async function arenaRoutes(app: FastifyInstance, { store, season, getRuntimeHealth, now = Date.now }: ArenaOptions) {
  app.get('/api/arena/season', async () => {
    const nowMs = now();
    return {
      scoring: 'preview',
      season: season ? readArenaSeason(season, nowMs) : null,
      freshness: readArenaFreshness(getRuntimeHealth(), nowMs),
    };
  });

  app.get<{ Querystring: { scope?: string; week?: string; limit?: string; viewer?: string } }>(
    '/api/arena/leaderboard', async (request, reply) => {
      if (!season) return reply.code(404).send({ error: 'No Arena season scheduled' });
      const { scope = 'week', viewer, ...query } = request.query;
      const nowMs = now();
      const { defaultWeek } = readArenaSeason(season, nowMs);
      const week = query.week === undefined ? defaultWeek : Number(query.week);
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      if (scope !== 'week' || !Number.isInteger(week) || week < 1 || week > season.weeks ||
          !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return reply.code(400).send({ error: 'Expected week scope, a configured week and a limit from 1 to 100' });
      }
      if (viewer !== undefined) {
        try {
          if (!viewer || new PublicKey(viewer).toBase58() !== viewer) throw new Error('Invalid address');
        } catch {
          return reply.code(400).send({ error: 'Invalid viewer wallet' });
        }
      }
      const runtime = getRuntimeHealth();
      const { rows, ...standings } = readWeeklyStandings(store, season, week, runtime, nowMs);
      return {
        ...standings,
        scope,
        scoring: 'preview',
        freshness: readArenaFreshness(runtime, nowMs),
        rows: rows.slice(0, limit),
        viewer: viewer ? rows.find(row => row.wallet === viewer) ?? { wallet: viewer, rank: null } : null,
      };
    },
  );
}

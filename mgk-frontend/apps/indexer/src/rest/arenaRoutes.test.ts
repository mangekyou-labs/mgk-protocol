import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createStore } from '../store.js';
import { registerArenaRoutes } from './arenaRoutes.js';

const getRuntimeHealth = () => ({}) as never;

async function get(season: Parameters<typeof registerArenaRoutes>[1]['season']) {
  const app = Fastify();
  const store = createStore();
  try {
    await registerArenaRoutes(app, { store, season, getRuntimeHealth });
    return await app.inject('/api/arena/pilot');
  } finally {
    await app.close();
    store.close();
  }
}

describe('registerArenaRoutes', () => {
  it('serves the pilot report as incomplete when no season is configured', async () => {
    const res = await get(null);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ season: null, coverage: { status: 'incomplete' } });
  });

  it('serves the pilot report for a configured season', async () => {
    const res = await get({ start: 1_700_000_000 - (1_700_000_000 % 604_800), weeks: 4, weeklyPot: 1, protocolMaker: 'maker' });
    expect(res.statusCode).toBe(200);
    expect(res.json().season).not.toBeNull();
  });

  it('serves receipt routes alongside the other Arena routes', async () => {
    const app = Fastify();
    const store = createStore();
    try {
      await registerArenaRoutes(app, { store, season: null, getRuntimeHealth });
      const res = await app.inject('/api/arena/receipts/fill?wallet=bad&market=0&batch=1&signature=s&index=0');
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
      store.close();
    }
  });
});

import Fastify from 'fastify';
import { Keypair, PublicKey } from '@solana/web3.js';
import { expect, it } from 'vitest';
import { userFillsRoutes } from './routes.js';
import { createStore } from '../store.js';

// The web app polls this route every few seconds per open tab. Its handler runs
// synchronously on the event loop, so its cost must not grow with total market
// history: on 2026-12-09 a 14 s response starved /api/healthz and Render restarted
// the instance.
it("serves a trader's fills without scanning every other trader's history", async () => {
  const store = createStore();
  const app = Fastify();
  await userFillsRoutes(app, store);
  const trader = Keypair.generate().publicKey.toBuffer();
  const others = Array.from({ length: 50 }, () => Keypair.generate().publicKey.toBuffer());
  const insert = store.db.prepare(`
    INSERT INTO fills (slot, batch_id, instrument_id, taker_side, price, qty, taker_pubkey, maker_pubkey,
      tx_signature, is_maker, fill_index, order_id, block_time, tx_position, ix_position)
    VALUES (?, ?, 0, 0, 100, 1, ?, ?, ?, 0, 0, ?, ?, 0, 0)`);
  store.db.transaction(() => {
    for (let i = 0; i < 300_000; i++) {
      const taker = i % 1000 === 0 ? trader : others[i % others.length]!;
      insert.run(i, i, taker, others[(i + 1) % others.length]!, Buffer.from(`sig-${i}`), String(i), 1_796_000_000 + i);
    }
  })();
  try {
    const url = `/api/users/${new PublicKey(trader).toBase58()}/fills?instrumentId=0&limit=200`;
    await app.inject(url); // first request compiles statements and builds any in-memory index
    const started = performance.now();
    const res = await app.inject(url);
    const elapsed = performance.now() - started;
    expect(res.statusCode).toBe(200);
    expect(res.json().fills).toHaveLength(200);
    expect(res.json().fills[0].placement).toEqual({ status: 'unverified' });
    expect(elapsed).toBeLessThan(400);
  } finally {
    await app.close();
    store.close();
  }
}, 60_000);

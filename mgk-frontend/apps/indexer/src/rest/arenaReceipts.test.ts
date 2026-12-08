import Fastify from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore, type Store } from '../store.js';
import { arenaReceiptRoutes } from './arenaReceipts.js';
import { userFillsRoutes } from './routes.js';

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
const [ariPortfolio, beauPortfolio, ari, beau] = [2, 3, 12, 13].map(key) as [PublicKey, PublicKey, PublicKey, PublicKey];
const usd = (n: number) => BigInt(Math.round(n * 1e6));
const T0 = 1_800_000_000;

let store: Store;
let app: ReturnType<typeof Fastify>;
let orderId = 0;

interface Fill { portfolio: PublicKey; side: 'buy' | 'sell'; role: 'taker' | 'maker'; price: number; qty: number }

/** One settlement: its fills share a signature and batch, indexed from zero within the Result. */
function settle(slot: number, batchId: number, signature: string, blockTime: number, fills: Fill[]) {
  fills.forEach(({ portfolio, side, role, price, qty }, fillIndex) => {
    const auction = (side === 'buy') === (role === 'maker') ? 0 : 1;
    store.fillHistory.captureFill({
      slot, batchId: BigInt(batchId), instrumentId: 0, takerSide: auction === 0 ? 1 : 0, price: usd(price), qty: BigInt(Math.round(qty * 1000)),
      takerPubkey: portfolio.toBuffer(), makerPubkey: portfolio.toBuffer(), txSignature: signature,
      isMaker: role === 'maker', fillIndex, orderId: BigInt(++orderId), blockTime,
    });
  });
}

function create(portfolio: PublicKey, wallet: PublicKey, slot: number) {
  store.recordArenaAttribution({
    portfolioCreations: [{ wallet: wallet.toBase58(), portfolio: portfolio.toBase58(), slot, blockTime: T0 - 1000,
      signature: `init-${wallet.toBase58()}`, referrer: null }],
    liquidations: [],
  });
}

const fillUrl = (wallet: PublicKey, batch: number, signature: string, index: number, market = 0) =>
  `/api/arena/receipts/fill?wallet=${wallet.toBase58()}&market=${market}&batch=${batch}&signature=${signature}&index=${index}`;
const positionUrl = (wallet: PublicKey, batch: number, market = 0) =>
  `/api/arena/receipts/position?wallet=${wallet.toBase58()}&market=${market}&batch=${batch}`;

beforeEach(async () => {
  orderId = 0;
  store = createStore(':memory:');
  app = Fastify();
  await arenaReceiptRoutes(app, store);
  store.fillHistory.startCapture(100);
  store.recordAttributionCapture(100, 900);
  create(ariPortfolio, ari, 120);
  create(beauPortfolio, beau, 120);
});

afterEach(async () => {
  await app.close();
  store.close();
});

describe('fill receipts', () => {
  it('returns only snapshot-verifiable facts for the requested wallet', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: beauPortfolio, side: 'sell', role: 'maker', price: 99, qty: 1 },
      { portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 2.5 }]);
    const res = await app.inject(fillUrl(ari, 10, 'sigA', 1));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      kind: 'fill', wallet: ari.toBase58(), market: 0, batchId: 10, signature: 'sigA', fillIndex: 1,
      side: 'buy', role: 'taker', price: 100, qty: 2500, blockTime: T0,
    });
  });

  it('rejects a fill that belongs to another wallet', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: beauPortfolio, side: 'sell', role: 'maker', price: 99, qty: 1 }]);
    expect((await app.inject(fillUrl(ari, 10, 'sigA', 0))).statusCode).toBe(404);
    expect((await app.inject(fillUrl(beau, 10, 'sigA', 0))).statusCode).toBe(200);
  });

  it('resolves two settlements of one transaction with the same wallet and fill index to their own snapshots', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    settle(200, 11, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'sell', role: 'taker', price: 105, qty: 3 }]);
    const first = (await app.inject(fillUrl(ari, 10, 'sigA', 0))).json();
    const second = (await app.inject(fillUrl(ari, 11, 'sigA', 0))).json();
    expect(first).toMatchObject({ batchId: 10, side: 'buy', price: 100, qty: 1000 });
    expect(second).toMatchObject({ batchId: 11, side: 'sell', price: 105, qty: 3000 });
  });

  it('does not match a different settlement signature, market or an unverified legacy fill', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    store.db.prepare('UPDATE fills SET order_id = NULL').run();
    expect((await app.inject(fillUrl(ari, 10, 'sigA', 0))).statusCode).toBe(404);
    store.db.prepare("UPDATE fills SET order_id = '1'").run();
    expect((await app.inject(fillUrl(ari, 10, 'sigB', 0))).statusCode).toBe(404);
    expect((await app.inject(fillUrl(ari, 10, 'sigA', 0, 7))).statusCode).toBe(404);
    expect((await app.inject(fillUrl(ari, 10, 'sigA', 0))).statusCode).toBe(200);
  });

  it('is unchanged by later trades', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    const before = (await app.inject(fillUrl(ari, 10, 'sigA', 0))).body;
    settle(300, 20, 'sigB', T0 + 600, [{ portfolio: ariPortfolio, side: 'sell', role: 'taker', price: 140, qty: 1 }]);
    expect((await app.inject(fillUrl(ari, 10, 'sigA', 0))).body).toBe(before);
  });

  it('rejects malformed references', async () => {
    expect((await app.inject('/api/arena/receipts/fill?wallet=nope&market=0&batch=1&signature=s&index=0')).statusCode).toBe(400);
    expect((await app.inject(`/api/arena/receipts/fill?wallet=${ari.toBase58()}&market=0&batch=-1&signature=s&index=0`)).statusCode).toBe(400);
    expect((await app.inject(`/api/arena/receipts/fill?wallet=${ari.toBase58()}&market=0&batch=1&index=0`)).statusCode).toBe(400);
  });
});

describe('position receipts', () => {
  it('reports the position as of the settled batch with weighted entry, fixed against later trades', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    settle(210, 11, 'sigB', T0 + 10, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 120, qty: 1 }]);
    const res = await app.inject(positionUrl(ari, 11));
    expect(res.json()).toEqual({
      kind: 'position', wallet: ari.toBase58(), market: 0, batchId: 11, side: 'long', size: 2000, entryPrice: 110, blockTime: T0 + 10,
    });
    settle(220, 12, 'sigC', T0 + 20, [{ portfolio: ariPortfolio, side: 'sell', role: 'taker', price: 130, qty: 2 }]);
    expect((await app.inject(positionUrl(ari, 11))).json()).toMatchObject({ size: 2000, entryPrice: 110 });
    expect((await app.inject(positionUrl(ari, 12))).json()).toMatchObject({ side: 'flat', size: 0, entryPrice: null });
  });

  it('reports a short for a selling maker alongside the buying taker', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'sell', role: 'maker', price: 100, qty: 1 },
      { portfolio: beauPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    expect((await app.inject(positionUrl(ari, 10))).json()).toMatchObject({ side: 'short', size: 1000 });
    expect((await app.inject(positionUrl(beau, 10))).json()).toMatchObject({ side: 'long', size: 1000 });
  });

  it('hides a position that existing history cannot verify but keeps verified fill cards', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    store.fillHistory.recordGap({ batchId: '9', signature: 'lost', slot: 190, blockTime: T0 - 5, status: 'permanent' });
    expect((await app.inject(positionUrl(ari, 10))).statusCode).toBe(404);
    expect((await app.inject(fillUrl(ari, 10, 'sigA', 0))).statusCode).toBe(200);
  });

  it('hides a position after a liquidation moved its inventory, but not one from before it', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    store.recordArenaAttribution({ portfolioCreations: [], liquidations: [
      { victimPortfolio: ariPortfolio.toBase58(), recipientPortfolio: beauPortfolio.toBase58(), slot: 250, blockTime: T0 + 50,
        signature: 'liq', invocationIndex: 0 }] });
    settle(300, 20, 'sigB', T0 + 100, [{ portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    expect((await app.inject(positionUrl(ari, 10))).statusCode).toBe(200);
    expect((await app.inject(positionUrl(ari, 20))).statusCode).toBe(404);
  });

  it('hides the position of a portfolio created before capture began', async () => {
    create(key(4), key(14), 50);
    settle(200, 10, 'sigA', T0, [{ portfolio: key(4), side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    expect((await app.inject(positionUrl(key(14), 10))).statusCode).toBe(404);
  });

  it('404s for a batch the wallet never traded in before or an unknown batch', async () => {
    settle(200, 10, 'sigA', T0, [{ portfolio: beauPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    expect((await app.inject(positionUrl(ari, 10))).statusCode).toBe(404);
    expect((await app.inject(positionUrl(beau, 99))).statusCode).toBe(404);
  });
});

describe('fill listing', () => {
  it('exposes the result-local fill index a receipt reference needs', async () => {
    await userFillsRoutes(app, store);
    settle(200, 10, 'sigA', T0, [{ portfolio: beauPortfolio, side: 'sell', role: 'maker', price: 99, qty: 1 },
      { portfolio: ariPortfolio, side: 'buy', role: 'taker', price: 100, qty: 1 }]);
    const { fills } = (await app.inject(`/api/users/${ariPortfolio.toBase58()}/fills`)).json();
    expect(fills[0]).toMatchObject({ batch_id: 10, fill_index: 1 });
    expect(Buffer.from(fills[0].tx_signature, 'base64').toString()).toBe('sigA');
  });
});

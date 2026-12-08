import type { FastifyInstance, FastifyReply } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { FILL_UNIT } from '../arena/constants.js';
import type { Store } from '../store.js';

/** Prices are micro-USD; quantities stay in lots (1,000 lots = 1 SOL on the demo market). */

interface Row {
  batch_id: number;
  fill_index: number;
  taker_side: number;
  price: number;
  qty: number;
  is_maker: number;
  block_time: number;
  slot: number;
  tx_signature: Buffer;
}

const VERIFIED = 'order_id IS NOT NULL AND block_time IS NOT NULL';
const abs = (value: bigint) => (value < 0n ? -value : value);
const nonNegativeInt = (value: unknown) => typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : null;

/** Positive for a buy by the participant; a maker trades against the taker's side. */
const buys = (row: Row) => (row.is_maker !== 0 ? row.taker_side === 1 : row.taker_side === 0);

function isWallet(value: string | undefined): value is string {
  try { return !!value && new PublicKey(value).toBase58() === value; } catch { return false; }
}

/**
 * Immutable receipt snapshots. Every field is derived from retained, verified fills at or before
 * the pinned batch, so later trades, ranks and replays cannot change a receipt's facts.
 */
export async function arenaReceiptRoutes(app: FastifyInstance, store: Store) {
  const select = (where: string) => store.db.prepare(`
    SELECT batch_id, fill_index, taker_side, price, qty, is_maker, block_time, slot, tx_signature
    FROM fills WHERE ${VERIFIED} AND instrument_id = @market AND ${where} ORDER BY slot, id
  `);
  const oneFill = select('taker_pubkey = @portfolio AND batch_id = @batch AND fill_index = @index AND tx_signature = @signature');
  const history = select('taker_pubkey = @portfolio AND batch_id <= @batch');
  const batchTime = store.db.prepare(`
    SELECT MAX(slot) AS slot, MAX(block_time) AS blockTime FROM fills
    WHERE ${VERIFIED} AND instrument_id = ? AND batch_id = ?
  `);

  const portfolioOf = (wallet: string) =>
    store.getArenaAttribution().portfolioCreations.find(item => item.wallet === wallet);

  function parse(query: Record<string, string | undefined>, reply: FastifyReply) {
    const market = nonNegativeInt(query.market);
    const batch = nonNegativeInt(query.batch);
    if (!isWallet(query.wallet) || market === null || batch === null) {
      reply.code(400).send({ error: 'Expected a wallet, market and settled batch' });
      return null;
    }
    return { wallet: query.wallet, market, batch };
  }

  app.get<{ Querystring: Record<string, string | undefined> }>('/api/arena/receipts/fill', async (request, reply) => {
    const parsed = parse(request.query, reply);
    if (!parsed) return;
    const { signature } = request.query;
    const index = nonNegativeInt(request.query.index);
    if (!signature || signature.length > 120 || index === null) {
      return reply.code(400).send({ error: 'Expected a settlement signature and fill index' });
    }
    const creation = portfolioOf(parsed.wallet);
    const [fill] = creation ? oneFill.all({
      market: parsed.market, batch: parsed.batch, index, signature: Buffer.from(signature),
      portfolio: Buffer.from(bs58.decode(creation.portfolio)),
    }) as Row[] : [];
    if (!fill) return reply.code(404).send({ error: 'No verified fill for this wallet' });
    return {
      kind: 'fill', wallet: parsed.wallet, market: parsed.market, batchId: fill.batch_id, signature, fillIndex: fill.fill_index,
      side: buys(fill) ? 'buy' : 'sell', role: fill.is_maker ? 'maker' : 'taker',
      price: fill.price / FILL_UNIT, qty: fill.qty, blockTime: fill.block_time,
    };
  });

  app.get<{ Querystring: Record<string, string | undefined> }>('/api/arena/receipts/position', async (request, reply) => {
    const parsed = parse(request.query, reply);
    if (!parsed) return;
    const unavailable = () => reply.code(404).send({ error: 'No verifiable position snapshot' });
    const creation = portfolioOf(parsed.wallet);
    const found = batchTime.get(parsed.market, parsed.batch) as { slot: number | null; blockTime: number | null };
    if (!creation || found.slot === null || found.blockTime === null) return unavailable();
    const settled = { slot: found.slot, blockTime: found.blockTime };

    // Inventory is explained by fills alone only when capture covered the portfolio from
    // creation through the batch, with no missing settlement or liquidation in between.
    const { capturedFromSlot, gaps } = store.fillHistory.getCoverage();
    const attribution = store.getAttributionCapture();
    const covered = capturedFromSlot !== null && attribution !== null && creation.slot >= capturedFromSlot &&
      creation.slot >= attribution.capturedFromSlot && attribution.capturedThroughSlot >= settled.slot;
    const gapped = gaps.some(gap => gap.slot <= settled.slot);
    const liquidated = store.getArenaAttribution().liquidations.some(event => event.slot <= settled.slot &&
      (event.victimPortfolio === creation.portfolio || event.recipientPortfolio === creation.portfolio));
    if (!covered || gapped || liquidated) return unavailable();

    const fills = history.all({ market: parsed.market, batch: parsed.batch, portfolio: Buffer.from(bs58.decode(creation.portfolio)) }) as Row[];
    if (fills.length === 0) return unavailable();

    let qty = 0n;
    let cost = 0n;
    for (const fill of fills) {
      const signed = buys(fill) ? BigInt(fill.qty) : -BigInt(fill.qty);
      const price = BigInt(fill.price);
      if (qty === 0n || qty > 0n === signed > 0n) {
        cost += abs(signed) * price;
        qty += signed;
        continue;
      }
      const held = abs(qty);
      const closed = abs(signed) < held ? abs(signed) : held;
      cost -= cost * closed / held;
      qty += signed;
      if (abs(signed) > held) cost = (abs(signed) - held) * price;
    }
    return {
      kind: 'position', wallet: parsed.wallet, market: parsed.market, batchId: parsed.batch,
      side: qty === 0n ? 'flat' : qty > 0n ? 'long' : 'short',
      size: Number(abs(qty)),
      entryPrice: qty === 0n ? null : Number(cost / abs(qty)) / FILL_UNIT,
      blockTime: settled.blockTime,
    };
  });
}

import Fastify from 'fastify';
import bs58 from 'bs58';
import { Message, PublicKey, type Connection, type VersionedTransactionResponse } from '@solana/web3.js';
import { expect, it } from 'vitest';
import { userFillsRoutes } from './rest/routes.js';
import { createStore } from './store.js';
import { syncHistory } from './syncer.js';
import fixture from './test-fixtures/arena-pilot-litesvm.json' with { type: 'json' };

// Transactions, logs and accounts come from the real SBF programs on LiteSVM.
// Regenerate: MGK_PILOT_FIXTURE=<path> cargo test -p mgk-perps-core --test failure_modes
// (see arena_pilot_transaction_fixtures).

type Captured = typeof fixture.settlement;

function response(captured: Captured): VersionedTransactionResponse {
  const message = new Message({ ...captured.message,
    instructions: captured.message.instructions.map(ix => ({ ...ix, data: bs58.encode(ix.data) })) });
  return { slot: captured.slot, blockTime: captured.blockTime, transaction: { message, signatures: [captured.signature] },
    meta: { err: null, fee: 0, preBalances: [], postBalances: [], logMessages: captured.logMessages,
      innerInstructions: captured.innerInstructions.map(group => ({ ...group,
        instructions: group.instructions.map(ix => ({ ...ix, data: bs58.encode(ix.data) })) })),
      loadedAddresses: { writable: [], readonly: [] } } } as unknown as VersionedTransactionResponse;
}

const core = new PublicKey(fixture.coreProgram);
const matcher = new PublicKey(fixture.matcherProgram);
const [seller, buyer] = fixture.posts as [typeof fixture.posts[number], typeof fixture.posts[number]];
const ledger = [...fixture.posts.map(post => response(post.transaction)), response(fixture.settlement)];
const accounts = new Map(fixture.accounts.map(account => [account.address, {
  owner: new PublicKey(account.owner), data: Buffer.from(account.dataHex, 'hex'), lamports: 0, executable: false,
}]));

const connection = {
  getSignaturesForAddress: async (_key: PublicKey, options: { before?: string }) => options.before ? [] :
    [...ledger].reverse().map(tx => ({ signature: tx.transaction.signatures[0]!, slot: tx.slot, err: null })),
  getTransaction: async (signature: string) => ledger.find(tx => tx.transaction.signatures[0] === signature),
  getAccountInfo: async (key: PublicKey) => accounts.get(key.toBase58()) ?? null,
  getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(key => accounts.get(key.toBase58()) ?? null),
} as unknown as Connection;

async function replay() {
  const store = createStore();
  const app = Fastify();
  await userFillsRoutes(app, store);
  const result = await syncHistory({ connection, store, corePk: core, matcherPk: matcher, cursorSlot: -1, confirmedSlot: 200 });
  expect(result.success, String(result.error)).toBe(true);
  return { store, app };
}

it('captures the book allocation from real PostOrder logs and the order IDs from the real Results account', async () => {
  const { store, app } = await replay();
  try {
    // The Market harness seeds its book directly, so no book-creation checkpoint exists and linkage stays unverified.
    expect(store.pilot.events()).toMatchObject([seller, buyer].map(post => ({
      kind: 'allocation', signature: post.transaction.signature, wallet: post.wallet, portfolio: post.portfolio,
      book: fixture.book, market: fixture.registry, acceptanceIndex: 1,
    })));
    const [sellerFill] = (await app.inject(`/api/users/${seller.wallet}/fills`)).json().fills;
    expect(sellerFill).toMatchObject({ role: 'maker', batch_id: 0, order_id: '0', price: 100_000_000, qty: 10 });
    const [buyerFill] = (await app.inject(`/api/users/${buyer.wallet}/fills`)).json().fills;
    expect(buyerFill).toMatchObject({ role: 'taker', order_id: '1', price: 100_000_000, qty: 10 });
  } finally { await app.close(); store.close(); }
});

it('stores the settlement transaction position and a block time from the captured transaction', async () => {
  const { store, app } = await replay();
  try {
    const rows = store.db.prepare('SELECT fill_index, block_time, tx_position, ix_position FROM fills ORDER BY fill_index').all();
    expect(rows).toEqual([0, 1].map(fill_index => ({ fill_index, block_time: fixture.settlement.blockTime, tx_position: 0, ix_position: 0 })));
  } finally { await app.close(); store.close(); }
});

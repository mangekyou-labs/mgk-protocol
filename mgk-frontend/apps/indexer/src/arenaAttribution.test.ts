import { describe, expect, it, vi } from 'vitest';
import { Keypair, Message, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, type Connection, type VersionedTransactionResponse } from '@solana/web3.js';
import * as sdk from '@mgk/sdk';
import bs58 from 'bs58';
import liquidationFixture from './test-fixtures/liquidation-litesvm.json' with { type: 'json' };
import { createStore } from './store.js';
import { syncHistory } from './syncer.js';

const core = PublicKey.unique();
const matcher = PublicKey.unique();
const marketSeed = PublicKey.unique().toBase58();
const memoProgram = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const blockTime = 1_800_000_000;

function createPortfolio(owner: PublicKey, payer: PublicKey, options: {
  standard?: boolean; seed?: string; portfolio?: PublicKey; deprecated?: boolean;
} = {}) {
  const seed = options.seed ?? marketSeed;
  const [derived, bump] = sdk.derivePortfolioPda(owner, core, { marketSeed: seed });
  const portfolio = options.portfolio ?? derived;
  const wallet = { pubkey: payer, isSigner: true, isWritable: true };
  const account = { pubkey: portfolio, isSigner: false, isWritable: true };
  return new TransactionInstruction({ programId: core,
    keys: options.standard ? [account, wallet] : [wallet, account, { pubkey: PublicKey.default, isSigner: false, isWritable: false }],
    data: Buffer.from(options.deprecated ? sdk.encodeInstruction('core', 'CreatePortfolio', { bump }, seed)
      : options.standard ? sdk.encodeInstruction('core', 'InitPortfolio', { user: owner.toBytes(), bump }, seed)
        : sdk.encodeInstruction('core', 'InitPortfolioForUser', { user: owner.toBytes() }, seed)),
  });
}

function memo(payload: string, signer?: PublicKey) {
  return new TransactionInstruction({ programId: memoProgram, data: Buffer.from(payload),
    keys: signer ? [{ pubkey: signer, isSigner: true, isWritable: false }] : [],
  });
}

function signedTransaction(slot: number, signers: Keypair[], instructions: TransactionInstruction[], options: {
  err?: NonNullable<VersionedTransactionResponse['meta']>['err']; initializationLog?: string;
} = {}): VersionedTransactionResponse {
  const message = new TransactionMessage({ payerKey: signers[0]!.publicKey,
    recentBlockhash: PublicKey.unique().toBase58(), instructions }).compileToLegacyMessage();
  const transaction = new VersionedTransaction(message);
  transaction.sign(signers);
  return { slot, blockTime, transaction: { message, signatures: transaction.signatures.map(sig => bs58.encode(sig)) },
    meta: { err: options.err ?? null, fee: 0, preBalances: [], postBalances: [], innerInstructions: [],
      logMessages: instructions.flatMap(ix => [
        `Program ${ix.programId} invoke [1]`,
        ...(ix.programId.equals(core) ? [options.initializationLog ?? 'Program log: Portfolio initialized'] : []),
        `Program ${ix.programId} success`,
      ]),
    },
  };
}

function replayOf(store: ReturnType<typeof createStore>, ledger: VersionedTransactionResponse[], selectedSeed: string | null = marketSeed, coreProgram = core) {
  const getAccountInfo = vi.fn().mockRejectedValue(new Error('Attribution must use the transaction alone'));
  const getTransaction = vi.fn(async (signature: string) => ledger.find(tx => tx.transaction.signatures[0] === signature));
  const connection = {
    getSignaturesForAddress: async (_key: PublicKey, options: { before?: string }) => options.before ? [] : [...ledger].reverse().map(tx => ({
      signature: tx.transaction.signatures[0]!, slot: tx.slot, err: tx.meta!.err,
    })),
    getFirstAvailableBlock: async () => 0,
    getAccountInfo, getTransaction,
  } as unknown as Connection;
  return { getAccountInfo, getTransaction,
    replay: () => syncHistory({ store, connection, corePk: coreProgram, matcherPk: matcher, marketSeed: selectedSeed,
      cursorSlot: 99, confirmedSlot: 150 }),
  };
}

it('attributes a keeper-funded portfolio to the owner encoded on chain', async () => {
  const owner = Keypair.generate().publicKey;
  const keeper = Keypair.generate();
  const creation = createPortfolio(owner, keeper.publicKey);
  const tx = signedTransaction(100, [keeper], [creation, memo(`mgk-ref:${PublicKey.unique()}`)]);
  const store = createStore();
  try {
    const { replay, getAccountInfo, getTransaction } = replayOf(store, [tx]);
    expect(await replay()).toMatchObject({ success: true });
    expect(store.getPortfolio.get(owner.toBase58())).toEqual({ portfolio_pubkey: creation.keys[1]!.pubkey.toBase58() });
    expect(store.getPortfolio.get(keeper.publicKey.toBase58())).toBeUndefined();
    expect(store.getArenaAttribution().referrals).toEqual([]);
    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(getAccountInfo).not.toHaveBeenCalled();
  } finally { store.close(); }
});

const deposit = (owner: PublicKey, portfolio: PublicKey) => new TransactionInstruction({
  programId: core,
  keys: [
    { pubkey: portfolio, isSigner: false, isWritable: true },
    { pubkey: owner, isSigner: true, isWritable: true },
    { pubkey: PublicKey.default, isSigner: false, isWritable: false },
    { pubkey: sdk.deriveVaultPda(core, { marketSeed })[0], isSigner: false, isWritable: true },
  ],
  data: Buffer.from(sdk.encodeInstruction('core', 'Deposit', { amount: 100_000_000n }, marketSeed)),
});

it.each([
  { init: 'InitPortfolio', standard: true, withDeposit: false },
  { init: 'InitPortfolio', standard: true, withDeposit: true },
  { init: 'InitPortfolioForUser', standard: false, withDeposit: false },
  { init: 'InitPortfolioForUser', standard: false, withDeposit: true },
])('records the first valid referral for $init with deposit=$withDeposit', async ({ standard, withDeposit }) => {
  const owner = Keypair.generate(), sponsor = Keypair.generate();
  const firstReferrer = PublicKey.unique().toBase58(), secondReferrer = PublicKey.unique().toBase58();
  const creation = createPortfolio(owner.publicKey, owner.publicKey, { standard });
  const portfolio = creation.keys[standard ? 0 : 1]!.pubkey;
  const tx = signedTransaction(100, [sponsor, owner], [
    memo('mgk-ref:invalid'), memo(`mgk-ref:${owner.publicKey}`), memo(`mgk-ref:${firstReferrer}\n`),
    creation, memo(`mgk-ref:${firstReferrer}`), memo(`mgk-ref:${secondReferrer}`),
    ...(withDeposit ? [deposit(owner.publicKey, portfolio)] : []),
  ]);
  const anotherTx = signedTransaction(101, [owner], [
    createPortfolio(owner.publicKey, owner.publicKey, { standard: true }), memo(`mgk-ref:${secondReferrer}`),
  ], { initializationLog: 'Program log: Portfolio already initialized for user' });
  const store = createStore();
  try {
    const { replay } = replayOf(store, [tx, anotherTx]);
    expect(await replay()).toMatchObject({ success: true });
    expect(await replay()).toMatchObject({ success: true });
    expect(store.getArenaAttribution()).toEqual({
      portfolioCreations: [{ wallet: owner.publicKey.toBase58(), portfolio: portfolio.toBase58(), slot: 100,
        signature: tx.transaction.signatures[0], blockTime }],
      referrals: [{ wallet: owner.publicKey.toBase58(), portfolio: portfolio.toBase58(), referrer: firstReferrer, slot: 100 }],
      liquidations: [],
    });
  } finally { store.close(); }
});

it('rejects referrals and ownership from failed, other-market, noncanonical, deprecated and no-op initializations', async () => {
  const referrer = PublicKey.unique();
  const unusual = [
    { creation: {}, tx: { err: { InstructionError: [0, 'InvalidArgument'] } } },
    { creation: { seed: PublicKey.unique().toBase58() }, tx: {} },
    { creation: { portfolio: PublicKey.unique() }, tx: {} },
    { creation: { deprecated: true, standard: true }, tx: {} },
    { creation: { standard: true }, tx: { initializationLog: 'Program log: Portfolio already initialized for user' } },
  ];
  const txs = unusual.map(({ creation, tx }, i) => {
    const owner = Keypair.generate();
    return signedTransaction(100 + i, [owner], [createPortfolio(owner.publicKey, owner.publicKey, creation), memo(`mgk-ref:${referrer}`)], tx);
  });
  const payer = Keypair.generate();
  txs.push(signedTransaction(110, [payer], [memo(`mgk-ref:${referrer}`)]));
  const store = createStore();
  try {
    expect(await replayOf(store, txs).replay()).toMatchObject({ success: true });
    expect(store.getArenaAttribution()).toEqual({ portfolioCreations: [], referrals: [], liquidations: [] });
  } finally { store.close(); }
});

it('keeps historic fills visible and flags incomplete wallet attribution until a matching creation is replayed', async () => {
  const owner = Keypair.generate();
  const creation = createPortfolio(owner.publicKey, owner.publicKey);
  const portfolio = creation.keys[1]!.pubkey;
  const store = createStore();
  try {
    store.insertFill.run([110, 42, 0, 0, 1_000_000, 1, portfolio.toBuffer(), portfolio.toBuffer(), Buffer.from('fill'), 0, 0]);
    expect(store.getLatestSlot.get([])).toEqual({ slot: 110 });
    expect(store.getWalletAttributionCoverage()).toEqual({ complete: false, unmatchedPortfolios: [portfolio.toBase58()] });
    expect(store.getWalletAttributionCoverage(0, 109)).toEqual({ complete: true, unmatchedPortfolios: [] });
    const tx = signedTransaction(100, [owner], [creation, memo(`mgk-ref:${owner.publicKey}`)]);
    expect(await replayOf(store, [tx]).replay()).toMatchObject({ success: true });
    expect(store.getArenaAttribution().referrals).toEqual([]);
    expect(store.getWalletAttributionCoverage()).toEqual({ complete: true, unmatchedPortfolios: [] });
    expect(store.getLatestSlot.get([])).toEqual({ slot: 110 });
  } finally { store.close(); }
});

type LiquidationOutcome = 'top-level' | 'nested' | 'failed' | 'rolled-back' | 'failed-transaction';

function liquidationTransaction(outcome: LiquidationOutcome) {
  const fixture = liquidationFixture;
  const innerInstructions: { index: number; instructions: { accounts: number[]; data: number[]; programIdIndex: number; stackHeight: number }[] }[] = fixture.innerInstructions;
  const message = new Message({ ...fixture.message,
    instructions: fixture.message.instructions.map(ix => ({ ...ix, data: bs58.encode(ix.data) })),
  });
  const liquidation = message.instructions[1]!;
  const coreProgram = message.accountKeys[liquidation.programIdIndex]!;
  const blockBudgetLogs = fixture.logMessages.slice(0, 2);
  const coreLogs = fixture.logMessages.slice(2);
  const meta: NonNullable<VersionedTransactionResponse['meta']> = {
    err: null, fee: 0, preBalances: [], postBalances: [], logMessages: [...fixture.logMessages],
    innerInstructions: innerInstructions.map(group => ({ ...group,
      instructions: group.instructions.map(ix => ({ ...ix, data: bs58.encode(ix.data) })),
    })),
  };
  if (outcome === 'failed-transaction') meta.err = { InstructionError: [2, 'InvalidArgument'] };
  if (outcome === 'nested' || outcome === 'rolled-back' || outcome === 'failed') {
    const wrapper = PublicKey.unique(), parent = PublicKey.unique();
    const wrapperIndex = message.accountKeys.push(wrapper) - 1;
    const parentIndex = message.accountKeys.push(parent) - 1;
    const parentInstruction = { programIdIndex: parentIndex, accounts: [], data: '' };
    const wrapperInstruction = { programIdIndex: wrapperIndex, accounts: [], data: '' };
    const isRollback = outcome === 'rolled-back';
    const depth = isRollback ? 3 : 2;
    message.instructions[1] = isRollback ? parentInstruction : wrapperInstruction;
    const nestedInstructions = [
      ...(isRollback ? [{ ...wrapperInstruction, stackHeight: 2 }] : []),
      { ...liquidation, stackHeight: depth },
      ...innerInstructions.flatMap(group => group.instructions.map(ix => ({ ...ix,
        data: bs58.encode(ix.data), stackHeight: ix.stackHeight + depth - 1,
      }))),
    ];
    meta.innerInstructions = [{ index: 1, instructions: nestedInstructions }];
    meta.logMessages = [
      ...blockBudgetLogs,
      ...(isRollback ? [`Program ${parent} invoke [1]`] : []),
      `Program ${wrapper} invoke [${depth - 1}]`,
      ...coreLogs.map(log => log.replace(/ invoke \[(\d+)\]$/, (_match, level) => ` invoke [${Number(level) + depth - 1}]`)),
      isRollback ? `Program ${wrapper} failed: custom program error: 0x1` : `Program ${wrapper} success`,
      ...(isRollback ? [`Program ${parent} success`] : []),
    ];
    if (outcome === 'failed') {
      const success = meta.logMessages.lastIndexOf(`Program ${coreProgram} success`);
      meta.logMessages[success] = `Program ${coreProgram} failed: custom program error: 0x1`;
    }
  }
  const tx: VersionedTransactionResponse = { slot: fixture.slot, blockTime: fixture.blockTime,
    transaction: { message, signatures: [fixture.signature] }, meta,
  };
  return { tx, coreProgram };
}

it.each([
  { outcome: 'top-level', expectedIndex: 1 },
  { outcome: 'nested', expectedIndex: 2 },
  { outcome: 'failed', expectedIndex: null },
  { outcome: 'rolled-back', expectedIndex: null },
  { outcome: 'failed-transaction', expectedIndex: null },
] as const)('replays $outcome liquidations from the LiteSVM instruction and logs', async ({ outcome, expectedIndex }) => {
  const store = createStore();
  try {
    const { tx, coreProgram } = liquidationTransaction(outcome);
    const { replay, getAccountInfo } = replayOf(store, [tx], null, coreProgram);
    expect(await replay()).toMatchObject({ success: true });
    expect(await replay()).toMatchObject({ success: true });
    expect(store.getArenaAttribution().liquidations).toEqual(expectedIndex === null ? [] : [{
      ...liquidationFixture.expected, signature: liquidationFixture.signature, slot: liquidationFixture.slot,
      blockTime: liquidationFixture.blockTime, invocationIndex: expectedIndex,
    }]);
    expect(getAccountInfo).not.toHaveBeenCalled();
  } finally { store.close(); }
});

it('records complete attribution capture only for the slots actually replayed after upgrade', async () => {
  const store = createStore();
  try {
    store.setSyncCursor(99);
    expect(store.getAttributionCapture()).toBeNull();
    expect(await replayOf(store, []).replay()).toMatchObject({ success: true });
    expect(store.getAttributionCapture()).toEqual({ capturedFromSlot: 100, capturedThroughSlot: 150 });
  } finally { store.close(); }
});

it('ignores a nested memo even when the portfolio owner signed the creation', async () => {
  const owner = Keypair.generate(), wrapper = PublicKey.unique();
  const creation = createPortfolio(owner.publicKey, owner.publicKey);
  const tx = signedTransaction(100, [owner], [creation, new TransactionInstruction({
    programId: wrapper, data: Buffer.alloc(0), keys: [{ pubkey: memoProgram, isSigner: false, isWritable: false }],
  })]);
  const innerMemo = { programIdIndex: tx.transaction.message.staticAccountKeys.findIndex(key => key.equals(memoProgram)),
    accounts: [], data: bs58.encode(Buffer.from(`mgk-ref:${PublicKey.unique()}`)), stackHeight: 2 };
  tx.meta!.innerInstructions = [{ index: 1, instructions: [innerMemo] }];
  tx.meta!.logMessages!.splice(-1, 0, `Program ${memoProgram} invoke [2]`, `Program ${memoProgram} success`);
  const store = createStore();
  try {
    expect(await replayOf(store, [tx]).replay()).toMatchObject({ success: true });
    expect(store.getArenaAttribution().portfolioCreations).toHaveLength(1);
    expect(store.getArenaAttribution().referrals).toEqual([]);
  } finally { store.close(); }
});

it('holds the cursor and all attribution writes when a segment has an unverifiable creation', async () => {
  const owner = Keypair.generate();
  const unsignedCreation = createPortfolio(owner.publicKey, owner.publicKey, { standard: true });
  const complete = signedTransaction(100, [owner], [unsignedCreation]);
  const anotherOwner = Keypair.generate();
  const incomplete = signedTransaction(101, [anotherOwner], [createPortfolio(anotherOwner.publicKey, anotherOwner.publicKey, { standard: true })],
    { initializationLog: 'Program log: Instruction: InitPortfolio' });
  const store = createStore();
  try {
    expect(await replayOf(store, [complete, incomplete]).replay()).toMatchObject({ success: false });
    expect(store.getSyncState().processedThroughSlot).toBeNull();
    expect(store.getAttributionCapture()).toBeNull();
    expect(store.getArenaAttribution().portfolioCreations).toEqual([]);
  } finally { store.close(); }
});

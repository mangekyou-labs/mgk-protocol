//! Failure-mode tests for perps-core on LiteSVM: oracle staleness at
//! settlement and compute budget under a full batch.
//!
//! LiteSVM runs the real SBF binaries in-process and lets a test set the
//! `Clock` sysvar directly, which `solana-program-test` cannot do without
//! warping the whole bank.
//!
//! Run with:
//! ```bash
//! cargo build-sbf --tools-version v1.52        # produces target/deploy/*.so
//! BPF_OUT_DIR=$PWD/target/deploy \
//!   cargo test -p mgk-perps-core --test failure_modes --features host-hash
//! ```

use core::mem::{offset_of, size_of};
use litesvm::LiteSVM;
use mgk_common::layout::{discriminator, LAYOUT_VERSION_1};
use mgk_common::MgkError;
use mgk_perps_core::state::{Batch, Instrument, Portfolio, Registry, Vault};
#[allow(deprecated)]
use solana_sdk::{
    account::Account,
    clock::Clock,
    compute_budget::ComputeBudgetInstruction,
    instruction::{AccountMeta, Instruction, InstructionError},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
    transaction::{Transaction, TransactionError},
};
use std::path::PathBuf;

const CORE_ID: Pubkey = Pubkey::new_from_array(mgk_common::program_ids::PERPS_CORE_ID);
const MATCHER_ID: Pubkey = Pubkey::new_from_array(mgk_common::program_ids::PERPS_MATCHER_ID);
const ORACLE_ID: Pubkey = Pubkey::new_from_array(mgk_common::program_ids::ORACLE_ID);

const RES: usize = mgk_common::layout::ACCOUNT_HEADER_LEN + mgk_common::matcher::RESULTS_ENVELOPE_LEN;
/// DFBA results: header + payload header 34 + 58 bytes/fill (cap 128 fills).
const RESULTS_ACCOUNT_SIZE: usize = RES + 34 + 128 * 58;

const B_STATUS: usize = offset_of!(Batch, status);
const STATUS_SETTLED: u8 = 3;
const STATUS_CLEARED: u8 = 4;

/// Wall-clock second the tests start at; any fixed positive value works.
const T0: i64 = 1_800_000_000;
/// `MAX_PRICE_AGE_SECONDS` in `programs/common/src/oracle.rs`.
const MAX_PRICE_AGE: i64 = 60;
/// The per-transaction compute ceiling a keeper can request.
const MAX_TX_CU: u32 = 1_400_000;

const SIDE_BUY: u8 = 0;
const SIDE_SELL: u8 = 1;
const ORACLE_PRICE: i64 = 100_000_000;
const ORDER_QTY: u64 = 10;
const USER_FUNDING: u64 = 1_000_000_000;
const USER_DEPOSIT: u64 = 100_000_000;
const FUND_TOP_UP: u64 = 10_000_000_000;

fn sbf_dir() -> Option<PathBuf> {
    std::env::var("BPF_OUT_DIR")
        .or_else(|_| std::env::var("SBF_OUT_DIR"))
        .ok()
        .map(PathBuf::from)
}

fn with_disc(disc: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![disc];
    out.extend_from_slice(payload);
    out
}

fn custom_error(code: MgkError) -> TransactionError {
    TransactionError::InstructionError(0, InstructionError::Custom(u64::from(code) as u32))
}

/// An active oracle bound to `instrument`, last published at `published_at`.
/// Layout: `programs/oracle/src/state.rs` (is_active@10, instrument@48,
/// price@80, timestamp@88, confidence@96).
fn oracle_account(instrument: &Pubkey, published_at: i64) -> Account {
    let mut data = vec![0u8; 128];
    data[0] = discriminator::PRICE_ORACLE;
    data[1] = LAYOUT_VERSION_1;
    data[10] = 1;
    data[48..80].copy_from_slice(instrument.as_ref());
    data[80..88].copy_from_slice(&ORACLE_PRICE.to_le_bytes());
    data[88..96].copy_from_slice(&published_at.to_le_bytes());
    Account { lamports: 1_000_000, data, owner: ORACLE_ID, executable: false, rent_epoch: 0 }
}

fn zeroed(owner: Pubkey, len: usize) -> Account {
    Account::new(1_000_000, len, &owner)
}

/// Initialize payload (post-disc, 140 bytes): one instrument, 5x leverage
/// (IMR 20%, MMR 10%), 5 bps taker / 0 maker, n_min 1, 150-slot window.
fn initialize_payload(governance: &Pubkey, oracle: &Pubkey, reg_bump: u8, inst_bump: u8) -> Vec<u8> {
    let mut p = vec![0u8; 140];
    p[0..32].copy_from_slice(governance.as_ref());
    p[32..34].copy_from_slice(&1u16.to_le_bytes());
    p[34..36].copy_from_slice(&10_000u16.to_le_bytes());
    p[44..52].copy_from_slice(&1_000_000u64.to_le_bytes());
    p[52..56].copy_from_slice(&1u32.to_le_bytes());
    p[56..64].copy_from_slice(&10u64.to_le_bytes());
    p[64..72].copy_from_slice(&150u64.to_le_bytes());
    p[72..80].copy_from_slice(&25u64.to_le_bytes());
    p[82..90].copy_from_slice(&1u64.to_le_bytes());
    p[90..98].copy_from_slice(&1u64.to_le_bytes());
    p[98..100].copy_from_slice(&2_000u16.to_le_bytes());
    p[100..102].copy_from_slice(&1_000u16.to_le_bytes());
    p[102..104].copy_from_slice(&5u16.to_le_bytes());
    p[106..138].copy_from_slice(oracle.as_ref());
    p[138] = reg_bump;
    p[139] = inst_bump;
    p
}

struct Trader {
    key: Keypair,
    portfolio: Pubkey,
}

/// A live market on LiteSVM: programs loaded, registry and instrument
/// initialized, batch 0 collecting, insurance fund topped up.
struct Market {
    svm: LiteSVM,
    payer: Keypair,
    registry: Pubkey,
    instrument: Pubkey,
    vault: Pubkey,
    book: Pubkey,
    oracle: Pubkey,
    batch: Pubkey,
    next_batch: Pubkey,
    results: Pubkey,
}

impl Market {
    fn open(dir: &std::path::Path) -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(CORE_ID, dir.join("mgk_perps_core.so")).unwrap();
        svm.add_program_from_file(MATCHER_ID, dir.join("mgk_perps_matcher.so")).unwrap();
        let mut clock = svm.get_sysvar::<Clock>();
        clock.unix_timestamp = T0;
        svm.set_sysvar(&clock);

        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 100 * FUND_TOP_UP).unwrap();

        let pda = |seeds: &[&[u8]], program: &Pubkey| Pubkey::find_program_address(seeds, program);
        let (registry, reg_bump) = pda(&[b"registry"], &CORE_ID);
        let (instrument, inst_bump) = pda(&[b"instrument", &0u16.to_le_bytes()], &CORE_ID);
        let (vault, _) = pda(&[b"vault"], &CORE_ID);
        let (book, _) = pda(&[b"book", &0u16.to_le_bytes()], &MATCHER_ID);
        let (batch, batch_bump) = pda(&[b"batch", &0u64.to_le_bytes()], &CORE_ID);
        let (next_batch, _) = pda(&[b"batch", &1u64.to_le_bytes()], &CORE_ID);
        let (results, _) = pda(&[b"results", &0u64.to_le_bytes()], &MATCHER_ID);
        let oracle = Pubkey::new_unique();

        let vault_rent = svm.minimum_balance_for_rent_exemption(size_of::<Vault>());
        let mut book_account = zeroed(MATCHER_ID, mgk_perps_matcher::book_account_size());
        book_account.data[0] = discriminator::ORDER_BOOK;
        book_account.data[1] = LAYOUT_VERSION_1;
        for (key, account) in [
            (registry, zeroed(CORE_ID, size_of::<Registry>())),
            (instrument, zeroed(CORE_ID, size_of::<Instrument>())),
            // The vault invariant `lamports - rent == collateral + fund - debt`
            // has zero tolerance, so it starts at exactly its rent minimum.
            (vault, Account::new(vault_rent, size_of::<Vault>(), &CORE_ID)),
            (book, book_account),
            (batch, zeroed(CORE_ID, size_of::<Batch>())),
            (next_batch, zeroed(CORE_ID, size_of::<Batch>())),
            (results, zeroed(MATCHER_ID, RESULTS_ACCOUNT_SIZE)),
            (oracle, oracle_account(&instrument, T0 - 1)),
        ] {
            svm.set_account(key, account).unwrap();
        }

        let mut market = Self {
            svm, payer, registry, instrument, vault, book, oracle, batch, next_batch, results,
        };
        let governance = Keypair::new();
        let init = Instruction {
            program_id: CORE_ID,
            accounts: vec![
                AccountMeta::new(registry, false),
                AccountMeta::new(governance.pubkey(), true),
                AccountMeta::new(instrument, false),
                AccountMeta::new_readonly(system_program::id(), false),
                AccountMeta::new(vault, false),
            ],
            data: with_disc(0, &initialize_payload(&governance.pubkey(), &oracle, reg_bump, inst_bump)),
        };
        market.send(init, &[&governance]).expect("initialize");
        let create_batch = Instruction {
            program_id: CORE_ID,
            accounts: vec![AccountMeta::new(batch, false), AccountMeta::new(registry, false)],
            data: with_disc(16, &[batch_bump]),
        };
        market.send(create_batch, &[]).expect("create batch 0");
        let top_up = Instruction {
            program_id: CORE_ID,
            accounts: vec![
                AccountMeta::new(market.payer.pubkey(), true),
                AccountMeta::new(vault, false),
                AccountMeta::new_readonly(system_program::id(), false),
            ],
            data: with_disc(26, &FUND_TOP_UP.to_le_bytes()),
        };
        market.send(top_up, &[]).expect("top up insurance fund");
        market
    }

    /// Send one instruction under the 1.4M CU ceiling; returns CU consumed.
    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Result<u64, TransactionError> {
        let mut all: Vec<&Keypair> = vec![&self.payer];
        all.extend_from_slice(signers);
        let tx = Transaction::new_signed_with_payer(
            &[ComputeBudgetInstruction::set_compute_unit_limit(MAX_TX_CU), ix],
            Some(&self.payer.pubkey()),
            &all,
            self.svm.latest_blockhash(),
        );
        // A fresh blockhash per send keeps an identical retry from being
        // rejected as a duplicate signature.
        let result = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        result
            .map(|meta| meta.compute_units_consumed)
            // Instruction 0 is the compute-budget request; report errors
            // against the program instruction as index 0.
            .map_err(|failed| match failed.err {
                TransactionError::InstructionError(i, e) => {
                    TransactionError::InstructionError(i - 1, e)
                }
                other => other,
            })
    }

    /// Like `send`, but keeps the transaction and its runtime metadata for a fixture.
    fn send_capture(
        &mut self, ix: Instruction, signers: &[&Keypair],
    ) -> (Transaction, litesvm::types::TransactionMetadata, Clock) {
        let mut all: Vec<&Keypair> = vec![&self.payer];
        all.extend_from_slice(signers);
        let tx = Transaction::new_signed_with_payer(
            &[ComputeBudgetInstruction::set_compute_unit_limit(MAX_TX_CU), ix],
            Some(&self.payer.pubkey()),
            &all,
            self.svm.latest_blockhash(),
        );
        let meta = self.svm.send_transaction(tx.clone()).expect("captured transaction");
        self.svm.expire_blockhash();
        (tx, meta, self.svm.get_sysvar::<Clock>())
    }

    fn trader(&mut self) -> Trader {
        let key = Keypair::new();
        self.svm.airdrop(&key.pubkey(), USER_FUNDING).unwrap();
        let (portfolio, bump) =
            Pubkey::find_program_address(&[b"portfolio", key.pubkey().as_ref()], &CORE_ID);
        self.svm.set_account(portfolio, zeroed(CORE_ID, size_of::<Portfolio>())).unwrap();
        let mut init = key.pubkey().to_bytes().to_vec();
        init.push(bump);
        let init_portfolio = Instruction {
            program_id: CORE_ID,
            accounts: vec![AccountMeta::new(portfolio, false), AccountMeta::new(key.pubkey(), true)],
            data: with_disc(1, &init),
        };
        self.send(init_portfolio, &[&key]).expect("init portfolio");
        let deposit = Instruction {
            program_id: CORE_ID,
            accounts: vec![
                AccountMeta::new(portfolio, false),
                AccountMeta::new(key.pubkey(), true),
                AccountMeta::new_readonly(system_program::id(), false),
                AccountMeta::new(self.vault, false),
            ],
            data: with_disc(2, &USER_DEPOSIT.to_le_bytes()),
        };
        self.send(deposit, &[&key]).expect("deposit");
        Trader { key, portfolio }
    }

    fn post(&mut self, trader: &Trader, side: u8, is_maker: bool, price: i64) -> Result<u64, TransactionError> {
        let ix = self.post_ix(trader, side, is_maker, price);
        self.send(ix, &[&trader.key])
    }

    fn post_ix(&self, trader: &Trader, side: u8, is_maker: bool, price: i64) -> Instruction {
        let mut data = vec![0u8; 21];
        data[0] = side;
        data[1] = is_maker as u8;
        data[2..10].copy_from_slice(&price.to_le_bytes());
        data[10..18].copy_from_slice(&ORDER_QTY.to_le_bytes());
        Instruction {
            program_id: CORE_ID,
            accounts: vec![
                AccountMeta::new(trader.portfolio, false),
                AccountMeta::new(trader.key.pubkey(), true),
                AccountMeta::new(self.batch, false),
                AccountMeta::new_readonly(self.registry, false),
                AccountMeta::new(self.book, false),
                AccountMeta::new_readonly(MATCHER_ID, false),
                AccountMeta::new_readonly(self.instrument, false),
                AccountMeta::new_readonly(self.oracle, false),
                AccountMeta::new_readonly(self.vault, false),
            ],
            data: with_disc(20, &data),
        }
    }

    /// Close the collecting window (past its deadline) and run the matcher.
    /// Returns the CU the clear consumed.
    fn close_and_clear(&mut self) -> Result<u64, TransactionError> {
        let slot = self.svm.get_sysvar::<Clock>().slot;
        self.svm.warp_to_slot(slot + 200);
        let close = Instruction {
            program_id: CORE_ID,
            accounts: vec![AccountMeta::new(self.batch, false), AccountMeta::new(self.registry, false)],
            data: with_disc(6, &[]),
        };
        self.send(close, &[]).expect("close collecting window");
        let mut payload = vec![0u8; 6];
        payload[2..4].copy_from_slice(&1u16.to_le_bytes());
        let clear = Instruction {
            program_id: CORE_ID,
            accounts: vec![
                AccountMeta::new(self.batch, false),
                AccountMeta::new(self.book, false),
                AccountMeta::new(self.results, false),
                AccountMeta::new_readonly(MATCHER_ID, false),
                AccountMeta::new(self.registry, false),
                AccountMeta::new_readonly(self.instrument, false),
            ],
            data: with_disc(7, &payload),
        };
        self.send(clear, &[])
    }

    fn settle(&mut self, traders: &[&Trader]) -> Result<u64, TransactionError> {
        let ix = self.settle_ix(traders);
        self.send(ix, &[])
    }

    fn settle_ix(&self, traders: &[&Trader]) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(self.batch, false),
            AccountMeta::new(self.registry, false),
            AccountMeta::new(self.vault, false),
            AccountMeta::new(self.results, false),
            AccountMeta::new(self.instrument, false),
            AccountMeta::new(self.book, false),
            AccountMeta::new_readonly(self.oracle, false),
            AccountMeta::new_readonly(MATCHER_ID, false),
        ];
        accounts.extend(traders.iter().map(|t| AccountMeta::new(t.portfolio, false)));
        accounts.push(AccountMeta::new(self.next_batch, false));
        let mut payload = vec![0u8; 4];
        payload[2..4].copy_from_slice(&(traders.len() as u16).to_le_bytes());
        Instruction { program_id: CORE_ID, accounts, data: with_disc(8, &payload) }
    }

    fn set_clock(&mut self, unix_timestamp: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }

    /// Stand-in for the oracle worker republishing the same price.
    fn publish_oracle(&mut self, published_at: i64) {
        let account = oracle_account(&self.instrument, published_at);
        self.svm.set_account(self.oracle, account).unwrap();
    }

    fn account(&self, key: &Pubkey) -> Account {
        self.svm.get_account(key).expect("account exists")
    }
}

/// A matched maker/taker pair on both auctions, cleared and awaiting settlement.
fn cleared_batch(dir: &std::path::Path) -> (Market, Trader, Trader) {
    let mut market = Market::open(dir);
    let maker = market.trader();
    let taker = market.trader();
    market.post(&maker, SIDE_BUY, true, ORACLE_PRICE).expect("maker bid");
    market.post(&maker, SIDE_SELL, true, ORACLE_PRICE).expect("maker ask");
    market.post(&taker, SIDE_SELL, false, ORACLE_PRICE).expect("taker sell");
    market.post(&taker, SIDE_BUY, false, ORACLE_PRICE).expect("taker buy");
    market.close_and_clear().expect("clear");
    assert_eq!(market.account(&market.batch).data[B_STATUS], STATUS_CLEARED);
    (market, maker, taker)
}

/// Settlement fails closed when the oracle is older than 60 s: the batch stays
/// Cleared with no balance moved, and the same settle succeeds once the oracle
/// republishes. Mirrors Drill A (batch stuck in Cleared) from the #40 gate.
#[test]
fn settlement_fails_closed_on_stale_oracle_and_recovers_after_republish() {
    let Some(dir) = sbf_dir() else {
        eprintln!("skipping: set BPF_OUT_DIR=target/deploy to enable");
        return;
    };
    let (mut market, maker, taker) = cleared_batch(&dir);
    let published_at = T0 - 1;
    market.set_clock(published_at + MAX_PRICE_AGE + 1);
    let vault_before = market.account(&market.vault);
    let maker_before = market.account(&maker.portfolio);
    let taker_before = market.account(&taker.portfolio);

    assert_eq!(market.settle(&[&maker, &taker]), Err(custom_error(MgkError::StalePrice)));

    assert_eq!(market.account(&market.batch).data[B_STATUS], STATUS_CLEARED, "batch held in Cleared");
    assert_eq!(market.account(&market.vault), vault_before, "vault untouched");
    assert_eq!(market.account(&maker.portfolio), maker_before, "maker untouched");
    assert_eq!(market.account(&taker.portfolio), taker_before, "taker untouched");

    // Exactly 60 s old is still fresh.
    let now = market.svm.get_sysvar::<Clock>().unix_timestamp;
    market.publish_oracle(now - MAX_PRICE_AGE);
    market.settle(&[&maker, &taker]).expect("settle after republish");
    assert_eq!(market.account(&market.batch).data[B_STATUS], STATUS_SETTLED);
}

/// An oracle timestamp in the future is rejected too: a clock-skewed
/// publisher cannot make a price look fresh.
#[test]
fn settlement_rejects_oracle_published_in_the_future() {
    let Some(dir) = sbf_dir() else {
        eprintln!("skipping: set BPF_OUT_DIR=target/deploy to enable");
        return;
    };
    let (mut market, maker, taker) = cleared_batch(&dir);
    let now = market.svm.get_sysvar::<Clock>().unix_timestamp;
    market.publish_oracle(now + 1);

    assert_eq!(market.settle(&[&maker, &taker]), Err(custom_error(MgkError::StalePrice)));
    assert_eq!(market.account(&market.batch).data[B_STATUS], STATUS_CLEARED);
}

/// Congestion bound: a batch holds at most `MAX_SETTLEMENT_ORDERS` live
/// orders, so the busiest batch is twelve fills across twelve portfolios. A
/// thirteenth order is turned away at post time, and clearing and settling
/// the full batch each fit the 1.4M CU the keeper requests per transaction.
#[test]
fn full_batch_rejects_overflow_and_clears_and_settles_within_compute_budget() {
    let Some(dir) = sbf_dir() else {
        eprintln!("skipping: set BPF_OUT_DIR=target/deploy to enable");
        return;
    };
    let cap = mgk_common::matcher::MAX_SETTLEMENT_ORDERS;
    let mut market = Market::open(&dir);
    let traders: Vec<Trader> = (0..cap).map(|_| market.trader()).collect();
    // Each auction gets cap/4 maker and cap/4 taker orders on each side, all
    // at the oracle price, so every order fills.
    let roles = [(SIDE_BUY, true), (SIDE_SELL, true), (SIDE_SELL, false), (SIDE_BUY, false)];
    let mut post_cu = Vec::with_capacity(cap);
    for (i, trader) in traders.iter().enumerate() {
        let (side, is_maker) = roles[i % roles.len()];
        post_cu.push(market.post(trader, side, is_maker, ORACLE_PRICE).expect("post within cap"));
    }
    let overflow = market.trader();
    assert_eq!(
        market.post(&overflow, SIDE_BUY, true, ORACLE_PRICE),
        Err(TransactionError::InstructionError(0, InstructionError::InvalidAccountData)),
        "order past the batch cap is rejected"
    );

    let clear_cu = market.close_and_clear().expect("clear full batch");
    let refs: Vec<&Trader> = traders.iter().collect();
    let settle_cu = market.settle(&refs).expect("settle full batch");

    assert_eq!(market.account(&market.batch).data[B_STATUS], STATUS_SETTLED);
    let max_post = post_cu.iter().copied().max().unwrap();
    eprintln!("full batch of {cap}: post max {max_post} CU, clear {clear_cu} CU, settle {settle_cu} CU");
    for (step, cu) in [("post", max_post), ("clear", clear_cu), ("settle", settle_cu)] {
        assert!(cu < u64::from(MAX_TX_CU), "{step} used {cu} CU");
    }
}

/// Regenerate the indexer fixture by setting `MGK_LIQUIDATION_FIXTURE` to its
/// output path and running this test against the built SBF programs.
#[test]
fn liquidation_transaction_fixture() {
    let Some(dir) = sbf_dir() else { return };
    let mut market = Market::open(&dir);
    let seller = market.trader();
    let victim = market.trader();
    let recipient = market.trader();
    market.post(&seller, SIDE_SELL, true, ORACLE_PRICE).unwrap();
    market.post(&victim, SIDE_BUY, false, ORACLE_PRICE).unwrap();
    market.post(&victim, SIDE_BUY, true, ORACLE_PRICE - 1).unwrap();
    market.close_and_clear().unwrap();
    market.settle(&[&seller, &victim]).unwrap();

    // A price drop makes the settled long unhealthy.
    let clock = market.svm.get_sysvar::<Clock>();
    let mut oracle = oracle_account(&market.instrument, clock.unix_timestamp);
    oracle.data[80..88].copy_from_slice(&(ORACLE_PRICE / 20).to_le_bytes());
    market.svm.set_account(market.oracle, oracle).unwrap();
    let liquidation = Instruction {
        program_id: CORE_ID,
        accounts: vec![
            AccountMeta::new(victim.portfolio, false),
            AccountMeta::new(market.registry, false),
            AccountMeta::new(market.vault, false),
            AccountMeta::new_readonly(recipient.key.pubkey(), true),
            AccountMeta::new(recipient.portfolio, false),
            AccountMeta::new_readonly(market.instrument, false),
            AccountMeta::new_readonly(market.oracle, false),
            AccountMeta::new(market.book, false),
            AccountMeta::new_readonly(MATCHER_ID, false),
        ],
        data: with_disc(9, &1u16.to_le_bytes()),
    };
    let victim_before = market.account(&victim.portfolio);
    let tx = Transaction::new_signed_with_payer(
        &[ComputeBudgetInstruction::set_compute_unit_limit(MAX_TX_CU), liquidation],
        Some(&market.payer.pubkey()),
        &[&market.payer, &recipient.key],
        market.svm.latest_blockhash(),
    );
    let meta = market.svm.send_transaction(tx.clone()).unwrap();
    assert_ne!(market.account(&victim.portfolio), victim_before);

    if let Some(output) = std::env::var_os("MGK_LIQUIDATION_FIXTURE") {
        use serde_json::json;
        let compiled = |ix: &solana_sdk::message::compiled_instruction::CompiledInstruction| {
            json!({ "programIdIndex": ix.program_id_index, "accounts": ix.accounts, "data": ix.data })
        };
        let message = &tx.message;
        let fixture = json!({
            "slot": clock.slot,
            "blockTime": clock.unix_timestamp,
            "signature": meta.signature.to_string(),
            "message": {
                "accountKeys": message.account_keys.iter().map(ToString::to_string).collect::<Vec<_>>(),
                "recentBlockhash": message.recent_blockhash.to_string(),
                "header": {
                    "numRequiredSignatures": message.header.num_required_signatures,
                    "numReadonlySignedAccounts": message.header.num_readonly_signed_accounts,
                    "numReadonlyUnsignedAccounts": message.header.num_readonly_unsigned_accounts,
                },
                "instructions": message.instructions.iter().map(compiled).collect::<Vec<_>>(),
            },
            "logMessages": meta.logs,
            "innerInstructions": meta.inner_instructions.iter().enumerate().filter(|(_, group)| !group.is_empty())
                .map(|(index, group)| json!({ "index": index, "instructions": group.iter().map(|ix| {
                    let mut value = compiled(&ix.instruction);
                    value["stackHeight"] = json!(ix.stack_height);
                    value
                }).collect::<Vec<_>>() })).collect::<Vec<_>>(),
            "expected": {
                "victimPortfolio": victim.portfolio.to_string(),
                "recipientPortfolio": recipient.portfolio.to_string(),
            },
        });
        std::fs::write(output, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
    }
}

/// A transaction in the shape `getTransaction` returns, for the indexer fixtures.
fn transaction_fixture(
    tx: &Transaction, meta: &litesvm::types::TransactionMetadata, clock: &Clock,
) -> serde_json::Value {
    use serde_json::json;
    let compiled = |ix: &solana_sdk::message::compiled_instruction::CompiledInstruction| {
        json!({ "programIdIndex": ix.program_id_index, "accounts": ix.accounts, "data": ix.data })
    };
    let message = &tx.message;
    json!({
        "slot": clock.slot,
        "blockTime": clock.unix_timestamp,
        "signature": meta.signature.to_string(),
        "message": {
            "accountKeys": message.account_keys.iter().map(ToString::to_string).collect::<Vec<_>>(),
            "recentBlockhash": message.recent_blockhash.to_string(),
            "header": {
                "numRequiredSignatures": message.header.num_required_signatures,
                "numReadonlySignedAccounts": message.header.num_readonly_signed_accounts,
                "numReadonlyUnsignedAccounts": message.header.num_readonly_unsigned_accounts,
            },
            "instructions": message.instructions.iter().map(compiled).collect::<Vec<_>>(),
        },
        "logMessages": meta.logs,
        "innerInstructions": meta.inner_instructions.iter().enumerate().filter(|(_, group)| !group.is_empty())
            .map(|(index, group)| json!({ "index": index, "instructions": group.iter().map(|ix| {
                let mut value = compiled(&ix.instruction);
                value["stackHeight"] = json!(ix.stack_height);
                value
            }).collect::<Vec<_>>() })).collect::<Vec<_>>(),
    })
}

/// Regenerate the Arena pilot indexer fixture by setting `MGK_PILOT_FIXTURE` to
/// its output path and running this test against the built SBF programs. It
/// captures two accepted PostOrder transactions and the settlement that fills
/// them, with the Batch and Results accounts the indexer reads afterwards.
#[test]
fn arena_pilot_transaction_fixtures() {
    let Some(dir) = sbf_dir() else { return };
    let Some(output) = std::env::var_os("MGK_PILOT_FIXTURE") else { return };
    let mut market = Market::open(&dir);
    let seller = market.trader();
    let buyer = market.trader();
    let mut posts = Vec::new();
    for (trader, side, is_maker) in [(&seller, SIDE_SELL, true), (&buyer, SIDE_BUY, false)] {
        let ix = market.post_ix(trader, side, is_maker, ORACLE_PRICE);
        let (tx, meta, clock) = market.send_capture(ix, &[&trader.key]);
        posts.push(serde_json::json!({
            "wallet": trader.key.pubkey().to_string(),
            "portfolio": trader.portfolio.to_string(),
            "transaction": transaction_fixture(&tx, &meta, &clock),
        }));
    }
    market.close_and_clear().unwrap();
    let ix = market.settle_ix(&[&seller, &buyer]);
    let (tx, meta, clock) = market.send_capture(ix, &[]);
    let account = |key: &Pubkey| {
        let account = market.account(key);
        serde_json::json!({
            "address": key.to_string(), "owner": account.owner.to_string(),
            "dataHex": account.data.iter().map(|byte| format!("{byte:02x}")).collect::<String>(),
        })
    };
    let fixture = serde_json::json!({
        "coreProgram": CORE_ID.to_string(),
        "matcherProgram": MATCHER_ID.to_string(),
        "book": market.book.to_string(),
        "registry": market.registry.to_string(),
        "batchId": 0,
        "posts": posts,
        "settlement": transaction_fixture(&tx, &meta, &clock),
        "accounts": [account(&market.batch), account(&market.results)],
    });
    std::fs::write(output, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap())).unwrap();
}

use mgk_common::layout::{load_account, load_account_mut};
use pinocchio::{
    account_info::AccountInfo, msg, program_error::ProgramError, pubkey::Pubkey, ProgramResult,
};

use crate::instructions::{
    process_add_instrument, process_cancel_all_resting_orders, process_cancel_resting_order,
    process_clear_batch, process_close_committing, process_close_settled_batch,
    process_commit_order, process_create_batch, process_create_portfolio, process_deposit,
    process_init_portfolio, process_init_portfolio_for_user, process_init_vault,
    process_initialize, process_modify_resting_order, process_post_order, process_reveal_order,
    process_set_batch_counter, process_set_batch_params, process_set_funding_params,
    process_set_instrument_fees, process_set_instrument_oracle, process_set_pause_flags,
    process_settle_batch, process_top_up, process_unpause, process_withdraw,
    process_withdraw_insurance_fund, CoreInstruction,
};
use crate::state::{Portfolio, Registry, Vault};
use crate::matcher_cpi::{validate_registry, validate_vault};
use mgk_common::{validate_owner, validate_signer, validate_writable, MgkError};

#[cfg(all(target_os = "solana", not(test)))]
pinocchio::entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    let (context, instruction_data) = mgk_common::market::decode(instruction_data, 29)?;
    crate::pda::validate_context_accounts(context, program_id, accounts, instruction_data)?;
    if instruction_data.is_empty() {
        msg!("Error: Instruction data is empty");
        return Err(MgkError::InvalidInstruction.into());
    }

    let discriminator = instruction_data[0];
    let instruction = match discriminator {
        0 => CoreInstruction::Initialize,
        1 => CoreInstruction::InitPortfolio,
        2 => CoreInstruction::Deposit,
        3 => CoreInstruction::Withdraw,
        4 => CoreInstruction::CommitOrder,
        5 => CoreInstruction::RevealOrder,
        6 => CoreInstruction::CloseCommitting,
        7 => CoreInstruction::ClearBatch,
        8 => CoreInstruction::SettleBatch,
        9 => CoreInstruction::LiquidateUser,
        10 => CoreInstruction::AddInstrument,
        11 => CoreInstruction::CancelRestingOrder,
        12 => CoreInstruction::ModifyRestingOrder,
        13 => CoreInstruction::CancelAllRestingOrders,
        14 => CoreInstruction::SetPauseFlags,
        15 => CoreInstruction::InitVault,
        16 => CoreInstruction::CreateBatch,
        17 => CoreInstruction::SetBatchCounter,
        18 => CoreInstruction::CreatePortfolio,
        19 => CoreInstruction::InitPortfolioForUser,
        20 => CoreInstruction::PostOrder,
        21 => CoreInstruction::SetBatchParams,
        22 => CoreInstruction::SetInstrumentFees,
        23 => CoreInstruction::SetInstrumentOracle,
        24 => CoreInstruction::SetFundingParams,
        25 => CoreInstruction::InitializeBook,
        26 => CoreInstruction::TopUp,
        27 => CoreInstruction::WithdrawInsuranceFund,
        28 => CoreInstruction::Unpause,
        // 29 is the market envelope byte (see `market::decode`).
        30 => CoreInstruction::CloseSettledBatch,
        _ => {
            msg!("Error: Unknown instruction");
            return Err(MgkError::InvalidInstruction.into());
        }
    };

    match instruction {
        CoreInstruction::InitializeBook => {
            process_initialize_book_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::Initialize => {
            msg!("Instruction: Initialize");
            process_initialize_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::InitPortfolio => {
            msg!("Instruction: InitPortfolio");
            process_init_portfolio_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::Deposit => {
            msg!("Instruction: Deposit");
            process_deposit_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::Withdraw => {
            msg!("Instruction: Withdraw");
            process_withdraw_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::CommitOrder => {
            msg!("Instruction: CommitOrder");
            process_commit_order_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::RevealOrder => {
            msg!("Instruction: RevealOrder");
            process_reveal_order_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::CloseCommitting => {
            msg!("Instruction: CloseCommitting");
            process_close_committing_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::ClearBatch => {
            msg!("Instruction: ClearBatch");
            process_clear_batch_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::SettleBatch => {
            msg!("Instruction: SettleBatch");
            process_settle_batch_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::LiquidateUser => {
            msg!("Instruction: LiquidateUser");
            process_liquidate_user_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::AddInstrument => {
            msg!("Instruction: AddInstrument");
            process_add_instrument_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::CancelRestingOrder => {
            msg!("Instruction: CancelRestingOrder");
            process_cancel_resting_order_inner(
                context,
                program_id,
                accounts,
                &instruction_data[1..],
            )
        }
        CoreInstruction::ModifyRestingOrder => {
            msg!("Instruction: ModifyRestingOrder");
            process_modify_resting_order_inner(
                context,
                program_id,
                accounts,
                &instruction_data[1..],
            )
        }
        CoreInstruction::CancelAllRestingOrders => {
            msg!("Instruction: CancelAllRestingOrders");
            process_cancel_all_resting_orders_inner(
                context,
                program_id,
                accounts,
                &instruction_data[1..],
            )
        }
        CoreInstruction::SetPauseFlags => {
            msg!("Instruction: SetPauseFlags");
            process_set_pause_flags_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::InitVault => {
            msg!("Instruction: InitVault");
            process_init_vault_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::CreateBatch => {
            msg!("Instruction: CreateBatch");
            process_create_batch_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::SetBatchCounter => {
            msg!("Instruction: SetBatchCounter");
            process_set_batch_counter_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::CreatePortfolio => {
            msg!("Instruction: CreatePortfolio");
            process_create_portfolio_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::InitPortfolioForUser => {
            msg!("Instruction: InitPortfolioForUser");
            process_init_portfolio_for_user(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::PostOrder => {
            msg!("Instruction: PostOrder");
            process_post_order_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::SetBatchParams => {
            msg!("Instruction: SetBatchParams");
            process_set_batch_params_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::SetInstrumentFees => {
            msg!("Instruction: SetInstrumentFees");
            process_set_instrument_fees_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::SetInstrumentOracle => {
            msg!("Instruction: SetInstrumentOracle");
            process_set_instrument_oracle_inner(
                context,
                program_id,
                accounts,
                &instruction_data[1..],
            )
        }
        CoreInstruction::SetFundingParams => {
            msg!("Instruction: SetFundingParams");
            process_set_funding_params_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::TopUp => {
            msg!("Instruction: TopUp");
            process_top_up_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::WithdrawInsuranceFund => {
            msg!("Instruction: WithdrawInsuranceFund");
            process_withdraw_insurance_fund_inner(
                context,
                program_id,
                accounts,
                &instruction_data[1..],
            )
        }
        CoreInstruction::Unpause => {
            msg!("Instruction: Unpause");
            process_unpause_inner(context, program_id, accounts, &instruction_data[1..])
        }
        CoreInstruction::CloseSettledBatch => {
            msg!("Instruction: CloseSettledBatch");
            process_close_settled_batch_inner(context, program_id, accounts, &instruction_data[1..])
        }
    }
}

/// CloseSettledBatch (disc 30) - permissionless rent reclaim for an old batch.
///
/// Accounts:
///   0. [writable]         Batch PDA (`batch_id`)
///   1. [writable]         Results PDA (matcher-owned, consumed)
///   2. []                 Registry
///   3. [signer, writable] Recipient (receives both rents)
///   4. []                 Matcher program
///
/// Data: batch_id(8, LE)
fn process_close_settled_batch_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let [batch_account, results_account, registry_account, recipient, matcher_program, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let batch_id = u64::from_le_bytes(
        data.try_into()
            .map_err(|_| ProgramError::InvalidInstructionData)?,
    );
    validate_owner(batch_account, program_id)?;
    validate_writable(batch_account)?;
    validate_writable(results_account)?;
    validate_owner(registry_account, program_id)?;
    validate_registry(context, registry_account)?;
    // Keep the documented MissingRequiredSignature code (interface.md).
    validate_signer(recipient).map_err(|_| ProgramError::MissingRequiredSignature)?;
    validate_writable(recipient)?;
    if recipient.key() == batch_account.key() || recipient.key() == results_account.key() {
        return Err(ProgramError::InvalidArgument);
    }
    crate::matcher_cpi::validate_batch(context, program_id, batch_account, batch_id)?;
    {
        let batch = unsafe { load_account::<crate::state::Batch>(batch_account)? };
        if batch.batch_id != batch_id {
            return Err(ProgramError::InvalidSeeds);
        }
        let counter = unsafe { load_account::<Registry>(registry_account)? }.batch_id_counter;
        let spent = results_account.owner() == &mgk_common::program_ids::PERPS_MATCHER_ID
            && mgk_common::matcher::results_with_spent(&results_account.try_borrow_data()?, batch_id, true)
                .is_ok();
        crate::instructions::close_settled_gate(batch, counter, spent)?;
    }
    process_close_settled_batch(
        context,
        batch_account,
        results_account,
        registry_account,
        recipient,
        matcher_program,
        batch_id,
    )
}

/// TopUp (disc 26) - permissionless insurance fund top-up.
///
/// Accounts:
///   0. [signer, writable] Payer
///   1. [writable]         Vault PDA
///   2. []                 System program
///
/// Data: amount(8)
fn process_top_up_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 3 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let payer_account = &accounts[0];
    let vault_account = &accounts[1];
    let system_program = &accounts[2];

    validate_writable(payer_account)?;
    validate_owner(vault_account, program_id)?;
    validate_writable(vault_account)?;
    validate_vault(context, program_id, vault_account)?;

    let vault = unsafe { load_account_mut::<Vault>(vault_account)? };
    let amount = u64::from_le_bytes(data[0..8].try_into().unwrap());
    process_top_up(payer_account, vault_account, vault, system_program, amount)
}

/// WithdrawInsuranceFund (disc 27) - governance-only surplus withdrawal.
///
/// Accounts:
///   0. [writable]         Vault PDA
///   1. []                 Registry PDA
///   2. [signer, writable] Governance (receives the lamports)
///
/// Data: amount(8)
fn process_withdraw_insurance_fund_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 3 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let vault_account = &accounts[0];
    let registry_account = &accounts[1];
    let governance_account = &accounts[2];

    validate_owner(vault_account, program_id)?;
    validate_writable(vault_account)?;
    validate_owner(registry_account, program_id)?;
    validate_writable(governance_account)?;
    validate_vault(context, program_id, vault_account)?;
    validate_registry(context, registry_account)?;

    let vault = unsafe { load_account_mut::<Vault>(vault_account)? };
    let registry = unsafe { load_account::<Registry>(registry_account)? };
    let amount = u64::from_le_bytes(data[0..8].try_into().unwrap());
    process_withdraw_insurance_fund(vault_account, vault, registry, governance_account, amount)
}

/// Unpause (disc 28) - governance-only recovery from the exhaustion pause.
///
/// Accounts:
///   0. [writable] Registry PDA
///   1. []         Vault PDA
///   2. [signer]   Governance
///
/// Data: resume_withdrawals(1) + resume_trading(1)
fn process_unpause_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 3 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 2 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let registry_account = &accounts[0];
    let vault_account = &accounts[1];
    let governance_account = &accounts[2];

    validate_owner(registry_account, program_id)?;
    validate_writable(registry_account)?;
    validate_owner(vault_account, program_id)?;
    validate_registry(context, registry_account)?;
    validate_vault(context, program_id, vault_account)?;

    let registry = unsafe { load_account_mut::<Registry>(registry_account)? };
    let vault = unsafe { load_account::<Vault>(vault_account)? };
    process_unpause(registry, vault, governance_account, data[0] != 0, data[1] != 0)
}

/// DFBA PostOrder (disc 20).
///
/// Accounts:
/// 0. [writable] Portfolio
/// 1. [signer] User
/// 2. [writable] Batch (open window; increments post count)
/// 3. [] Registry
/// 4. [writable] Book (matcher-owned)
/// 5. [] Matcher program
/// 6. [] Instrument PDA
/// 7. [] Conversion oracle
/// 8. [] Vault PDA
///
/// Data: side(1) + is_maker(1) + price(8) + qty(8) + instrument_id(2) + reduce_only(1) = 21
fn process_post_order_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 9 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 21 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let side = data[0];
    let is_maker = data[1] != 0;
    let price = i64::from_le_bytes(data[2..10].try_into().unwrap());
    let qty = u64::from_le_bytes(data[10..18].try_into().unwrap());
    let instrument_id = u16::from_le_bytes(data[18..20].try_into().unwrap());
    let reduce_only = data[20] != 0;

    process_post_order(
        context,
        program_id,
        &accounts[0],
        &accounts[1],
        &accounts[2],
        &accounts[3],
        &accounts[4],
        &accounts[5],
        &accounts[6],
        &accounts[7],
        &accounts[8],
        side,
        is_maker,
        price,
        qty,
        instrument_id,
        reduce_only,
    )
}

/// SetBatchParams (disc 21) — governance-only batch parameter update.
///
/// Accounts:
///   0. [writable] Registry PDA
///   1. [signer]   Governance
///
/// Data: max_orders(1) + marginal_cap(1) + t_min(8) + t_max(8) + n_min(4) = 22 bytes
fn process_set_batch_params_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 2 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 22 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let registry_account = &accounts[0];
    let governance_account = &accounts[1];
    validate_registry(context, registry_account)?;

    validate_owner(registry_account, program_id)?;
    validate_writable(registry_account)?;

    let max_orders = data[0];
    let marginal_cap = data[1];
    let t_min_slots = u64::from_le_bytes(data[2..10].try_into().unwrap());
    let t_max_slots = u64::from_le_bytes(data[10..18].try_into().unwrap());
    let n_min = u32::from_le_bytes(data[18..22].try_into().unwrap());

    process_set_batch_params(
        program_id,
        registry_account,
        governance_account,
        max_orders,
        marginal_cap,
        t_min_slots,
        t_max_slots,
        n_min,
    )
}

/// SetInstrumentFees (disc 22) — governance-only instrument fee retune.
///
/// Accounts:
///   0. [writable] Instrument PDA
///   1. []         Registry PDA
///   2. [signer]   Governance
///
/// Data: taker_fee_bps(2) + maker_fee_bps(2) = 4 bytes
fn process_set_instrument_fees_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 3 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 4 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let instrument_account = &accounts[0];
    let registry_account = &accounts[1];
    let governance_account = &accounts[2];
    validate_registry(context, registry_account)?;

    validate_owner(instrument_account, program_id)?;
    validate_writable(instrument_account)?;
    validate_owner(registry_account, program_id)?;

    let taker_fee_bps = u16::from_le_bytes(data[0..2].try_into().unwrap());
    let maker_fee_bps = i16::from_le_bytes(data[2..4].try_into().unwrap());

    process_set_instrument_fees(
        program_id,
        instrument_account,
        registry_account,
        governance_account,
        taker_fee_bps,
        maker_fee_bps,
    )
}

/// SetInstrumentOracle (disc 23) — governance-only instrument oracle binding.
///
/// Accounts:
///   0. [writable] Instrument PDA
///   1. []         Registry PDA
///   2. [signer]   Governance
///   3. []         PriceOracle data account
///
/// Data: none (discriminator only)
fn process_set_instrument_oracle_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    _data: &[u8],
) -> ProgramResult {
    if accounts.len() < 4 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    let instrument_account = &accounts[0];
    let registry_account = &accounts[1];
    let governance_account = &accounts[2];
    validate_registry(context, registry_account)?;
    let oracle_account = &accounts[3];

    process_set_instrument_oracle(
        program_id,
        instrument_account,
        registry_account,
        governance_account,
        oracle_account,
    )
}

/// SetFundingParams (disc 24) — governance-only D7 funding parameter update.
///
/// Accounts:
///   0. [writable] Instrument PDA
///   1. []         Registry PDA
///   2. [signer]   Governance
///
/// Data: coefficient_bps(i64 LE) + max_rate_bps(i64 LE) + interval_slots(u64 LE) = 24 bytes
fn process_set_funding_params_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 3 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 24 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let instrument_account = &accounts[0];
    let registry_account = &accounts[1];
    let governance_account = &accounts[2];
    validate_registry(context, registry_account)?;

    let coefficient_bps = i64::from_le_bytes(data[0..8].try_into().unwrap());
    let max_rate_bps = i64::from_le_bytes(data[8..16].try_into().unwrap());
    let interval_slots = u64::from_le_bytes(data[16..24].try_into().unwrap());

    process_set_funding_params(
        program_id,
        instrument_account,
        registry_account,
        governance_account,
        coefficient_bps,
        max_rate_bps,
        interval_slots,
    )
}

/// Initialize registry + first instrument
///
/// Accounts:
/// 0. [writable] Registry PDA (created via CPI)
/// 1. [signer, writable] Governance
/// 2. [writable] Instrument #0 PDA (created via CPI)
///
/// Vault and Batch #0 are created by the keeper via CPI (SettleBatch).
///
/// Data: governance(32) + instrument_count(2) + volatility_multiplier(2)
///       + batch_id_counter(8) + base_deposit(8) + n_min(4) + t_min(8) + t_max(8) + t_reveal(8)
///       + instrument_id(2) + tick(8) + lot(8) + imr(2) + mmr(2) + taker_fee_bps(2) + maker_fee_bps(2)
///       + oracle(32) + registry_bump(1) + instrument_bump(1)
///     = 140 bytes
fn process_initialize_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 4 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    // 32+2+2+8+8+4+8+8+8 + 2+8+8+2+2+2+2+32 + 1+1 = 140
    if data.len() < 140 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let registry_account = &accounts[0];
    let governance_account = &accounts[1];
    let instrument_account = &accounts[2];
    let system_program = &accounts[3];
    if let mgk_common::market::MarketContext::Scoped { market_seed } = context {
        let identity = accounts.get(5).ok_or(ProgramError::NotEnoughAccountKeys)?;
        if identity.key() != &market_seed {
            return Err(ProgramError::InvalidSeeds);
        }
        if !identity.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
    }

    // Vault PDA (index 4) — created by Initialize if needed.
    // Optional: if not provided, vault creation is skipped (caller must pre-create).
    let vault_account = if accounts.len() > 4 {
        Some(&accounts[4])
    } else {
        None
    };

    if !governance_account.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    validate_writable(registry_account)?;
    validate_writable(instrument_account)?;

    let governance = Pubkey::from(<[u8; 32]>::try_from(&data[0..32]).unwrap());
    let instrument_count = u16::from_le_bytes(data[32..34].try_into().unwrap());
    let volatility_multiplier = u16::from_le_bytes(data[34..36].try_into().unwrap());
    let _batch_id_counter = u64::from_le_bytes(data[36..44].try_into().unwrap()); // always 0, parsed for alignment
    let base_deposit = u64::from_le_bytes(data[44..52].try_into().unwrap());
    let n_min = u32::from_le_bytes(data[52..56].try_into().unwrap());
    let t_min_slots = u64::from_le_bytes(data[56..64].try_into().unwrap());
    let t_max_slots = u64::from_le_bytes(data[64..72].try_into().unwrap());
    let t_reveal_slots = u64::from_le_bytes(data[72..80].try_into().unwrap());
    let instrument_id = u16::from_le_bytes(data[80..82].try_into().unwrap());
    let tick_size = u64::from_le_bytes(data[82..90].try_into().unwrap());
    let lot_size = u64::from_le_bytes(data[90..98].try_into().unwrap());
    let imr_bps = u16::from_le_bytes(data[98..100].try_into().unwrap());
    let mmr_bps = u16::from_le_bytes(data[100..102].try_into().unwrap());
    let taker_fee_bps = u16::from_le_bytes(data[102..104].try_into().unwrap());
    let maker_fee_bps = i16::from_le_bytes(data[104..106].try_into().unwrap());
    let oracle_addr = Pubkey::from(<[u8; 32]>::try_from(&data[106..138]).unwrap());
    let registry_bump = data[138];
    let instrument_bump = data[139];
    // vault_bump is passed as byte 140 if vault account is provided.
    let vault_bump = if data.len() > 140 { data[140] } else { 255 };

    // Use a dummy AccountInfo if vault not provided (creation will be skipped).
    let dummy_vault;
    let vault_ref = match vault_account {
        Some(v) => v,
        None => {
            // Create a minimal dummy — creation check will fail (data_len=0 but
            // lamports=0), so the invoke_signed will still run. Use governance as
            // placeholder; the actual vault PDA is derived internally.
            dummy_vault = *governance_account;
            &dummy_vault
        }
    };

    process_initialize(
        context,
        program_id,
        registry_account,
        governance_account,
        &governance,
        instrument_count,
        volatility_multiplier,
        base_deposit,
        n_min,
        t_min_slots,
        t_max_slots,
        t_reveal_slots,
        registry_bump,
        instrument_account,
        instrument_id,
        tick_size,
        lot_size,
        imr_bps,
        mmr_bps,
        taker_fee_bps,
        maker_fee_bps,
        oracle_addr,
        instrument_bump,
        system_program,
        vault_ref,
        vault_bump,
    )
}

/// Initialize a user portfolio
///
/// Accounts:
/// 0. [writable] Portfolio PDA
/// 1. [signer, writable] Payer
///
/// Data: user_pubkey(32) + bump(1)
fn process_init_portfolio_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 2 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 33 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let portfolio_account = &accounts[0];
    let payer = &accounts[1];

    if !payer.is_signer() {
        return Err(MgkError::Unauthorized.into());
    }

    validate_writable(portfolio_account)?;

    let user = Pubkey::from(<[u8; 32]>::try_from(&data[0..32]).unwrap());
    let bump = crate::pda::derive_portfolio_pda_in(context, &user, program_id).1;
    validate_owner(portfolio_account, program_id)?;
    if portfolio_account.key() != &crate::pda::derive_portfolio_pda_in(context, &user, program_id).0
    {
        return Err(ProgramError::InvalidSeeds);
    }

    process_init_portfolio(portfolio_account, &user, bump)
}

/// Deposit SOL collateral
///
/// Accounts:
/// 0. [writable] Portfolio PDA
/// 1. [signer, writable] User wallet
/// 2. [] System program
/// 3. [writable] Vault PDA
///
/// Data: amount(8)
fn process_deposit_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 4 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let portfolio_account = &accounts[0];
    let user_account = &accounts[1];
    let system_program = &accounts[2];
    let vault_account = &accounts[3];

    validate_owner(portfolio_account, program_id)?;
    validate_writable(portfolio_account)?;
    validate_writable(user_account)?;
    validate_owner(vault_account, program_id)?;
    validate_writable(vault_account)?;

    validate_vault(context, program_id, vault_account)?;
    let portfolio = unsafe { load_account_mut::<Portfolio>(portfolio_account)? };
    let vault = unsafe { load_account_mut::<Vault>(vault_account)? };

    let amount = u64::from_le_bytes(data[0..8].try_into().unwrap());

    process_deposit(
        portfolio_account,
        portfolio,
        user_account,
        system_program,
        vault_account,
        vault,
        amount,
    )
}

/// Withdraw SOL collateral (Instrument and Oracle at indices 4/5 are required
/// while positions or open order reservations exist).
///
/// Accounts:
/// 0. [writable] Portfolio PDA
/// 1. [signer, writable] User wallet
/// 2. [writable] Vault PDA
/// 3. [] Registry (M7 7.8: required for withdrawals_paused check)
///
/// Data: amount(8)
fn process_withdraw_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 4 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let portfolio_account = &accounts[0];
    let user_account = &accounts[1];
    let vault_account = &accounts[2];
    let registry_account = &accounts[3];

    validate_owner(portfolio_account, program_id)?;
    validate_writable(portfolio_account)?;
    validate_writable(user_account)?;
    validate_owner(vault_account, program_id)?;
    validate_writable(vault_account)?;
    validate_owner(registry_account, program_id)?;

    let portfolio = unsafe { load_account_mut::<Portfolio>(portfolio_account)? };
    let vault = unsafe { load_account_mut::<Vault>(vault_account)? };
    if portfolio.positions_len != 0 || portfolio.reserved_collateral != 0 {
        let instrument = accounts.get(4).ok_or(ProgramError::NotEnoughAccountKeys)?;
        let oracle = accounts.get(5).ok_or(ProgramError::NotEnoughAccountKeys)?;
        let id = unsafe { load_account::<crate::state::Instrument>(instrument)? }.instrument_id;
        let price = crate::risk::conversion(context, program_id, instrument, oracle, id)?;
        crate::risk::refresh(portfolio, id, price)?;
    } else {
        portfolio.risk_pnl = 0;
        portfolio.im = 0;
        portfolio.mm = 0;
        portfolio.recalc_margin();
    }

    let amount = u64::from_le_bytes(data[0..8].try_into().unwrap());

    process_withdraw(
        context,
        portfolio_account,
        portfolio,
        user_account,
        vault_account,
        vault,
        registry_account,
        amount,
    )
}

/// Add an instrument (governance only)
///
/// Accounts:
/// 0. [writable] Registry PDA
/// 1. [signer] Governance
/// 2. [writable] Instrument PDA
///
/// Data: instrument_id(2) + tick(8) + lot(8) + imr(2) + mmr(2) + taker_fee_bps(2) + maker_fee_bps(2) + oracle(32) + bump(1)
fn process_add_instrument_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 3 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    // 2+8+8+2+2+2+2+32+1 = 59
    if data.len() < 59 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let registry_account = &accounts[0];
    let governance_account = &accounts[1];
    validate_registry(context, registry_account)?;
    let instrument_account = &accounts[2];

    validate_owner(registry_account, program_id)?;
    validate_writable(registry_account)?;
    validate_writable(instrument_account)?;

    let instrument_id = u16::from_le_bytes(data[0..2].try_into().unwrap());
    validate_owner(instrument_account, program_id)?;
    if instrument_account.key()
        != &crate::pda::derive_instrument_pda_in(context, instrument_id, program_id).0
    {
        return Err(ProgramError::InvalidSeeds);
    }
    crate::pda::require_uninitialized(instrument_account)?;
    let registry = unsafe { load_account_mut::<Registry>(registry_account)? };

    let tick_size = u64::from_le_bytes(data[2..10].try_into().unwrap());
    let lot_size = u64::from_le_bytes(data[10..18].try_into().unwrap());
    let imr_bps = u16::from_le_bytes(data[18..20].try_into().unwrap());
    let mmr_bps = u16::from_le_bytes(data[20..22].try_into().unwrap());
    let taker_fee_bps = u16::from_le_bytes(data[22..24].try_into().unwrap());
    let maker_fee_bps = i16::from_le_bytes(data[24..26].try_into().unwrap());
    let oracle_addr = Pubkey::from(<[u8; 32]>::try_from(&data[26..58]).unwrap());
    let bump = crate::pda::derive_instrument_pda_in(context, instrument_id, program_id).1;

    process_add_instrument(
        registry,
        governance_account,
        instrument_account,
        instrument_id,
        tick_size,
        lot_size,
        imr_bps,
        mmr_bps,
        taker_fee_bps,
        maker_fee_bps,
        oracle_addr,
        bump,
    )
}

/// Commit to an order in a batch
///
/// Accounts:
/// 0. [writable] Commitment PDA
/// 1. [signer, writable] User wallet
/// 2. [writable] Portfolio PDA
/// 3. [] Batch PDA
/// 4. [] Registry
///
/// Data (M6 6g): order_type(1) + instrument_id(2) + reduce_only(1) + side(1) + price(8) + qty(8) + salt(8) + batch_id(8) + commitment_bump(1) = 38
fn process_commit_order_inner(
    _context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 5 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 38 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let commitment_account = &accounts[0];
    let user_account = &accounts[1];
    let portfolio_account = &accounts[2];
    let batch_account = &accounts[3];
    let registry_account = &accounts[4];

    validate_writable(commitment_account)?;
    validate_owner(portfolio_account, program_id)?;
    validate_writable(portfolio_account)?;
    validate_owner(batch_account, program_id)?;
    validate_owner(registry_account, program_id)?;

    let order_type = data[0];
    let instrument_id = u16::from_le_bytes(data[1..3].try_into().unwrap());
    let reduce_only = data[3] != 0;
    let side = data[4];
    let price = i64::from_le_bytes(data[5..13].try_into().unwrap());
    let qty = u64::from_le_bytes(data[13..21].try_into().unwrap());
    let salt = u64::from_le_bytes(data[21..29].try_into().unwrap());
    let batch_id = u64::from_le_bytes(data[29..37].try_into().unwrap());
    let commitment_bump = data[37];

    process_commit_order(
        program_id,
        commitment_account,
        user_account,
        portfolio_account,
        batch_account,
        registry_account,
        order_type,
        instrument_id,
        reduce_only,
        side,
        price,
        qty,
        salt,
        batch_id,
        commitment_bump,
    )
}

/// Reveal a previously committed order
///
/// Accounts:
/// 0. [writable] Commitment PDA
/// 1. [signer] User
/// 2. [writable] Portfolio PDA
/// 3. [] Batch PDA
/// 4. [] Registry (M7 7.8: required for trading_paused check)
///
/// Data (M6 6g): order_type(1) + instrument_id(2) + reduce_only(1) + side(1) + price(8) + qty(8) + salt(8) + batch_id(8) = 37
fn process_reveal_order_inner(
    _context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 5 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 37 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let commitment_account = &accounts[0];
    let user_account = &accounts[1];
    let portfolio_account = &accounts[2];
    let batch_account = &accounts[3];
    let registry_account = &accounts[4];

    validate_owner(commitment_account, program_id)?;
    validate_writable(commitment_account)?;
    validate_owner(portfolio_account, program_id)?;
    validate_writable(portfolio_account)?;
    validate_owner(batch_account, program_id)?;
    validate_owner(registry_account, program_id)?;

    let order_type = data[0];
    let instrument_id = u16::from_le_bytes(data[1..3].try_into().unwrap());
    let reduce_only = data[3] != 0;
    let side = data[4];
    let price = i64::from_le_bytes(data[5..13].try_into().unwrap());
    let qty = u64::from_le_bytes(data[13..21].try_into().unwrap());
    let salt = u64::from_le_bytes(data[21..29].try_into().unwrap());
    let batch_id = u64::from_le_bytes(data[29..37].try_into().unwrap());

    process_reveal_order(
        commitment_account,
        user_account,
        portfolio_account,
        batch_account,
        registry_account,
        order_type,
        instrument_id,
        reduce_only,
        side,
        price,
        qty,
        salt,
        batch_id,
    )
}

/// Close the committing phase of a batch (permissionless crank)
///
/// Accounts:
/// 0. [writable] Batch PDA
/// 1. [] Registry
///
/// Data: none
fn process_close_committing_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    _data: &[u8],
) -> ProgramResult {
    if accounts.len() < 2 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    let batch_account = &accounts[0];
    let registry_account = &accounts[1];

    validate_owner(batch_account, program_id)?;
    validate_writable(batch_account)?;
    validate_owner(registry_account, program_id)?;

    validate_registry(context, registry_account)?;
    let batch = unsafe { load_account::<crate::state::Batch>(batch_account)? };
    crate::pda::validate_current_batch(batch, unsafe {
        load_account::<Registry>(registry_account)?
    })?;
    process_close_committing(program_id, batch_account, registry_account)
}

/// Clear a batch by invoking the matcher program (M6 6i.2).
///
/// M7 7.6: account list extended to include per-batch instrument and
/// portfolio accounts so Core can pre-compute per-user notional caps
/// (D2: `cap = portfolio.free_collateral * instrument.max_leverage`).
///
/// Accounts:
/// 0. [writable] Batch PDA
/// 1. [writable] Book account (matcher-owned, `["book", instrument_id_le]`)
/// 2. [writable] Results account
/// 3. [] Matcher program
/// 4. [] Registry
///    5..5+I. [] Instrument accounts (I = num_instruments, M7 7.6)
///    5+I..5+I+C. [] Commitment accounts (C = num_commitments)
///    5+I+C..5+I+C+P. [] Portfolio accounts (P = num_portfolios, M7 7.6)
///
/// Data (M7 7.6): num_commitments(2) + num_instruments(2) + num_portfolios(2)
fn process_clear_batch_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 5 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 6 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let batch_account = &accounts[0];
    let book_account = &accounts[1];
    let results_account = &accounts[2];
    let matcher_program = &accounts[3];
    let registry_account = &accounts[4];

    let num_commitments = u16::from_le_bytes(data[0..2].try_into().unwrap()) as usize;
    let num_instruments = u16::from_le_bytes(data[2..4].try_into().unwrap()) as usize;
    let num_portfolios = u16::from_le_bytes(data[4..6].try_into().unwrap()) as usize;

    if accounts.len() < 5 + num_instruments + num_commitments + num_portfolios {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let instrument_accounts = &accounts[5..5 + num_instruments];
    let commitment_accounts = &accounts[5 + num_instruments..5 + num_instruments + num_commitments];
    let portfolio_accounts = &accounts[5 + num_instruments + num_commitments
        ..5 + num_instruments + num_commitments + num_portfolios];

    validate_owner(batch_account, program_id)?;
    validate_writable(batch_account)?;
    validate_writable(results_account)?;

    process_clear_batch(
        context,
        program_id,
        batch_account,
        book_account,
        results_account,
        matcher_program,
        registry_account,
        instrument_accounts,
        commitment_accounts,
        portfolio_accounts,
        {
            let end = 5 + num_instruments + num_commitments + num_portfolios;
            if accounts.len() >= end + 2 {
                Some((&accounts[end], &accounts[end + 1]))
            } else {
                None
            }
        },
    )
}

/// Settle a cleared batch — update positions and return/slash deposits (M6 6i.3).
/// M7 7.1: also creates the next Batch PDA in place (per design decision D1).
///
/// Accounts (M7 7.1: a `next_batch` PDA was added as the last account):
/// 0. [writable] Batch PDA (current batch being settled)
/// 1. [writable] Registry
/// 2. [writable] Vault PDA
/// 3. [] Results account
/// 4. [writable] Instrument account (M7 7.5: now writable so we can
///    write `instrument.mark_price` back)
/// 5. [] Book (matcher-owned, read-only from Core)
/// 6. [] Fallback oracle account (funding index; optional/missing ok)
/// 7. [] Matcher program
///
/// Then a variable-length list:
///   - indices 8..8+C: commitment accounts (C = total_commitments)
///   - indices 8+C..8+C+P: portfolio accounts (P = num_portfolios)
///   - index 8+C+P: next Batch PDA (created here via invoke_signed if empty)
///   - index 8+C+P+1: [signer, writable] Payer (required when creating next batch)
///   - index 8+C+P+2: [] System program (required when creating next batch)
///
/// Data: num_commitments(2) + num_portfolios(2) [+ next_batch_bump(1) when creating]
fn process_settle_batch_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 8 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 4 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let batch_account = &accounts[0];
    let registry_account = &accounts[1];
    let vault_account = &accounts[2];
    let results_account = &accounts[3];
    let instrument_account = &accounts[4];
    let book_account = &accounts[5];
    let oracle_account = &accounts[6];
    let matcher_program = &accounts[7];

    let num_commitments = u16::from_le_bytes(data[0..2].try_into().unwrap()) as usize;
    let num_portfolios = u16::from_le_bytes(data[2..4].try_into().unwrap()) as usize;

    validate_owner(batch_account, program_id)?;
    validate_writable(batch_account)?;
    validate_owner(registry_account, program_id)?;
    validate_writable(registry_account)?;
    validate_owner(vault_account, program_id)?;
    validate_writable(vault_account)?;
    // M7 7.5: instrument is now writable so we can write mark_price.
    validate_owner(instrument_account, program_id)?;
    validate_writable(instrument_account)?;

    if accounts.len() < 9 + num_commitments + num_portfolios {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    validate_writable(results_account)?;
    let commitment_accounts = &accounts[8..8 + num_commitments];
    let portfolio_accounts = &accounts[8 + num_commitments..8 + num_commitments + num_portfolios];
    let next_idx = 8 + num_commitments + num_portfolios;
    let next_batch_account = accounts
        .get(next_idx)
        .ok_or(ProgramError::NotEnoughAccountKeys)?;
    validate_writable(next_batch_account)?;

    validate_registry(context, registry_account)?;
    validate_vault(context, program_id, vault_account)?;
    let current = unsafe { load_account::<crate::state::Batch>(batch_account)? };
    crate::pda::validate_current_batch(current, unsafe {
        load_account::<Registry>(registry_account)?
    })?;
    mgk_common::matcher::validate_results_in(context, results_account, current.batch_id)?;
    let instrument_id =
        unsafe { load_account::<crate::state::Instrument>(instrument_account)? }.instrument_id;
    crate::matcher_cpi::validate_book(context, matcher_program, book_account, Some(instrument_id))?;
    let next_id = current.batch_id.checked_add(1).ok_or(MgkError::Overflow)?;
    if next_batch_account.key() != &crate::pda::derive_batch_pda_in(context, next_id, program_id).0
    {
        return Err(ProgramError::InvalidSeeds);
    }
    crate::pda::require_uninitialized(next_batch_account)?;
    // Create next batch PDA if not yet allocated (CPI CreateAccount, 160 bytes).
    const BATCH_SPACE: usize = core::mem::size_of::<crate::state::Batch>();
    if next_batch_account.data_len() < BATCH_SPACE {
        let payer = accounts
            .get(next_idx + 1)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        let _system = accounts
            .get(next_idx + 2)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        if !payer.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
        // next_batch_id = current.batch_id + 1
        let current_batch_id = unsafe {
            let b = load_account::<crate::state::Batch>(batch_account)?;
            b.batch_id
        };
        let next_id = current_batch_id.saturating_add(1);
        let next_id_le = next_id.to_le_bytes();

        use pinocchio::instruction::{AccountMeta, Instruction};
        use pinocchio::sysvars::{rent::Rent, Sysvar};

        let rent = Rent::get()?;
        let lamports = rent.minimum_balance(BATCH_SPACE);
        let (expected_pda, _) = context.child_pda(b"batch", &[&next_id_le], program_id);
        if next_batch_account.key() != &expected_pda {
            msg!("Error: next_batch PDA mismatch");
            return Err(ProgramError::InvalidSeeds);
        }

        let mut ix_data = [0u8; 52];
        ix_data[0..4].copy_from_slice(&0u32.to_le_bytes());
        ix_data[4..12].copy_from_slice(&lamports.to_le_bytes());
        ix_data[12..20].copy_from_slice(&(BATCH_SPACE as u64).to_le_bytes());
        ix_data[20..52].copy_from_slice(program_id.as_ref());
        let sys_id = Pubkey::from([0u8; 32]);
        let metas = [
            AccountMeta::writable_signer(payer.key()),
            AccountMeta::writable_signer(next_batch_account.key()),
        ];
        let ix = Instruction {
            program_id: &sys_id,
            accounts: &metas,
            data: &ix_data,
        };
        crate::pda::invoke_pda(
            context,
            b"batch",
            &[&next_id_le],
            program_id,
            &ix,
            &[payer, next_batch_account],
        )?;
        msg!("SettleBatch: next batch PDA created");
    } else {
        validate_owner(next_batch_account, program_id)?;
    }

    process_settle_batch(
        context,
        program_id,
        batch_account,
        registry_account,
        vault_account,
        results_account,
        instrument_account,
        book_account,
        oracle_account,
        matcher_program,
        commitment_accounts,
        portfolio_accounts,
        next_batch_account,
    )
}

/// Permissionless SOL-PERP takeover at the validated conversion oracle price.
///
/// Accounts (exactly nine):
/// 0. [writable] Victim portfolio PDA
/// 1. [writable] Registry PDA
/// 2. [writable] Vault PDA
/// 3. [signer] Liquidator wallet
/// 4. [writable] Liquidator portfolio PDA
/// 5. [] Instrument PDA
/// 6. [] Configured conversion oracle
/// 7. [writable] Matcher book PDA
/// 8. [] Executable matcher program
///
/// Data: num_instruments (u16 LE), restricted to 1. No batch mark is required.
fn process_liquidate_user_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() != 9 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data != 1u16.to_le_bytes() {
        return Err(ProgramError::InvalidInstructionData);
    }
    for i in [0usize, 1, 2, 4] {
        validate_owner(&accounts[i], program_id)?;
        validate_writable(&accounts[i])?;
    }
    validate_writable(&accounts[7])?;
    use pinocchio::instruction::AccountMeta;
    let victim_account = &accounts[0];
    let registry_account = &accounts[1];
    let vault_account = &accounts[2];
    let signer = &accounts[3];
    let liquidator_account = &accounts[4];
    let instrument_account = &accounts[5];
    let oracle_account = &accounts[6];
    let book_account = &accounts[7];
    let matcher = &accounts[8];
    if !signer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    crate::risk::unlocked(context, registry_account)?;
    crate::matcher_cpi::validate_vault(context, program_id, vault_account)?;
    let registry = unsafe { load_account::<Registry>(registry_account)? };
    if registry.is_liquidations_paused() {
        return Err(MgkError::OperationPaused.into());
    }
    if victim_account.key() == liquidator_account.key() {
        return Err(MgkError::InvalidPortfolio.into());
    }
    let victim = unsafe { load_account_mut::<Portfolio>(victim_account)? };
    let liquidator = unsafe { load_account_mut::<Portfolio>(liquidator_account)? };
    for (account, user) in [
        (victim_account, &victim.user),
        (liquidator_account, &liquidator.user),
    ] {
        if account.key() != &crate::pda::derive_portfolio_pda_in(context, user, program_id).0 {
            return Err(ProgramError::InvalidSeeds);
        }
    }
    if liquidator.user != *signer.key() {
        return Err(MgkError::Unauthorized.into());
    }
    let instrument_id = crate::matcher_cpi::validate_book(context, matcher, book_account, None)?;
    let price = crate::risk::conversion(
        context,
        program_id,
        instrument_account,
        oracle_account,
        instrument_id,
    )?;
    crate::risk::refresh(victim, instrument_id, price)?;
    if victim.health >= 0 {
        return Err(MgkError::PortfolioHealthy.into());
    }
    if victim.positions_len == 0 {
        return Err(MgkError::InvalidPortfolio.into());
    }
    // Only core's registry signature authorizes this cancellation. IDs come
    // exclusively from the canonical victim's reservation ledger, never calldata.
    // The cleared/unsettled lock above ensures none have unapplied fills.
    let mut data = [0u8; 2 + 12 * 8];
    data[0] = 9; // authenticated CancelSettledOrders
    let mut count = 0usize;
    for order in &victim.orders {
        if order.remaining_qty == 0 {
            continue;
        }
        if order.instrument_id != instrument_id {
            return Err(MgkError::InvalidPortfolio.into());
        }
        data[2 + count * 8..10 + count * 8].copy_from_slice(&order.order_id.to_le_bytes());
        count += 1;
    }
    if count != 0 {
        data[1] = count as u8;
        let metas = [
            AccountMeta::readonly_signer(registry_account.key()),
            AccountMeta::writable(book_account.key()),
        ];
        crate::matcher_cpi::signed(
            context,
            registry_account,
            matcher,
            &metas,
            &[registry_account, book_account],
            &data[..2 + count * 8],
        )?;
        for i in 0..victim.orders.len() {
            if victim.orders[i].remaining_qty != 0 {
                crate::risk::release(victim, i, victim.orders[i].remaining_qty)?;
            }
        }
    }
    let vault = unsafe { load_account_mut::<Vault>(vault_account)? };
    let before = crate::collateral_flow::begin_vault_flow(vault_account, vault)?;
    let exhausted = crate::instructions::takeover(victim, liquidator, vault, instrument_id, price)?;
    crate::collateral_flow::verify_vault_flow(vault_account, vault, &before)?;
    if exhausted || vault.uncovered_bad_debt != 0 {
        unsafe { load_account_mut::<Registry>(registry_account)? }.pause_trading_and_withdrawals();
    }
    Ok(())
}

/// Cancel a resting order by id (M6 6h).
///
/// Accounts:
/// 0. [writable] Portfolio PDA
/// 1. [signer, writable] User wallet
/// 2. [writable] Book account (matcher-owned)
/// 3. [] Matcher program
///
/// Data: order_id(8)
fn process_cancel_resting_order_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 5 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let portfolio_account = &accounts[0];
    let user_account = &accounts[1];
    let book_account = &accounts[2];
    let matcher_program = &accounts[3];

    let order_id = u64::from_le_bytes(data[0..8].try_into().unwrap());

    process_cancel_resting_order(
        context,
        program_id,
        portfolio_account,
        user_account,
        book_account,
        matcher_program,
        &accounts[4],
        order_id,
    )
}

/// Modify a resting order's qty (M6 6h).
///
/// Accounts:
/// 0. [writable] Portfolio PDA
/// 1. [signer, writable] User wallet
/// 2. [writable] Book account (matcher-owned)
/// 3. [] Matcher program
/// 4. [] Registry
/// 5. [] Instrument PDA
/// 6. [] Conversion oracle
/// 7. [] Vault PDA
///
/// Data: order_id(8) + new_qty(8) = 16
fn process_modify_resting_order_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 8 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 16 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let portfolio_account = &accounts[0];
    let user_account = &accounts[1];
    let book_account = &accounts[2];
    let matcher_program = &accounts[3];

    let order_id = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let new_qty = u64::from_le_bytes(data[8..16].try_into().unwrap());

    process_modify_resting_order(
        context,
        program_id,
        portfolio_account,
        user_account,
        book_account,
        matcher_program,
        &accounts[4],
        &accounts[5],
        &accounts[6],
        &accounts[7],
        order_id,
        new_qty,
    )
}

/// M7 7.8: governance-only pause-flag setter (disc 14).
///
/// Wire format: disc(1) + flags(1) = 2 bytes (the disc is stripped
/// before this inner fn is called).
///
/// Accounts:
/// 0. [writable] Registry PDA
/// 1. [signer]   Governance (must equal `registry.governance`)
///
/// Bits 4..7 of the flags byte are reserved and masked off inside
/// `set_pause_flags` so a malformed instruction cannot set future flags.
fn process_set_pause_flags_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 2 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.is_empty() {
        return Err(ProgramError::InvalidInstructionData);
    }

    let registry_account = &accounts[0];
    let governance_account = &accounts[1];
    validate_registry(context, registry_account)?;

    validate_owner(registry_account, program_id)?;
    validate_writable(registry_account)?;
    // Governance is a normal account owned by the system program, not
    // a PDA; the caller checks `is_signer` and that
    // `governance_account.key() == registry.governance`.

    let flags = data[0];

    let registry = unsafe { load_account_mut::<Registry>(registry_account)? };

    process_set_pause_flags(registry, governance_account, flags)
}

/// Initialize the Vault (disc 15).
///
/// Accounts:
/// 0. [writable] Vault account (pre-created via SystemProgram.createAccount)
///
/// Data: bump(1)
fn process_init_vault_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.is_empty() {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.is_empty() {
        return Err(ProgramError::InvalidInstructionData);
    }

    let vault_account = &accounts[0];
    validate_owner(vault_account, program_id)?;
    validate_writable(vault_account)?;

    if vault_account.key() != &crate::pda::derive_vault_pda_in(context, program_id).0 {
        return Err(ProgramError::InvalidSeeds);
    }
    crate::pda::require_uninitialized(vault_account)?;
    let bump = crate::pda::derive_vault_pda_in(context, program_id).1;
    process_init_vault(vault_account, bump)
}

/// Create the first batch (disc 16).
///
/// Accounts:
/// 0. [writable] Batch PDA (created via invoke_signed if not yet existing)
/// 1. [writable] Registry
/// 2. [signer, writable] Payer (optional; required if batch PDA not yet created)
///
/// Data: bump(1)
fn process_create_batch_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 2 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.is_empty() {
        return Err(ProgramError::InvalidInstructionData);
    }

    let batch_account = &accounts[0];
    let registry_account = &accounts[1];
    let payer_account = if accounts.len() > 2 {
        Some(&accounts[2])
    } else {
        None
    };

    let bump = data[0];
    process_create_batch(
        context,
        program_id,
        batch_account,
        registry_account,
        payer_account,
        bump,
    )
}

/// M7 7.7: cancel every resting order owned by `user` across one or more
/// matcher-owned book accounts.
///
/// Wire format: disc(1) + num_books(2) = 3 bytes (the disc is stripped
/// before this inner fn is called).
///
/// Accounts (fixed + variable):
/// - index 0: writable Portfolio PDA
/// - index 1: signer + writable User wallet (must match `portfolio.user`)
/// - index 2: read-only Matcher program
/// - indices 3..3+num_books: writable Book accounts (one per instrument the
///   user has resting orders on; each is matcher-owned, derived as
///   `["book", instrument_id_le]`)
/// - index 3+num_books: Registry (the matcher CPI authority)
///
/// Dispatches a `CancelAll` (disc 4) CPI to the matcher program for each
/// book, carrying the user's pubkey as payload. The matcher removes every
/// resting order with that owner. Un-revealed commitments are NOT touched
/// (they expire via `CloseCommitting` / `SettleBatch` slash flow, M7 7.2).
fn process_cancel_all_resting_orders_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 4 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() < 2 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let portfolio_account = &accounts[0];
    let user_account = &accounts[1];
    let matcher_program = &accounts[2];
    let num_books = u16::from_le_bytes(data[0..2].try_into().unwrap()) as usize;

    if accounts.len() < 4 + num_books {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    let book_accounts = &accounts[3..3 + num_books];

    process_cancel_all_resting_orders(
        context,
        program_id,
        portfolio_account,
        user_account,
        matcher_program,
        &accounts[3 + num_books],
        book_accounts,
    )
}

/// SetBatchCounter — disc 17. Governance-only. Resets `batch_id_counter`
/// to 0 so `CreateBatch` can bootstrap batch 0.
///
/// Accounts:
///   0: [writable] Registry
///   1: [signer]   Governance (must equal registry.governance)
///
/// Data: none
fn process_set_batch_counter_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    _data: &[u8],
) -> ProgramResult {
    if accounts.len() < 2 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    let registry_account = &accounts[0];
    let governance_account = &accounts[1];

    validate_owner(registry_account, program_id)?;
    validate_writable(registry_account)?;

    if !governance_account.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }

    process_set_batch_counter(context, registry_account, governance_account)
}

/// Create and initialize a Portfolio PDA for a user.
///
/// Accounts:
///   0: [writable] Portfolio PDA (created by this instruction via CPI)
///   1: [signer]   User wallet
///   2: []         System program
///
/// Data: disc(1) + bump(1) = 2 bytes total (full data passed to inner fn)
fn process_create_portfolio_inner(
    context: mgk_common::market::MarketContext,
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    _data: &[u8],
) -> ProgramResult {
    if accounts.len() < 3 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    validate_owner(&accounts[0], program_id)?;
    validate_writable(&accounts[0])?;
    if accounts[0].key()
        != &crate::pda::derive_portfolio_pda_in(context, accounts[1].key(), program_id).0
    {
        return Err(ProgramError::InvalidSeeds);
    }
    crate::pda::require_uninitialized(&accounts[0])?;
    // data[0] = disc, data[1] = bump; inner reads bump from data[1]
    let canonical_bump =
        [crate::pda::derive_portfolio_pda_in(context, accounts[1].key(), program_id).1];
    process_create_portfolio(program_id, accounts, &canonical_bump)
}

/// Initialize a matcher book through the authenticated program boundary.
/// Accounts: registry, book(w), payer(signer,w), system, matcher.
fn process_initialize_book_inner(
    context: mgk_common::market::MarketContext,
    _program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if accounts.len() < 5 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if data.len() != 2 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let id = u16::from_le_bytes(data.try_into().unwrap());
    let registry = &accounts[0];
    let book = &accounts[1];
    if book.key()
        != &mgk_common::book::book_pda_in(context, &mgk_common::program_ids::PERPS_MATCHER_ID, id).0
    {
        return Err(ProgramError::InvalidSeeds);
    }
    let metas = [
        pinocchio::instruction::AccountMeta::readonly_signer(registry.key()),
        pinocchio::instruction::AccountMeta::writable(book.key()),
        pinocchio::instruction::AccountMeta::writable_signer(accounts[2].key()),
        pinocchio::instruction::AccountMeta::readonly(accounts[3].key()),
    ];
    let mut cpi_data = [7u8; 4];
    cpi_data[1..3].copy_from_slice(data);
    cpi_data[3] =
        mgk_common::book::book_pda_in(context, &mgk_common::program_ids::PERPS_MATCHER_ID, id).1;
    crate::matcher_cpi::signed(
        context,
        registry,
        &accounts[4],
        &metas,
        &[registry, book, &accounts[2], &accounts[3]],
        &cpi_data,
    )
}

#[cfg(test)]
mod market_tests {
    use super::*;
    #[test]
    fn malformed_market_envelopes_are_rejected_before_dispatch() {
        for data in [vec![29], vec![29; 33], vec![29; 34]] {
            assert_eq!(
                process_instruction(&[0; 32], &[], &data),
                Err(ProgramError::InvalidInstructionData)
            );
        }
    }
}

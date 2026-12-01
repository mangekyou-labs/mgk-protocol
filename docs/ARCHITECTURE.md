# Architecture — mgk perps

mgk is a perpetual futures exchange on Solana that matches orders in discrete
batches with a Dual Flow Batch Auction (DFBA). It runs on devnet as a
**restricted demo**: one market (SOL-PERP), SOL collateral, fixed margin and
fees, and no audit. Do not use it with real funds.

Terms follow [`GLOSSARY.md`](../GLOSSARY.md). Design decisions are recorded in
[`docs/adr/`](adr/).

## Overview

```mermaid
flowchart LR
    Trader -->|PostOrder, cancel, deposit, withdraw| Core[perps-core]
    Keeper[mgk-keeper] -->|CloseCommitting, ClearBatch, SettleBatch, CloseSettledBatch| Core
    Maker[mgk-maker] -->|maker orders, LiquidateUser| Core
    OracleWorker[mgk-oracle] -->|UpdatePrice| Oracle[oracle]
    Core -->|registry-signed CPI| Matcher[perps-matcher]
    Core -->|reads price account| Oracle
    Indexer[mgk-indexer] -.->|reads accounts| Core
    Web[apps/web] -.->|reads| Indexer
```

| Program | Role |
|---|---|
| `perps-core` | Portfolios, vault, margin, batch lifecycle, settlement, liquidation, pause. The only program users call. |
| `perps-matcher` | Order books and DFBA clearing. Settlement-side instructions accept only the core registry PDA as signer. |
| `oracle` | Stores a price per instrument, written by a single oracle authority. |

All three are Pinocchio programs with single-byte discriminators. Program IDs
live in [`programs/common/src/program_ids.rs`](../programs/common/src/program_ids.rs);
deployed devnet addresses are in [`deployments/`](../deployments/).

## Programs

### perps-core

Dispatch: `programs/perps-core/src/entrypoint.rs:36-68`.

| Disc | Instruction | Notes |
|---|---|---|
| 0 | Initialize | Registry |
| 1 | InitPortfolio | |
| 2 | Deposit | SOL lamports into the vault |
| 3 | Withdraw | Up to free collateral; blocked while withdrawals are paused or a batch is cleared but unsettled (`withdraw.rs:23,44`) |
| 4 | CommitOrder | **Retired**, returns an error (`commit_order.rs:152-154`) |
| 5 | RevealOrder | **Retired** (`reveal_order.rs:19-21`) |
| 6 | CloseCommitting | Crank |
| 7 | ClearBatch | Crank; CPIs matcher DfbaClear |
| 8 | SettleBatch | Crank; CPIs matcher CancelSettledOrders and ConsumeResults |
| 9 | LiquidateUser | Takeover at the oracle price |
| 10 | AddInstrument | Admin |
| 11-13 | CancelRestingOrder, ModifyRestingOrder, CancelAllRestingOrders | CPI to matcher 1, 2, 4 |
| 14 | SetPauseFlags | Admin |
| 15 | InitVault | Admin |
| 16 | CreateBatch | First batch |
| 17 | SetBatchCounter | Admin |
| 18 | CreatePortfolio | Deprecated (`create_portfolio.rs:1-2`) |
| 19 | InitPortfolioForUser | |
| 20 | PostOrder | The way to place orders |
| 21-24 | SetBatchParams, SetInstrumentFees, SetInstrumentOracle, SetFundingParams | Admin |
| 25 | InitializeBook | CPI to matcher 7 |
| 26 | TopUp | Permissionless transfer into the insurance fund (`top_up.rs:1`) |
| 27 | WithdrawInsuranceFund | Admin; surplus above the reserve only (`withdraw_insurance_fund.rs:1-7`) |
| 28 | Unpause | |
| 29 | — | Market envelope byte, not an instruction (`entrypoint.rs:28,67`) |
| 30 | CloseSettledBatch | Reclaims rent from old batches and their Results |

### perps-matcher

Dispatch: `programs/perps-matcher/src/entrypoint.rs:38-54`. Discs 0 and 3 are
retired and rejected (L40).

| Disc | Instruction | Caller |
|---|---|---|
| 1 | CancelResting | core |
| 2 | ModifyResting | core |
| 4 | CancelAll | core |
| 5 | DfbaClear | core ClearBatch |
| 6 | PlaceResting | core PostOrder |
| 7 | InitializeBook | core |
| 8 | ConsumeResults | core registry signer only (L165-166) |
| 9 | CancelSettledOrders | core registry signer only (L132-133) |
| 11 | CloseResults | core registry signer only (L188-189) |

### oracle

Discs 0 Initialize, 1 UpdatePrice, 2 SetAuthority, 3 Activate, 4 Deactivate
(`programs/oracle/src/entrypoint.rs:45-49`).

### Market context

Each market is isolated under shared program IDs (ADR 0005). An instruction may
start with an envelope byte — 29 for core, 10 for matcher — followed by a
32-byte market seed (`mgk_common::market::decode`). Without it the instruction
runs in the legacy market. A scoped registry is the PDA `["registry", seed]`
(`programs/common/src/market.rs:17-19`); its child accounts include the
registry key in their seeds.

PDA seeds: core `portfolio`, `instrument`, `vault`, `registry`, `batch`,
`commitment` (`programs/perps-core/src/pda.rs:3-8`); matcher `book`
(`programs/common/src/book.rs:103`) and `results`
(`programs/common/src/matcher.rs:26`).

## Batch lifecycle

```mermaid
stateDiagram-v2
    [*] --> Committing: CreateBatch / previous settle
    Committing --> Clearing: CloseCommitting (6)
    Clearing --> Cleared: ClearBatch (7) → matcher DfbaClear (5)
    Cleared --> Settled: SettleBatch (8) → matcher CancelSettledOrders (9), ConsumeResults (8)
    Settled --> [*]: CloseSettledBatch (30) → matcher CloseResults (11)
```

1. **Committing.** Traders call PostOrder. An order is accepted onto the
   matcher book (`post_order.rs`, CPI to matcher 6) and each post extends the
   batch deadline (`post_order.rs:171`).
2. **CloseCommitting.** Anyone may close the batch once it holds at least one
   post and either the deadline has passed or `n_min` posts are in. An empty
   batch never closes (`close_committing.rs:12-31`). Status moves straight to
   Clearing; there is no reveal phase (L55-56).
3. **ClearBatch.** Blocked while clears are paused or another batch is cleared
   but unsettled. Core makes a registry-signed CPI to matcher DfbaClear, then
   reads back the two auction results. If both auctions matched, the batch is
   marked valid and its clearing price is the mid of the two prices; otherwise
   it is marked invalid with no clearing price (`clear_batch.rs:53-200`).
4. **SettleBatch.** Reads the oracle first and fails closed before any write
   (`settle_batch.rs:99`). Applies fills in result order, releases clipped or
   flipping reduce-only orders, sets the instrument mark price to the clearing
   price only when the batch is valid, and opens the next batch
   (`settle_batch/transition.rs:351-356`). Settlement moves no lamports; it
   updates the ledger (`settle_batch.rs:110-113`).
5. **CloseSettledBatch.** Once a settled batch is more than three batches old
   and its Results are consumed, anyone may close both accounts and reclaim the
   rent (`close_settled_batch.rs:1-30`).

Accepted orders have no expiry. They stay on the book across batches until
they fill, are cancelled, or are released at settlement.

## DFBA clearing

`process_dfba_clear_in`, `programs/perps-matcher/src/instructions.rs:440`.

- **Two auctions per batch.** The bid auction matches maker buys against taker
  sells; the ask auction matches maker sells against taker buys (L615, L645).
  Takers never trade with takers, and makers never trade with makers. Maker or
  taker is a flag on the order, not its arrival time.
- **Uniform price.** Each auction picks the price that maximises matched
  volume, and every fill in that auction trades at that price.
- **Allocation.** Orders priced strictly better than the clearing price fill in
  full. Orders exactly at the clearing price share the remainder pro rata. No
  order fills worse than its limit.
- **Self-trade.** Within one auction, a user's maker and taker quantities net
  against each other before allocation, so a user never fills against
  themselves (`programs/perps-matcher/src/state/dfba.rs:313-323`, test
  `self_trade_does_not_fill` at L1009).
- **Inputs.** Only orders on the persistent book enter clearing (L472-476).
  Each of the four regions (bid/ask × maker/taker) takes up to 64 orders
  (`DFBA_MAX_ORDERS`).
- **Output.** A Results account with a 34-byte header and 58-byte fills, which
  core settles and then consumes.

See Jump Crypto's [Dual Flow Batch Auction](https://jumpcrypto.com/resources/dual-flow-batch-auction)
for the mechanism this follows.

## Risk

All values are fixed for the restricted demo.

| Parameter | Value | Source |
|---|---|---|
| Collateral | SOL, in lamports | `state/vault.rs` |
| Lot | 0.001 SOL | `state/vault.rs:4-5` |
| Initial margin | 20% (`imr_bps = 2000`) | `add_instrument.rs:33-35`, `risk.rs:107-108` |
| Maintenance margin | 10% (`mmr_bps = 1000`) | same |
| Taker fee | 5 bps | `state/instrument.rs:91-96` |
| Maker fee | 0 | same |
| Portfolio exposure limit | 10 SOL absolute position | `state/vault.rs:8-9` |
| Market exposure limit | 50 SOL open interest per side | `state/vault.rs:10-11` |
| Funding | Disabled | `settle_batch/transition.rs:356` |

PostOrder checks, in order: the 10 SOL portfolio exposure limit (counting
quantity already resting on the same side), the 50 SOL market exposure limit,
then the risk-off rule. Under that rule the insurance fund must hold at least
0.4 lot of SOL per lot of the larger side of open interest including the new
order (`state/vault.rs:265-295`). PostOrder then reserves initial margin plus
the worst-case taker fee; a reduce-only order reserves only the fee
(`risk.rs:163-185`).

Realized PnL is computed in USD and converted to SOL at the oracle price
(ADR 0001).

## Oracle

On-chain, core reads a price account that must be owned by the oracle program
and bound to the instrument. It rejects prices older than 60 seconds,
timestamps in the future, and confidence wider than 1% of the price
(`programs/common/src/oracle.rs`). Core never reads Pyth directly.

Off-chain, the oracle worker (`tools/oracle-worker.md:28-41`) fetches Pyth
Hermes, Coinbase and Kraken every 10 seconds. It publishes the median only when
at least two sources agree within 50 bps, with confidence set to the largest
deviation. Without a quorum it publishes nothing, and the on-chain staleness
check then stops settlement.

## Liquidation

A takeover at the oracle price, with no auto-deleveraging (ADR 0002;
`liquidate_user.rs`).

- Only a portfolio below maintenance margin can be liquidated (`liquidate_user.rs:24-25`).
- Each call transfers `max(1, floor(|qty| / 4))` lots of the position to the
  liquidator at the oracle price.
- The liquidated portfolio pays a 2% penalty into the insurance fund, and the
  fund pays 1% to the liquidator.
- The liquidator must stay within its own margin and the portfolio exposure
  limit.

In the demo, the protocol maker (`mgk-maker`) also acts as liquidator.

## Insurance fund and vault

The insurance fund is the cash-backed counterparty to realized PnL (ADR 0003).
Profits are paid from the fund, and losses are paid into it. If the fund
cannot cover a payout, the shortfall is recorded as uncovered bad debt, and
every later inflow repays it before the fund grows (`top_up.rs:7`).

The vault ledger must never be under-backed:

```text
vault lamports - rent >= balance + insurance_fund - uncovered_bad_debt
```

Anyone can send lamports to the vault, so surplus is tolerated. Each
instruction's lamport change must equal its ledger change exactly
(`VaultSnapshot::check_flow`, `state/vault.rs:13-19`); otherwise it fails with
`VaultInvariantViolated` (607).

## Pause

Six independent flags: trading, withdrawals, liquidations, funding, post and
clear (`state/registry.rs:16-22`). Bits 6-7 are reserved. Governance sets them
with SetPauseFlags.

Unpause requires no uncovered bad debt and an insurance fund at or above the
reserve. Withdrawals must resume before trading (`unpause.rs:8-28`). See
[`docs/runbooks/insurance-exhausted.md`](runbooks/insurance-exhausted.md) and
[`docs/runbooks/cleared-unsettled.md`](runbooks/cleared-unsettled.md).

## Off-chain services

Defined in [`render.yaml`](../render.yaml).

| Service | Code | Role |
|---|---|---|
| `mgk-keeper` | `tools/ops-keeper.js` ([doc](../tools/keeper-worker.md)) | Advances batches (CloseCommitting, ClearBatch, SettleBatch) and closes old ones (CloseSettledBatch) (`tools/keeper-worker.js:242-380`). Takes no positions. |
| `mgk-oracle` | `tools/ops-oracle.js` ([doc](../tools/oracle-worker.md)) | Publishes the SOL price. |
| `mgk-maker` | `tools/maker-worker-cli.js` ([doc](../tools/maker-worker.md)) | Protocol maker: places maker orders and takes over liquidations. Never places taker orders. |
| `mgk-indexer` | `mgk-frontend/apps/indexer` ([doc](operations/indexer.md)) | Read-only. Indexes accounts and serves the web app. |

The web app is `mgk-frontend/apps/web`. Both apps decode accounts through
`@mgk/sdk` (`mgk-frontend/packages/sdk`).

## Further reading

- [`GLOSSARY.md`](../GLOSSARY.md) — domain vocabulary
- [`docs/adr/`](adr/) — ADRs 0001-0005
- [`docs/position-settlement.md`](position-settlement.md) — settlement maths
- [`docs/layout-freeze.md`](layout-freeze.md) — account layouts

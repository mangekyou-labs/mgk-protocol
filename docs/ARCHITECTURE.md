# Architecture — mgk Perps DEX

**Dual Flow Batch Auction (DFBA) on Solana · Pinocchio / no_std · sequencer-free · MEV-mitigated**

Repository: https://github.com/mangekyou-labs/mgk-protocol
Devnet programs: perps-core, perps-matcher, oracle (IDs in `programs/common/src/program_ids.rs`; deployed addresses in `deployments/devnet.json`)
Status: **restricted devnet demo** — one market, fixed margin and fees, no audit. Do not use with real funds.
Terms follow [`GLOSSARY.md`](../GLOSSARY.md); decisions are recorded in [`docs/adr/`](adr/) (ADRs 0001-0005).
Design source of truth: `docs/ai/design/feature-onchain-perps-dex.md`

---

## Introduction

### High-Level Overview

Perpetual futures are the largest category in DeFi by trading volume. On-chain perps today force a trade-off: fast but trust an off-chain sequencer (Drift, Mango, Zeta), or permissionless but AMM-capped with no resting depth (Jupiter Perps, Perpetual Protocol). **mgk takes a third path** — a fully on-chain batch auction with no sequencer, no AMM curve, and a persistent resting order book.

Every order, fill, liquidation, and settlement is verifiable on-chain. MEV is mitigated by batching: orders posted during a batch's collection window clear together in a Dual Flow Batch Auction (DFBA) — two uniform-price auctions per batch (maker buys vs taker sells, maker sells vs taker buys) with pro rata allocation at the clearing price. Arrival order inside a batch does not affect who fills or at what price.

**Mission:** Sequencer-free, on-chain execution as a reusable primitive for Solana DeFi. Trading prices emerge from two-sided order flow between competing participants, not from an external feed.

**Restricted demo parameters** (fixed on-chain; see [Risk parameters](#risk-parameters-restricted-demo)):

- Single collateral: SOL, in lamports
- One market: SOL-PERP; lot = 0.001 SOL
- One portfolio per wallet
- Initial margin 20%, maintenance margin 10% (up to 5x)
- Taker fee 5 bps, maker fee 0

**Competitive advantages:**

- **No sequencer trust assumption:** all matching, settlement, and liquidation execute on-chain via Pinocchio BPF programs
- **MEV-mitigated:** every fill in an auction trades at one uniform price, so reordering transactions inside a batch gains nothing; makers and takers clear in separate auctions
- **Persistent depth:** posted orders have no expiry and stay on the book across batches until filled, cancelled or released at settlement
- **Pinocchio, not Anchor:** `no_std`, zero-allocation, single-byte discriminators, checked arithmetic throughout — no IDL overhead, minimal SBF binary footprint
- **Sequencer-free execution pattern** is transferable as a primitive to other Solana venues (options, structured products)

---

## High-Level Architecture

The protocol consists of four interconnected systems:

```mermaid
graph TD
    subgraph Users
        TRADER[Trader]
    end

    subgraph "On-Chain Programs"
        CORE[Core Program<br/>Portfolios + Vault<br/>Batch Lifecycle<br/>Settlement<br/>Mark Price<br/>Liquidation + Pause]
        MATCH[Matching Engine<br/>Order Books<br/>DFBA Clearing<br/>Results accounts]
        ORACLE[Oracle Program<br/>One price per instrument<br/>Single oracle authority]
    end

    subgraph "Off-Chain Services (render.yaml)"
        KEEPER[mgk-keeper<br/>Closes, clears, settles<br/>and closes old batches]
        MAKER[mgk-maker<br/>Protocol maker orders<br/>Liquidation takeovers]
        OWORKER[mgk-oracle<br/>Pyth Hermes + Coinbase + Kraken<br/>2-of-3 quorum median]
        INDEXER[mgk-indexer<br/>Read-only]
    end

    subgraph "Safety Stack"
        TAKEOVER[Liquidation Takeover<br/>At the oracle price<br/>Steps of a quarter position]
        INSURANCE[Insurance Fund<br/>Cash-backed counterparty<br/>to realized PnL]
        PAUSE[Auto-pause<br/>Trading and withdrawals<br/>until debt is repaid]
    end

    TRADER -->|PostOrder / cancel / modify| CORE
    TRADER -->|deposit / withdraw| CORE
    CORE -->|"registry-signed CPI: PlaceResting, DfbaClear, ConsumeResults"| MATCH
    MATCH -->|"Results account (fills)"| CORE
    CORE -->|reads price account| ORACLE
    OWORKER -->|UpdatePrice| ORACLE
    KEEPER -->|CloseCommitting + ClearBatch + SettleBatch + CloseSettledBatch| CORE
    MAKER -->|maker PostOrder + LiquidateUser| CORE
    INDEXER -.->|reads accounts| CORE
    CORE -->|LiquidateUser| TAKEOVER
    TAKEOVER -->|penalty in, liquidator reward out| INSURANCE
    INSURANCE -->|exhausted?| PAUSE
```

**Key architectural principle:** The Core Program is the **single custody authority**. All SOL collateral lives in the Core-controlled vault PDA and is tracked per portfolio. The Matching Engine holds the order book state but never holds funds. This follows the Solana authority-isolation pattern: only one program can move user funds, reducing the blast radius of any bug in the matching logic.

**Fair ordering principle:** orders posted in the same batch clear together. Each of the two auctions picks the price that maximises matched volume, every fill in it trades at that price, and orders exactly at the clearing price share the remainder pro rata. Makers and takers are separated by a flag on the order, not by arrival time. The mechanism follows Jump Crypto's [Dual Flow Batch Auction](https://jumpcrypto.com/resources/dual-flow-batch-auction).

**Safety stack principle:** liquidation takeover at the oracle price → insurance fund → auto-pause ([ADR 0002](adr/0002-liquidate-by-takeover-at-oracle-price-pause-instead-of-adl.md)). A liquidator takes over part of an unhealthy position at the validated oracle price; it does not sweep the book. If the fund is exhausted the winner is still credited in full, the unpaid amount is recorded as `uncovered_bad_debt`, and trading and withdrawals pause until governance unpauses once the debt is repaid and the reserve is met (see [ADR 0003](adr/0003-insurance-fund-is-the-cash-backed-counterparty-to-realized-pnl.md)). There is no auto-deleveraging.

### Why Not FIFO

FIFO creates time-based advantages for colocated participants who submit faster. DFBA removes time-based priority within a batch:

| FIFO Weakness | DFBA Fix |
|---|---|
| Time advantage for colocated/fast participants | All orders in a batch clear together at one uniform price per auction — submission time irrelevant |
| Fills at different prices within one block invite sandwiching | Every fill in an auction trades at the same clearing price; no order fills worse than its limit |
| Makers and takers compete in one queue | Makers and takers clear in separate auctions (maker buys vs taker sells, maker sells vs taker buys); takers never trade with takers, makers never with makers |
| Ties broken by arrival time | Orders exactly at the clearing price share the remainder pro rata |

---

## Component Responsibilities

### Smart Contracts Layer (Pinocchio / Rust / no_std)

- Stores all position, batch, order-book and auction-result state in PDAs
- Executes fund transfers with atomic guarantees inside Core
- Enforces risk parameters and liquidation logic
- Calculates PnL (in USD, converted to SOL at the oracle price — ADR 0001) and mark prices; funding is disabled in the demo
- Manages resting order lifecycle (post / cancel / modify)
- Reads the mgk oracle program's price account; Core never reads Pyth directly

### Backend Services (Node.js — see `render.yaml`)

- `mgk-indexer` (`mgk-frontend/apps/indexer/`): replays blocks from the deployment manifest's start slot into SQLite and serves REST + WebSocket to the web app
- `mgk-keeper`, `mgk-maker`, `mgk-oracle` (`tools/`): batch crank, protocol maker and liquidator, oracle price publisher

### Oracle Integration

- **On-chain:** the `mgk-oracle` program stores one price per instrument, written by a single oracle authority; Core reads it with staleness, timestamp and confidence checks
- **Off-chain:** the `mgk-oracle` worker publishes the median of Pyth Hermes, Coinbase and Kraken when at least two agree within 50 bps

### Frontend Application (React 19 / Next.js 16 / Tailwind 4)

- TradingView `lightweight-charts` chart, order book, order form, position panel
- Wallet connect (Phantom, Solflare, Backpack via `@solana/wallet-adapter`)
- Accounts are decoded through `@mgk/sdk`, which ships instruction encoders, PDA derivation, and state decoders (see `mgk-frontend/packages/sdk/`)

---

## Smart Contracts

### Program Architecture

Three on-chain programs + one shared library crate, all Pinocchio (`pinocchio::entrypoint!()`), no Anchor:

Program IDs live only in [`programs/common/src/program_ids.rs`](../programs/common/src/program_ids.rs) (fresh IDs per ADR 0004); deployed devnet addresses are in [`deployments/devnet.json`](../deployments/devnet.json).

| Program | Role |
|---|---|
| `mgk-perps-core` | Portfolios, vault, margin, batch lifecycle, settlement, mark price, liquidation, pause. The only program users call. |
| `mgk-perps-matcher` | Order books and DFBA clearing. Settlement-side instructions accept only the core registry PDA as signer. |
| `mgk-oracle` | Stores one price per instrument, written by a single oracle authority |
| `mgk-common` | Shared account validation, errors, math, market envelope (library crate) |

### Program Descriptions

**mgk-perps-core** is the sole custody authority and batch lifecycle coordinator. It owns portfolio state, the registry, the collateral vault, instruments and batches, and the mark price. It owns the batch lifecycle (Committing → Clearing → Cleared → Settled, then closed) and issues one-way, registry-signed CPIs to the matcher: `PlaceResting` from PostOrder, `DfbaClear` from ClearBatch, `CancelSettledOrders` and `ConsumeResults` from SettleBatch. This program changes most often as new features are added — which is why fund custody is isolated from the matching engine.

Each market is isolated under the shared program IDs ([ADR 0005](adr/0005-isolate-markets-under-shared-program-ids.md)). An instruction may start with an envelope byte — 29 for core, 10 for matcher — followed by a 32-byte market seed (`mgk_common::market::decode`). Without it the instruction runs in the legacy market. A scoped registry is the PDA `["registry", seed]` (`programs/common/src/market.rs:17-19`); its child accounts include the registry key in their seeds.

Key instructions (single-byte discriminator, not Anchor's 8-byte SHA256 digest):

| Disc | Instruction | Auth | Description |
|---|---|---|---|
| `0x00` | `Initialize` | Governance | Bootstrap registry |
| `0x01` | `InitPortfolio` | User signer | Create the user's portfolio |
| `0x02` | `Deposit` | User signer | Deposit SOL lamports into the vault, credited to the portfolio |
| `0x03` | `Withdraw` | User signer | Withdraw up to free collateral; blocked while withdrawals are paused or a batch is cleared but unsettled |
| `0x04` | `CommitOrder` | — | **Retired**, returns an error (`commit_order.rs:152-154`) |
| `0x05` | `RevealOrder` | — | **Retired**, returns an error (`reveal_order.rs:19-21`) |
| `0x06` | `CloseCommitting` | Permissionless | Close the collection window once the close gate is met |
| `0x07` | `ClearBatch` | Permissionless (crank) | DFBA clear via CPI to matcher `DfbaClear` |
| `0x08` | `SettleBatch` | Permissionless | Apply fills, set mark price, open the next batch; CPIs matcher `CancelSettledOrders` and `ConsumeResults` |
| `0x09` | `LiquidateUser` | Permissionless (keeper) | Takeover at the oracle price (ADR 0002) |
| `0x0A` | `AddInstrument` | Governance | Register an instrument (demo risk parameters are fixed) |
| `0x0B` | `CancelRestingOrder` | User signer | Cancel a resting order (CPI to matcher 1) |
| `0x0C` | `ModifyRestingOrder` | User signer | Modify a resting order (CPI to matcher 2) |
| `0x0D` | `CancelAllRestingOrders` | User signer | Cancel all the user's resting orders (CPI to matcher 4) |
| `0x0E` | `SetPauseFlags` | Governance | 6-flag emergency pause (trading / withdrawals / liquidations / funding / post / clear) |
| `0x0F–0x13` | Bootstrap utilities (`InitVault`, `CreateBatch`, `SetBatchCounter`, `CreatePortfolio`, `InitPortfolioForUser`) | Governance / keeper | PDA/account creation helpers; `CreatePortfolio` (18) is deprecated (`create_portfolio.rs:1-2`) |
| `0x14` (20) | `PostOrder` | User signer | The way to place orders: single-transaction post with maker/taker flag (CPI to matcher 6); applies the exposure limits and risk-off gate |
| `0x15` (21) | `SetBatchParams` | Governance | Batch size, marginal size cap, `t_min`/`t_max` slots and `n_min` |
| `0x16` (22) | `SetInstrumentFees` | Governance | Retune fees; the demo accepts only taker 5 bps / maker 0 (`Instrument::validate_demo_fees`) |
| `0x17` (23) | `SetInstrumentOracle` | Governance | Bind an instrument to a price oracle account |
| `0x18` (24) | `SetFundingParams` | Governance | Funding coefficient, rate cap and interval; stored, but funding is disabled in settlement |
| `0x19` (25) | `InitializeBook` | Payer signer | Create an instrument's matcher `OrderBook` PDA via a registry-signed CPI (matcher 7) |
| `0x1A` (26) | `TopUp` | Permissionless | Transfer lamports into the insurance fund; repays uncovered bad debt first |
| `0x1B` (27) | `WithdrawInsuranceFund` | Governance | Withdraw fund surplus above the required reserve |
| `0x1C` (28) | `Unpause` | Governance | Lift the exhaustion pause once debt is 0 and the reserve is met; withdrawals resume before trading |
| `0x1D` (29) | — | — | Market envelope byte, not an instruction (ADR 0005) |
| `0x1E` (30) | `CloseSettledBatch` | Permissionless | Reclaim rent from a settled batch more than three batches old and its consumed Results (matcher 11) |

**mgk-perps-matcher** is the matching engine. It holds the order books and runs DFBA clearing. Every instruction is called by Core through CPI; the settlement-side instructions accept only the core registry PDA as signer. The former commit-reveal clearing instructions (discs 0 and 3) are retired and rejected (`programs/perps-matcher/src/entrypoint.rs:40`).

| Disc | Instruction | Description |
|---|---|---|
| `0x00` | — | **Retired** (former `ComputeClearing`), rejected |
| `0x01` | `CancelResting` | Cancel a resting order (from core 11) |
| `0x02` | `ModifyResting` | Modify a resting order (from core 12) |
| `0x03` | — | **Retired** (former `ClearAndMatch`), rejected |
| `0x04` | `CancelAll` | Cancel-all for an account (from core 13) |
| `0x05` | `DfbaClear` | Run both auctions and write the Results account (from core `ClearBatch`) |
| `0x06` | `PlaceResting` | Add a posted order to the book (from core `PostOrder`) |
| `0x07` | `InitializeBook` | Create an instrument's `OrderBook` PDA (from core 25) |
| `0x08` | `ConsumeResults` | Mark Results consumed after settlement; core registry signer only |
| `0x09` | `CancelSettledOrders` | Release clipped or flipping reduce-only orders at settlement; core registry signer only |
| `0x0B` (11) | `CloseResults` | Close a consumed Results account (from core 30); core registry signer only |

**Critical rule:** the matcher never calls Core, and never holds funds. The matcher is stateful: posted orders persist in the `OrderBook` PDA across batches.

**mgk-oracle** is the on-chain price feed Core reads. It stores one price per instrument, written by a single oracle authority (the `mgk-oracle` worker). It has no automatic activation; the authority activates or deactivates a feed explicitly.

| Disc | Instruction | Auth | Description |
|---|---|---|---|
| `0x00` | `Initialize` | Admin | Bootstrap instrument + initial price |
| `0x01` | `UpdatePrice` | Admin | Push new price + confidence |
| `0x02` | `SetAuthority` | Admin | Rotate admin key |
| `0x03` | `Activate` | Admin | Activate the feed |
| `0x04` | `Deactivate` | Admin | Deactivate the feed |

### Why This Architecture

- **Security:** fund custody (Core) is isolated from matching logic (Matcher). A bug in the matcher cannot directly move user funds.
- **Upgradability:** matching logic can be upgraded without touching the custody path.
- **Auditing:** smaller, focused programs are easier to audit thoroughly. Core is the largest (~12,800 lines of Rust including tests), the matcher ~7,400, the oracle ~700.
- **Risk isolation:** each safety-stack layer (takeover → insurance → pause) is independently reachable, so a partial failure doesn't cascade.
- **CPI direction is one-way:** Core → Matcher only. Matcher → Core is forbidden. The oracle account is read-only (no CPI).

### CPI Relationships

```
Core  ──CPI──► Matching Engine  (post_order → PlaceResting; clear_batch → DfbaClear writes Results;
                                 settle_batch → CancelSettledOrders + ConsumeResults; cancels; close → CloseResults)
Core  ──READ──► mgk Oracle       (price for PnL conversion, liquidation, settlement fail-closed)
Oracle worker ──CALL──► Oracle   (UpdatePrice, 2-of-3 quorum median)
Liquidator ──CALL──► Core        (liquidate_user → takeover at the oracle price)
Crank      ──CALL──► Core        (close_committing / clear_batch / settle_batch / close_settled_batch)
```

### Data Storage Overview

All accounts are PDAs (Program Derived Addresses) with deterministic seeds. Sizes are rent-exempt class.

| PDA | Owning program | Seeds | Lifecycle | Write auth |
|---|---|---|---|---|
| `Registry` | core | `["registry"]`, or `["registry", market_seed]` for a scoped market (ADR 0005) | Persistent (one per market) | Governance |
| `Instrument` | core | `["instrument", instrument_id]` | Persistent | Governance |
| `Portfolio` | core | `["portfolio", user_pubkey]` | Persistent | User / keeper (liquidation only) |
| `Vault` | core | `["vault"]` | Persistent (singleton) | Core (custody) |
| `Batch` | core | `["batch", batch_id]` | Per-batch (sequential) | Core |
| `Commitment` | core | `["commitment", batch_id, user, nonce]` | Legacy: seed kept in `pda.rs`, no live instruction creates one | — |
| `OrderBook` | matcher | `["book", instrument_id]` | Persistent across batches | Matcher (via Core CPI) |
| `RestingOrder` | matcher | (entry inside `OrderBook`) | Until filled, cancelled or released at settlement | Matcher (via Core CPI) |
| `Results` | matcher | `["results", ...]` (`programs/common/src/matcher.rs:26`) | Per-batch; closed by `CloseSettledBatch` | Matcher (via Core CPI) |
| `PriceFeed` | oracle | per instrument | Persistent | Oracle authority |
| `PauseFlags` | core | (in Registry) | Persistent | Governance |

**Matcher BSS scratch buffers:** the matcher writes link-section scratch buffers in `.data.S` so order book mutations stay within the 4 kB BPF stack frame. This is a Solana-specific workaround for stack-overflow errors that Anchor-style allocations would hit. See `programs/perps-matcher/src/state/clob.rs` and `book.rs`.

### Order Types

Every order is a limit order posted with `PostOrder` (20). Data is `side(1) + is_maker(1) + price(8) + qty(8) + instrument_id(2) + reduce_only(1)`.

| Type | Behavior |
|---|---|
| Maker limit | `is_maker = 1`. Rests on the book and enters the maker side of the next DFBA auctions. Persistent across batches; no expiry. |
| Taker limit | `is_maker = 0`. Rests on the book and enters the taker side of the next auctions. Fills only against makers, at the auction's uniform price, never worse than its limit. |
| Reduce-only | Flag on either type. Reserves only the fee, not initial margin; released at settlement if it would flip or no longer reduces the position. |
| `CancelRestingOrder` (11) | Cancel one resting order by ID. |
| `ModifyRestingOrder` (12) | Change a resting order's price or quantity. |
| `CancelAllRestingOrders` (13) | Cancel all resting orders for the user. |

There is no market, IOC or post-only (ALO) order type. A taker that wants immediacy prices aggressively and receives the uniform clearing price.

---

## Batch Lifecycle

A trading **batch** is the fundamental clearing epoch. The book persists across batches — resting orders survive between clearing cycles. Commit-reveal is retired: core discs 4 (`CommitOrder`) and 5 (`RevealOrder`) return errors (`commit_order.rs:152-154`, `reveal_order.rs:19-21`).

```
               close_committing (6)      clear_batch (7)                 settle_batch (8)          close_settled_batch (30)
               ≥1 post AND               matcher DfbaClear (5):          oracle read first,        > 3 batches old,
               (deadline OR n_min)       two uniform-price auctions      fail closed               Results consumed
                     |                          |                               |                          |
   ┌──────────────┐  ▼  ┌──────────────┐  ▼  ┌──────────────┐  ▼  ┌──────────────┐  ▼  (accounts closed,
   │  COMMITTING  │──►│   CLEARING   │──►│   CLEARED    │──►│   SETTLED    │──►   rent reclaimed)
   │ PostOrder    │    │ Book frozen  │    │ Results      │    │ Fills applied│
   │ onto book    │    │ for clearing │    │ written      │    │ Next batch   │
   │ + cancels    │    │              │    │              │    │ opened       │
   └──────────────┘    └──────────────┘    └──────────────┘    └──────────────┘
```

### Phase 1: Committing

Traders call `PostOrder` (20). Core checks margin and exposure limits, reserves initial margin plus the worst-case taker fee, and adds the order to the matcher book by CPI (matcher `PlaceResting`, 6). The first post into a batch sets `commit_deadline_slot = slot + t_max_slots`; later posts do not move it (`state/batch.rs:152-157`). Cancels and modifies (11-13) go through Core to the matcher book by CPI.

`CloseCommitting` (6) is permissionless once the batch holds at least one post and either the deadline has passed or `n_min` posts are in (`n_min == 0` means always). An empty batch never closes (`close_committing.rs:12-31`). It is blocked while clears are paused (`close_committing.rs:46`).

### Phase 2: Clearing

There is no reveal phase; `CloseCommitting` moves the batch straight to Clearing. `ClearBatch` (7) is permissionless, blocked while clears are paused (`clear_batch.rs:69`) or while another batch is cleared but unsettled. Core makes a registry-signed CPI to matcher `DfbaClear` (5), which runs both auctions and writes the Results account.

**DFBA clearing** (`process_dfba_clear_in`, `programs/perps-matcher/src/instructions.rs:440`):

1. **Two auctions** — maker buys vs taker sells, and maker sells vs taker buys. Takers never trade with takers; makers never trade with makers.
2. **Uniform price** — each auction picks the price that maximises matched volume; every fill in that auction trades at it.
3. **Allocation** — orders priced strictly better than the clearing price fill in full; orders at the clearing price share the remainder pro rata. No order fills worse than its limit.
4. **Self-trade** — within one auction a user's maker and taker quantities net before allocation, so a user never fills against themselves (`state/dfba.rs:313-323`).
5. **Capacity** — up to 64 orders per region (bid/ask × maker/taker, `DFBA_MAX_ORDERS`). Results hold a 34-byte header and 58-byte fills.

### Phase 3: Cleared

Core reads back both auction results. If both matched, the batch is marked valid and its clearing price is the mid of the two auction prices; otherwise it is invalid with no clearing price (`clear_batch.rs:53-200`). While a batch is cleared but unsettled, withdrawals, liquidations and new clears are blocked.

### Phase 4: Settled

- `SettleBatch` (8) reads the oracle first and fails closed before any write (`settle_batch.rs:99`)
- Fills are applied in result order: positions updated, PnL realized in USD and converted to SOL at the oracle price (ADR 0001), taker fees (5 bps) credited to the insurance fund; maker fee is 0
- Clipped or flipping reduce-only orders are released (matcher `CancelSettledOrders`, 9); Results marked consumed (matcher `ConsumeResults`, 8)
- Mark price set to the clearing price only when the batch is valid (`settle_batch/transition.rs:353-355`)
- Funding is disabled (`settle_batch/transition.rs:356`)
- Settlement moves no lamports; it updates the ledger (`settle_batch.rs:110-113`)
- Next batch opens; book state carries over

`CloseSettledBatch` (30) then lets anyone close a settled batch more than three batches old, with its consumed Results, and reclaim the rent (`close_settled_batch.rs:1-30`).

### Dynamic Batch Cadence

Set by governance with `SetBatchParams` (data: `max_orders_per_batch(1) + marginal_size_cap(1) + t_min_slots(8) + t_max_slots(8) + n_min(4)`, requires `t_max > t_min`).

| Parameter | Purpose | Deploy-script value |
|---|---|---|
| `N_min` | Posts that allow an early close | 1 |
| `T_max` | Slots from the first post until the deadline | 25 |
| `T_min` | Stored; not used by the close gate | 2 (`tools/init-protocol.js:31`) / 10 (`tools/deploy-devnet.js:60`) |
| `T_reveal` | Legacy; unused in DFBA | — |

The 24/7 keeper (`mgk-keeper`) waits for the deadline rather than closing early on `N_min`. Cadence is governance-configurable — **no on-chain program changes required**.

---

## Oracle Integration

**Design principle:** trading prices emerge from two-sided order flow in the DFBA auctions. The oracle is a reference for PnL conversion (ADR 0001), liquidation and settlement — **never** the execution price.

### Price Sources (defense in depth)

| Layer | Source | Role | Trigger |
|---|---|---|---|
| 1 (off-chain) | `mgk-oracle` worker: Pyth Hermes, Coinbase, Kraken | Polls every 10 s; publishes the median only when at least two sources agree within 50 bps, with confidence set to the largest deviation (`tools/oracle-worker.md:28-41`) | Every poll with a quorum |
| 2 (on-chain) | mgk-oracle `PriceFeed` account | The only price Core reads. Core never reads Pyth directly. | Read inline when Core needs a price |

Without a quorum the worker publishes nothing, and the on-chain staleness check then stops settlement and liquidation (fail closed).

### Price Validation

Enforced in `programs/common/src/oracle.rs`:

- Account owned by the oracle program and bound to the instrument
- Freshness: age ≤ 60 s (`MAX_PRICE_AGE_SECONDS`), and no future timestamps
- Confidence ≤ 1% of the price
- Price > 0, feed active

---

## Core Mechanisms

### Risk Parameters (Restricted Demo)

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

`PostOrder` checks, in order: the 10 SOL portfolio exposure limit (counting quantity already resting on the same side), the 50 SOL market exposure limit, then the risk-off rule. Under that rule the insurance fund must hold at least 0.4 lot of SOL per lot of the larger side of open interest including the new order (`state/vault.rs:265-295`). `PostOrder` then reserves initial margin plus the worst-case taker fee; a reduce-only order reserves only the fee (`risk.rs:163-185`).

### Mark Price

The mark price is the last valid batch clearing price. At settlement, if both auctions matched, `instrument.mark_price` is set to the clearing price (the mid of the two auction prices); otherwise it is left unchanged (`settle_batch/transition.rs:353-355`). Margin, PnL conversion and liquidation use the validated oracle price, not the mark.

### Funding Rate

Funding is **disabled** in the restricted demo: settlement makes no funding accrual or checkpoint writes (`settle_batch/transition.rs:356`). `SetFundingParams` (24) still stores parameters, and `PAUSE_FUNDING` remains a flag, but neither changes behaviour.

### Liquidation & Safety Stack

The restricted SOL-PERP demo follows [ADR 0002](adr/0002-liquidate-by-takeover-at-oracle-price-pause-instead-of-adl.md).
Anyone may submit a takeover when maintenance health is strictly negative at
the validated conversion oracle price. Zero health and positive health reject.
Stale, future, inactive, wrong-instrument or excessive-confidence oracle data
blocks liquidation. Auction marks do not control takeover admission.

The liquidator signs for a canonical funded portfolio. Core first cancels the
victim's resting orders through an authenticated matcher CPI and releases its
reservations. An unapplied cleared batch blocks liquidation. Core transfers the
same signed quantity at the conversion price in steps of
`max(1, floor(abs(remaining lots) / 4))`, stopping at non-negative health or flat.
Each step realizes PnL on both portfolios, preserves combined base exposure,
updates open interest, and requires the liquidator to meet initial margin
including its existing order reservations. Failure reverts the whole transaction,
including cancellations.

The victim pays 1% of closed notional to the liquidator and 1% to the insurance
fund, capped by available victim collateral. The liquidator's 1% is guaranteed
by the fund. Existing realized-loss collection remains capped; unpaid losses
are borne by the fund when it pays the corresponding winner, never charged a
second time. Any payout that exhausts the fund pauses trading and withdrawals,
even if a later inflow in the same transaction repays the debt. Recovery requires
the existing governance unpause checks. There is no auto-deleveraging.

`LiquidateUser` retains discriminator 9 and the one-market u16 count (`1`). Its
nine accounts, in order, are victim portfolio (writable), registry (writable),
vault (writable), liquidator wallet (signer), liquidator portfolio (writable),
instrument, conversion oracle, matcher book (writable), and matcher program.
Clients must use this account contract; the former batch/mark ABI is retired.

### Insurance Fund

The insurance fund is the cash-backed counterparty to realized PnL (ADR 0003). Its lamports live in the vault PDA next to user collateral and are tracked by `Vault.insurance_fund`. A permissionless `TopUp` (26) adds lamports; `WithdrawInsuranceFund` (27) is governance-only and limited to the surplus above the required reserve of 0.4 x larger-side open interest. Taker fees flow into the fund. A loser's collection is capped at `min(owed, max(equity, 0))` (the loser never goes below zero collateral), so the fund pays any profit the collections do not cover.

**Exposure limits.** 10 SOL per portfolio and 50 SOL open interest per side. **Risk-off.** An exposure-adding post or modify is refused unless `fund >= 0.4 x (larger-side OI + order quantity)`; closes, reduce-only orders, cancels, settlement, liquidation and withdrawals keep working.

**Exhaustion.** If the fund and the loser's collateral cannot cover a winner's profit, the winner is credited in full, the unpaid amount is added to `uncovered_bad_debt`, and trading and withdrawals auto-pause. Every inflow repays debt first. `Unpause` (28) is governance-only, requires debt 0 and the reserve met, and resumes withdrawals before trading.

**Vault invariant.** The ledger must never be under-backed: `vault lamports - rent >= total collateral + fund - uncovered_bad_debt`. Anyone can send lamports to the vault, so surplus is tolerated, but each instruction's lamport change must equal its ledger change exactly (`VaultSnapshot::check_flow`, `state/vault.rs:13-19`). A violation reverts the transaction (error 607).

Liquidation penalties follow ADR 0002 above; there is no auto-deleveraging.

### Toxic-Taker Detection

**Not implemented.** There is no flow-quality score in Core or the matcher. Error codes 500-599 remain reserved in `MgkError`. DFBA reduces the need for it: takers fill only against makers at a uniform price, so a fast taker cannot pick off individual stale quotes.

### Emergency Pause (6 independent flags)

| Flag | Effect |
|---|---|
| `PAUSE_TRADING` | Blocks non-reduce-only `PostOrder` and `ModifyRestingOrder` |
| `PAUSE_WITHDRAWALS` | Blocks `Withdraw` |
| `PAUSE_LIQUIDATIONS` | Blocks `LiquidateUser` (`entrypoint.rs:1386`) |
| `PAUSE_FUNDING` | No effect (funding is disabled) |
| `PAUSE_POST` | Blocks `PostOrder` and `ModifyRestingOrder` |
| `PAUSE_CLEAR` | Blocks `CloseCommitting` (`close_committing.rs:46`) and `ClearBatch` (`clear_batch.rs:69`) |

Flags live in the Registry (`state/registry.rs:16-22`); bits 6-7 are reserved. Each flag is independently settable via `SetPauseFlags` (14, governance only). Insurance exhaustion auto-pauses trading and withdrawals. `Unpause` (28) requires no uncovered bad debt and the reserve met, and resumes withdrawals before trading (`unpause.rs:8-28`). See [`runbooks/insurance-exhausted.md`](runbooks/insurance-exhausted.md) and [`runbooks/cleared-unsettled.md`](runbooks/cleared-unsettled.md).

---

## Keepers (Permissionless Off-Chain Agents)

| Keeper | Operation | Revenue |
|---|---|---|
| **Batch Crank** | `CloseCommitting` → `ClearBatch` → `SettleBatch`, then `CloseSettledBatch` | None on-chain; `CloseSettledBatch` returns the closed accounts' rent |
| **Liquidator** | Monitor portfolio health; `LiquidateUser` → takeover at the oracle price | 1% of closed notional, guaranteed by the insurance fund |
| **Oracle publisher** | `UpdatePrice` with the 2-of-3 quorum median | None (single oracle authority, not permissionless) |

Crank and liquidation instructions are permissionless; anyone can run them. The protocol is safe under single-keeper operation (degraded) and improves with multiple competing keepers. Only price publishing needs the oracle authority key.

---

## Backend

### Indexer Service (`mgk-frontend/apps/indexer/`)

Node.js + TypeScript. Subscribes to program accounts and logs via RPC, decodes them with `@mgk/sdk`, stores them in SQLite (`better-sqlite3`, Render disk), and exposes REST + WebSocket. Read-only: it never signs transactions.

- Real-time sync with RPC fallback (`rpcFallback.ts`)
- Backfill on startup by replaying from the deployment manifest's start slot (`backfill.ts`)
- REST endpoints: `/api/markets`, `/api/markets/:id/{book,candles,state,trades}`, `/api/batch/current`, `/api/users/:pubkey/fills`, `/api/portfolio/...`, `/api/status`, `/api/healthz`
- WebSocket (`src/ws.ts`) for live book / batch updates

### API Server

The indexer serves the API itself; there is no separate API server. The frontend reads REST and subscribes to the WebSocket.

### Keeper Bots

Defined in [`render.yaml`](../render.yaml) as Render background workers.

| Keeper | Stack | Run mode |
|---|---|---|
| Batch Crank (`mgk-keeper`) | Node.js, `tools/ops-keeper.js --loop` (crank logic `tools/keeper-worker.js:242-380`) | 24/7 devnet; takes no positions |
| Oracle publisher (`mgk-oracle`) | Node.js, `tools/ops-oracle.js --loop` | 24/7 devnet |
| Protocol maker + liquidator (`mgk-maker`) | Node.js, `tools/maker-worker-cli.js --loop` | 24/7 devnet; places maker orders and takes over liquidations, never places taker orders |

### Keeper Economics

- Liquidation rewards (1% of closed notional, fund-guaranteed) cover execution costs + profit margin
- The batch crank earns no fee; the protocol runs `mgk-keeper`, and anyone can step in because the crank is permissionless
- Multiple competing keepers maintain redundancy and honesty

---

## Infrastructure Considerations

### Current (devnet)

- Render background workers in one region for the keeper, oracle and maker (`render.yaml`)
- SQLite on a Render disk for the indexer
- Next.js 16 frontend on Vercel (`vercel.json`)
- GitHub Actions CI: `verify.yml` (clippy, `tools/gate` tests, `cargo test --all-features`, pinned SBF build, SBF lifecycle suite, node runtime tests), `mgk-frontend-ci.yml` (layout fixtures, SDK / indexer / web tests, typecheck, lint, build, Playwright E2E), `browser-truthfulness.yml`

### Planned (mainnet)

- Multi-region keeper VPS (US, EU, Asia) for redundancy
- Postgres with read replicas in place of SQLite for geographic distribution
- In-memory cache (Redis) for hot endpoints
- Grafana + Prometheus monitoring on keepers and indexer
- Rolling deployments via Docker

### Design Principles

- **Vendor-agnostic:** all services containerized with Docker; no cloud-specific dependencies
- **Horizontal scalability:** stateless API servers behind load balancer; DB read replicas
- **CI/CD:** GitHub Actions pipeline runs all test suites before deploy
- **Frontend:** Vercel CDN with IPFS backup

---

## Risk Disclosure & Compliance

### Technical Risks

| Risk | Mitigation |
|---|---|
| **Smart-contract bug** | Pinocchio (no Anchor macro magic), checked arithmetic throughout, single custody authority isolation, Kani formal verification (10 math proofs in `programs/common/src/math.rs`; system invariants not yet proved), independent security review before mainnet |
| **Oracle staleness / manipulation** | Off-chain 2-of-3 quorum (Pyth Hermes, Coinbase, Kraken) within 50 bps; on-chain 60 s freshness, no future timestamps, 1% confidence; settlement and liquidation fail closed when the price is stale |
| **Commit-reveal slash risk** | Retired with commit-reveal: orders are posted directly with `PostOrder`, so there is nothing to reveal or slash |
| **BPF stack overflow** | Matcher BSS scratch buffers in `.data.S` link section; clearing split across instructions (`ClearBatch` → `DfbaClear`, `SettleBatch` → `CancelSettledOrders` / `ConsumeResults`) |
| **Liquidation failure** | Permissionless takeover at the oracle price (ADR 0002) + insurance fund + auto-pause; the protocol maker runs as liquidator; multi-keeper competition for liquidations |

### Market Risks

| Risk | Mitigation |
|---|---|
| **Toxic-taker gaming** | DFBA: takers fill only against makers at a uniform price, so no single stale quote can be picked off. Flow-quality scoring is not implemented |
| **Liquidity thinness** | Persistent book across batches with no expiry; protocol maker (`mgk-maker`) quotes 24/7; liquidation uses the oracle price, not the book |
| **Funding rate gaming** | Not applicable: funding is disabled in the restricted demo (`settle_batch/transition.rs:356`) |
| **Regulatory** | The restricted demo lists SOL-PERP only — crypto-native. Geographic compliance handled at frontend (geo-block where required); program is network-agnostic |

### Operational Risks

| Risk | Mitigation |
|---|---|
| **Keeper liveness** | Permissionless + devnet-validated; multiple competing keepers; fail-closed mode (settlement and liquidation stop on a stale oracle price; no Pyth fallthrough) |
| **Key management** | Squads multisig (3-of-5 or similar) for upgrade authority, pause authority, governance in Phase 6 |
| **Program upgrade blast radius** | Pinocchio authority isolation — matcher can be upgraded without touching custody path |
| **Team risk** | Open-source ethos, full design doc + implementation report on disk, lifecycle-managed development |

---

## Operation Flows

Prices and sizes below are illustrative. Fees and margins are the restricted-demo values.

### Example 1 — Open a long position via taker order

**Setup:** Alice has deposited 5 SOL into her portfolio; the SOL oracle price is $150.

1. Alice calls `PostOrder(side=buy, is_maker=0, price=$151, qty=2 SOL, reduce_only=0)`. Core checks the exposure limits and risk-off rule, reserves 20% initial margin plus the worst-case 5 bps taker fee, and places the order on the book by CPI.
2. The keeper closes batch N once its deadline passes (`CloseCommitting`), then calls `ClearBatch`.
3. In the ask auction (maker sells vs taker buys), makers offer at $150.0 and $150.2. The auction clears at the uniform price that maximises matched volume, say $150.2. Alice's limit of $151 is better than the clearing price, so she fills in full at $150.2.
4. Crank calls `SettleBatch`. Alice is long 2 SOL-PERP at entry $150.2; she pays the 5 bps taker fee into the insurance fund.

**Result:** Alice's position appears in the frontend portfolio panel, and the unused part of her reservation is released.

### Example 2 — Resting order lifecycle (maker fee 0)

1. Bob calls `PostOrder(side=sell, is_maker=1, price=$152, qty=3 SOL)` in batch N. No taker buys reach $152, so the ask auction does not fill him.
2. Bob's order stays on the book; it has no expiry.
3. Batch N+1: Charlie posts a taker buy for 3 SOL at $153. The ask auction clears at $152; Bob fills 3 SOL at $152.
4. Bob pays no fee (maker fee is 0; there are no rebates). His position is short 3 SOL at $152.
5. Bob's order has 0 SOL remaining — it is removed from the book.

**Capital efficiency:** Bob's order persisted across batches and captured a maker fill without resubmitting.

### Example 3 — Liquidation with insurance fund absorption

**Setup:** Dave is long SOL-PERP with little free collateral. The oracle price drops until his maintenance health is strictly negative.

1. The liquidator (in the demo, `mgk-maker`) calls `LiquidateUser(Dave)` with its own funded portfolio.
2. Core cancels Dave's resting orders through the matcher and releases their reservations.
3. Core transfers `max(1, floor(abs(remaining lots) / 4))` lots of Dave's long to the liquidator at the validated oracle price, realizing PnL on both portfolios. It repeats until Dave's health is non-negative or he is flat. The liquidator must meet initial margin throughout.
4. Dave pays 1% of closed notional to the liquidator and 1% to the insurance fund, capped by his collateral. The fund guarantees the liquidator's 1%.
5. Dave's realized loss is collected only up to his remaining collateral. The fund bears any unpaid part when it pays the corresponding winner (ADR 0003).
6. The pause does NOT trigger unless a payout exhausts the fund; then trading and withdrawals auto-pause and the debt is recorded as `uncovered_bad_debt`.

**No auto-deleveraging.** The insurance fund is replenished by taker fees, liquidation penalties and permissionless `TopUp`.

### Example 4 — Cancel a resting order

1. Eve has a resting buy at $145 for 2 SOL from batch N−3.
2. Eve calls `CancelRestingOrder(order_id)` (11).
3. Core removes the order from the book by CPI (matcher `CancelResting`, 1) and releases its margin reservation (`cancel_resting_order.rs:64-73`).

**Latency:** the cancel takes effect in the same transaction; the order is not in any later clearing.

---

## Major Design Decisions & Trade-offs

### 1. DFBA vs Continuous CLOB vs Commit-Reveal CLOB

**Chosen: Dual Flow Batch Auction.** Continuous CLOBs (Drift, Zeta) require sequencer trust to prevent MEV and reward the fastest taker. The original commit-reveal CLOB removed ordering within a batch but added a reveal phase, deposits, slashing and a relayer, and still matched takers against individual stale quotes. DFBA clears makers against takers in two uniform-price auctions per batch, entirely on-chain, with no reveal step. Trade-off: latency of one batch, and fills at a uniform price rather than at each maker's limit.

### 2. Takeover + Pause vs Auto-Deleveraging

**Chosen: liquidation takeover at the oracle price + insurance fund + auto-pause (ADR 0002).** Auto-deleveraging forcibly closes profitable traders when the fund runs out; global haircuts (e.g., Mars Protocol) charge every position. A takeover moves the risky position to a liquidator at the oracle price without touching other users, and exhausting the fund pauses trading and withdrawals instead of socializing losses. This replaces the earlier hedge-preserving optimizer design.

### 3. Three-Program Separation vs Monolith

**Chosen: 3 programs + 1 library crate.** Isolates custody (Core) from matching (Matcher) from price (Oracle). A bug in matching logic cannot directly move funds. CPI is one-way (Core → Matcher only).

### 4. SOL-Only vs Multi-Token Collateral

**Chosen: SOL-only for v1.** Simplifies custody (one vault), margin math (one price), and liquidation (one oracle price). Multi-token collateral adds oracle breadth and cross-margin complexity — v2.

### 5. Full Slashing vs Partial Penalty

**Obsolete.** This decision applied to commit-reveal, which is retired. Slashing was bookkeeping only (legacy commitments never moved lamports), and with `PostOrder` there is no reveal to miss.

### 6. Static Margin Tiers vs Lambda Surfaces

**Chosen: static tiers for v1.** Lambda surfaces (e.g., Morpho-style) compute margin from a continuous function of volatility. More capital-efficient but harder to verify. v1 uses per-instrument `imr_bps` / `mmr_bps`; lambda surfaces are a v2 candidate.

### Rejected Alternatives

| # | Alternative | Rejection |
|---|---|---|
| R1 | Continuous CLOB (<400ms, no batches) | Requires sequencer for MEV protection — reintroduces trust assumption |
| R2 | Drift-style hybrid (off-chain matching + on-chain settlement) | Trusts the matcher, breaks promise of full on-chain verifiability |
| R3 | Bullet ZK rollup | Privacy is nice but rollup infra is heavy; chose transparent on-chain instead |

See `docs/ai/requirements/2026-06-18-feature-onchain-perps-dex.md` § Short-Batch Decision Log for the full rationale.

---

## Non-Functional Requirements

### Performance

| Metric | Target | Status |
|---|---|---|
| Batch latency | Deadline `T_max` = 25 slots after the first post (deploy scripts) | Governance param; end-to-end latency not yet measured |
| Throughput | Up to 64 orders per auction region per batch (`DFBA_MAX_ORDERS`) | On-chain limit |
| Frontend TTI | < 2s | Target; not yet measured |
| Indexer REST latency | < 100 ms p99 | Target; not yet measured |

### Security

- All arithmetic is checked (`checked_*`), no silent overflow
- `no_std` — no allocator — no heap-corruption class
- Pinocchio `entrypoint!` without Anchor macros — smaller attack surface
- PDA-based account ownership — no upgrade authority over user funds
- 6 independent pause flags; five are enforced at call sites in post/modify (trading, post), withdraw, liquidate, close-committing/clear (clear). `PAUSE_FUNDING` has no effect while funding is disabled

### Reliability

- Permissionless keepers: any party can run them
- Fail closed: oracle failure (no quorum or stale price) → settlement and liquidation stop rather than use a bad price; book illiquidity → liquidation takeover at the oracle price (ADR 0002)
- All state is on-chain — no off-chain DB is a source of truth for trading

### Test Coverage

Measured on this commit:

- 553 Rust tests pass, 6 ignored (`cargo test --all-features`): `mgk_common` 74, deployment manifest 21, `mgk_oracle` 9, `mgk_perps_core` 281 + 29 lifecycle, `mgk_perps_matcher` 139
- SBF lifecycle suite against the built programs (`bash scripts/check-runtime.sh`)
- 919 frontend Vitest tests (161 SDK + 174 indexer + 584 web), plus Playwright E2E specs in `mgk-frontend/apps/web/e2e/`
- Clippy clean (`cargo clippy --all-targets --all-features -- -D warnings`)
- SBF builds clean with the pinned toolchain (`cargo build-sbf --tools-version v1.52`)
- 10 Kani math proofs (`programs/common/src/math.rs`)

---

## How to Verify

Program IDs are in [`programs/common/src/program_ids.rs`](../programs/common/src/program_ids.rs) and the devnet deployment in [`deployments/devnet.json`](../deployments/devnet.json); look them up in a Solana explorer with `?cluster=devnet`.

- **Rust tests:** `cargo test --all-features` (553 passing)
- **Lint:** `cargo clippy --all-targets --all-features -- -D warnings`
- **SBF build:** `cargo build-sbf --tools-version v1.52`
- **SBF lifecycle suite:** `bash scripts/check-runtime.sh` (needs the build above)
- **Frontend tests** (from `mgk-frontend/`): `pnpm -F @mgk/sdk test` (161), `pnpm -F indexer test` (174), `pnpm -F web test` (584)
- **Terms and decisions:** [`GLOSSARY.md`](../GLOSSARY.md), [`adr/`](adr/)
- **Full design doc:** `docs/ai/design/feature-onchain-perps-dex.md` (pre-DFBA)
- **Implementation report:** `docs/ai/implementation/2026-07-03-feature-onchain-perps-dex.md` (pre-DFBA)

---

## References

- [Bulk.Trade — Architecture](https://docs.bulk.trade/architecture) (fair ordering, safety stack alignment)
- [Jump Crypto — Dual Flow Batch Auction](https://jumpcrypto.com/resources/dual-flow-batch-auction)
- [Pyth Network — Solana Price Feeds](https://docs.pyth.network/) (one of the oracle worker's three sources)
- [Pinocchio — Rust library for Solana programs](https://github.com/pinocchio-rs/pinocchio)

---

*Maintained by the mgk Protocol team. Grant submission: https://superteam.fun/earn/grants/agentic-engineering.*

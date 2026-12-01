# MGK Perps

**Perpetual futures on Solana where market makers and takers compete on price, not speed.**

On a continuous order book, orders match by arrival time, so every price move becomes a race. Makers quoting stale prices get picked off by faster bots, so they quote wider and thinner, and every trader pays for it (Budish, Cramton & Shim, 2015).

MGK Perps implements Jump Crypto's [Dual Flow Batch Auction](https://jumpcrypto.com/resources/dual-flow-batch-auction) (DFBA) fully on-chain. Orders collect for a short window, then each batch runs two auctions: maker bids against taker sells, and maker asks against taker buys. Each auction clears at the price that maximizes volume, and everyone filled in it gets that price. Fills go by price, then pro rata by size, so makers win flow by quoting more size, not by sending first. Matching, settlement and liquidation all run in three Pinocchio programs, with no off-chain matcher or sequencer.

- **Live on devnet:** [mgkprotocol.vercel.app](https://mgkprotocol.vercel.app) (SOL-PERP, SOL collateral)
- **Built for:** market makers who get picked off on continuous books

- **Program IDs:** [`programs/common/src/program_ids.rs`](programs/common/src/program_ids.rs) (perps-core, perps-matcher, oracle); devnet accounts are in [`deployments/devnet.json`](deployments/devnet.json)

> **⚠️ Unaudited.** This code has not been audited and runs on devnet only. Do not use it with real funds.

---

## Quick Start

```bash
# Clone the repo
git clone https://github.com/mangekyou-labs/mgk-protocol.git
cd mgk-protocol

# Run all tests
cargo test --all-features

# Run per-crate tests
cargo test -p mgk-common         # shared types, math, validation
cargo test -p mgk-oracle         # price oracle
cargo test -p mgk-perps-core     # custody, batch lifecycle, positions
cargo test -p mgk-perps-matcher  # DFBA matching engine

# Lint (warnings are hard errors in CI)
cargo clippy --all-targets --all-features -- -D warnings

# Build for Solana BPF (deployable)
cargo build-sbf --tools-version v1.52
```

---

## Usage

### SDK (TypeScript)

```typescript
import { encodePostOrder, encodeDfbaClear } from "@mgk/sdk";

// Place an order (disc 20)
const ix = encodePostOrder({
  side: Side.Bid,
  isMaker: false,     // taker by default
  price: 150_000,     // $150.00 (6 decimals)
  qty: 1_000_000,     // 1 SOL
  instrumentId: 0,
  reduceOnly: false,
});
```

### Frontend

The `mgk-frontend/` directory contains a Next.js trading UI. See [`mgk-frontend/README.md`](mgk-frontend/README.md) for setup.

### Keeper / Indexer

The indexer and keeper bot live in `mgk-frontend/apps/indexer/`. The keeper cranks the batch lifecycle: `CloseCommitting → ClearBatch → SettleBatch`.

---

## Architecture

Three on-chain programs + one shared library, all built with [Pinocchio](https://github.com/anza-xyz/pinocchio) (no Anchor, no IDL):

| Program | Crate | Role |
|---|---|---|
| **Perps Core** | `mgk-perps-core` | Portfolio custody, batch lifecycle, mark price, liquidation |
| **Matcher** | `mgk-perps-matcher` | DFBA dual auctions, resting order book, self-trade prevention |
| **Oracle** | `mgk-oracle` | Admin-pushed price feed |
| **Common** | `mgk-common` | Shared types, math, account validation, error codes |

### Batch Lifecycle

```
 Collecting  →  Clearing  →  Settled
  PostOrder     DFBA dual     positions
  +deposit      auction       updated
                +alloc        fees/funding
```

Orders are posted during **Collecting**, matched at a uniform price during **Clearing** (DFBA bid/ask auctions), and settled with PnL/funding during **Settle**. Unfilled orders rest on the book across batches.

### Key Design Decisions

- **Two auctions per batch** — maker bids clear against taker sells and maker asks against taker buys, each at its own volume-maximizing uniform price ([Jump Crypto's DFBA](https://jumpcrypto.com/resources/dual-flow-batch-auction))
- **Price, then size** — fills at the clearing price are allocated pro rata by size, not by arrival time
- **Limit protection** — an order never fills worse than its limit price
- **Self-trade prevention** — a portfolio's own resting orders are cancelled rather than matched against it
- **Persistent order book** — unfilled orders rest across batches; no re-submission needed

---

## Build

```bash
# BPF targets (deployable to Solana)
cargo build-sbf --tools-version v1.52

# Native (for development and tests)
cargo build --lib --all

# Lint
cargo clippy --all-targets --all-features -- -D warnings
```

---

## Testing

```bash
# All tests
cargo test --all-features

# Per-crate
cargo test -p mgk-perps-matcher
cargo test -p mgk-perps-core
cargo test -p mgk-oracle
cargo test -p mgk-common

# SBF lifecycle suite (needs the build-sbf output)
BPF_OUT_DIR="$PWD/target/deploy" cargo test -p mgk-perps-core --test lifecycle --features host-hash
```

---

## Contributing

1. **Fork** the repo and create a feature branch
2. **Write tests first** — we follow TDD; every PR needs tests
3. **Run the full suite** before submitting:
   ```bash
   cargo clippy --all-targets --all-features -- -D warnings
   cargo test --all-features
   ```
4. **Keep it `no_std`** — all on-chain code must compile for Solana BPF (zero allocations, no heap)
5. **Single-byte discriminators** — new instructions append to the match in `entrypoint.rs`
6. **Submit a PR** with a clear description of what changed and why

### Code Style

- Rust `no_std` for all on-chain programs
- Pinocchio entrypoints (no Anchor macros)
- Inline `#[cfg(test)] mod tests` in source files
- Error codes from `mgk-common/src/error.rs` (`MgkError` enum)

---

## Technology Stack

- **Language:** Rust (`no_std`, zero allocations)
- **Framework:** [Pinocchio](https://github.com/anza-xyz/pinocchio)
- **Platform:** Solana BPF
- **Frontend:** Next.js + TypeScript (`mgk-frontend/`)
- **SDK:** `@mgk/sdk` — TypeScript client for on-chain instructions

---

## License

Apache-2.0


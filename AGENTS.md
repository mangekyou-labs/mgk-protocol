# AGENTS.md

- The default branch is `master`. Base branches and worktrees on `origin/master`, target PRs at `master`, and diff against `origin/master`.
- Keep dependencies flowing one way: `programs/common` → `perps-matcher` → `perps-core`, with `oracle` standalone; `@mgk/sdk` → `apps/web` and `apps/indexer`. Apps never import from each other.
- Program IDs live only in `programs/common/src/program_ids.rs`. Read them from there; never paste an address into another file.
- `deployments/devnet.json` is the single source for cluster, registry, instrument, oracle, insurance and maker addresses and the start slot, with a test keeping its program IDs in sync with `program_ids.rs`. Entries not yet deployed are explicit `{"status":"pending"}` placeholders; schema in `deployments/manifest.schema.json`, tests in `cargo test -p mgk-deployment`.
- Never print secrets or RPC keys, and never share an RPC key between two live services.

## Skills

- Before Solana work (writing or reviewing a program, account layout, CPIs, PDAs, compute-unit cuts, LiteSVM/Mollusk/Surfpool tests, devnet deploys, client transactions), run the `solana-dev` skill. Where it suggests Anchor, follow this repo's Pinocchio conventions below.
- Before writing tests, run the `tdd` skill.

## Reading Code

Whole-file reads of large files are the main token cost and get dropped at compaction.

1. Locate before reading: `codegraph node <symbol>` for a definition, `codegraph callers <symbol>` for its call sites, `grep -n` for strings and non-code files.
2. Read only the slice you need with `offset` and `limit`.
3. After compaction, re-read only the range you are editing.
4. CodeGraph indexes the checkout it was initialised in. In a `.worktrees/*` folder, run `codegraph init -y --local-only .` there before the first query.

## Branch Names

- Use `type/short-description` (for example `fix/indexer-resumable-replay`), with the same types as commits.
- For a ticket, use `feature-issue-<n>-<word>`.

## Commits and PR Titles

- Use `type(scope): summary`, with type one of `feat`, `fix`, `docs`, `chore`, `refactor`, `test`. Scope is the crate or package (`perps-core`, `indexer`, `web`, `sdk`).
- Grant materials stay out of the repo; never commit them.

## Style Guide

### General Principles

- Validate untrusted input once at the boundary that owns it (program entrypoint, RPC response, HTTP handler) and pass typed values inward. Do not re-check what the type already guarantees.
- Before adding complexity for a speculative race or security edge case, explain the failure mode, likelihood and cost, and get the user's buy-in.
- Inline single-use logic; extract a helper only when it is reused or names a real concept.
- Comment non-obvious constraints and surprising behaviour only.

### Rust (on-chain programs)

- Pinocchio only: raw `pinocchio::entrypoint!()`, no Anchor macros, IDL or `anchor-spl`.
- Two layers per program. `entrypoint.rs` deserializes bytes and validates accounts with the `mgk-common` helpers; the `instructions` module holds business logic on already-validated types.
- Single-byte discriminators: dispatch on `instruction_data[0]`. Add an instruction by appending a new byte to the match in `entrypoint.rs`; never renumber an existing one.
- Errors use the shared `MgkError` enum in `programs/common/src/error.rs`, cast to `u64` for entrypoint returns. Append new variants; never reuse or renumber a code. Ranges: 0–99 common, 100–199 router, 200–299 slab, 300–399 matching, 400–499 risk, 500–599 anti-toxicity, 600–699 perps-core (600–602 core, 603–606 DFBA, 607–612 reserve and insurance per ADR 0003).
- Shared math (widening multiplies, rounding divisions, VWAP) lives in `programs/common/src/math.rs`. Reuse it instead of re-deriving rounding in a program.
- Keep programs `no_std` on SBF via `#[cfg_attr(target_os = "solana", no_std)]` so they also build for native tests.
- Account structs can lay out differently on host and SBF: SBF aligns `u128`/`i128` to 8, the host to 16. Structs with 128-bit fields carry explicit padding so each such field sits at a 16-aligned offset, pinned by compile-time `offset_of!` asserts that both `cargo build` and `cargo build-sbf` evaluate. Update those asserts when changing a struct.
- Every account starts with an 8-byte `AccountHeader` (`programs/common/src/layout.rs`): discriminator, layout version, 6 reserved bytes. The loaders reject a wrong discriminator, including zeroed accounts, with `InvalidAccountDiscriminator` (8) and a wrong version with `UnsupportedLayoutVersion` (9). A new account type needs a discriminator in `layout::discriminator` and an `AccountLayout` impl.

### TypeScript (`mgk-frontend`)

- Decode on-chain accounts through `@mgk/sdk`, never with ad-hoc byte offsets in apps.
- Prefer `const`, early returns and inferred types; avoid `any`.

## Testing

- Rust tests live inline in `#[cfg(test)] mod tests` blocks beside the code. SBF lifecycle tests live in `programs/perps-core/tests/`.
- Test the real implementation. Mock only at external boundaries such as RPC.
- Run frontend tests from the package, via `pnpm -F <package> test`, never from the repo root.
- A bug fix starts with a test that fails on the bug.

## Checks

Run the checks for what you touched, in this order. CI (`.github/workflows/`) is the source of truth when it disagrees with local results.

Programs:

```sh
cargo clippy --all-targets --all-features -- -D warnings   # warnings are errors
cargo test --all-features                                  # or: cargo test -p <crate>
cargo build-sbf --tools-version v1.52                      # pinned toolchain, matches CI
BPF_OUT_DIR="$PWD/target/deploy" cargo test -p mgk-perps-core --test lifecycle --features host-hash
```

The lifecycle tests load the built SBF programs and skip without `BPF_OUT_DIR`. Clippy and tests need a recent stable toolchain (`cargo +stable ...`); the Solana toolchain behind `cargo build-sbf` is older.

Frontend (from `mgk-frontend/`):

```sh
pnpm -F @mgk/sdk build                # web and indexer consume the built SDK
pnpm -F <indexer|web> typecheck
pnpm -F <indexer|web> test
pnpm -F web lint
```

## SBF Build

- `.cargo/config.toml` sets `sbpf-linker` as the BPF linker; `sbf-solana-solana.json` is a custom LLVM target spec. Do not swap the linker to fix a build error.
- `Cargo.lock` is checked in despite `.gitignore`, for reproducible builds. Commit lockfile changes with the change that caused them.

## Deploying the Indexer

- After an indexer change merges, deploy it yourself; don't ask. Live services run in the backup Render workspace: load `BACKUP_RENDER_API_KEY` from the root `.env` (gitignored), find the `mgk-indexer` service ID with `GET https://api.render.com/v1/services?name=mgk-indexer`, then `POST /v1/services/<id>/deploys` with `{"commitId": "<merged sha>"}`. Passing the SHA deploys the right code whichever branch the service tracks.
- The deploy is done when it reports `live` and the service's `/api/healthz` shows the new code's behaviour.
- `mgk-keeper`, `mgk-oracle` and `mgk-maker` move funds; the user deploys those.
- The old workspace's services (`MIGRATE_RENDER_API_KEY`) are suspended. Never resume or deploy them.

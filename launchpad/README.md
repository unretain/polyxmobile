# Polyx Launchpad + PolyxSwap

One **original** Anchor program: a bonding-curve token launch that graduates
into a general AMM (PolyxSwap) compiled into the same binary. Both halves implement the standard constant-product mechanism
(`x·y=k`) from scratch; neither half is derived from anyone's source. Every economic
parameter is configurable at `initialize`.

**Zero protocol fee anywhere** — no platform fee, no cut of a trade, nothing to
us, on the curve or on a pool. There is no address we could collect from.

Two fees exist, and neither is ours:

| fee | rate | who sets it | who is paid |
|---|---|---|---|
| creator fee | 0–500 bps (0–5%) | the launcher, at `create`, immutable after | that creator |
| LP fee | 30 bps (0.30%), fixed | nobody — a program constant | whoever holds LP tokens |

The **creator fee** applies on the curve and on the pool after graduation. Pass 0
for a launch that charges nothing at all; the app defaults to 0.5%. Fees round
up, as pump's do, so no trade is too small to pay them. On a buy the fee is
charged on top of what the curve receives (pump's split), so buys and sells pay
the same rate.

On the curve the fee is **never paid to the creator's wallet during a trade**: it
accrues in `creator_fee_accrued` on the curve PDA and the creator withdraws it
with `claim_curve_fees`, before or after graduation. Paying a wallet mid-trade
let a drained creator wallet freeze every buy and sell on the coin.

The **LP fee** applies only on a pool, because only a pool has liquidity
providers. It is not configurable: one rate for every Polyx pool means one quote
for every Polyx pool, which is what an aggregator needs, and it cannot be zeroed
by a pool creator who would rather strand depth he does not own. The AMM has no
LP fee switch at all — it is `amm::LP_FEE_BPS`.

### How an LP is actually paid

The LP fee is **retained in the reserves, not paid out**. A swap credits
`amount_in - creator_fee` to the reserve but prices the output against
`amount_in - creator_fee - lp_fee`, so `k` strictly grows and every LP token
redeems for more than it did before. `lp_supply` does not move, so the whole
gain lands on the holders. There is no claim instruction and no extra account.

`amm::math::quote` is the single reference implementation of this.
`launchpad/jupiter` and `apps/web/src/lib/polyxSwap.ts` mirror it; if it
changes, they change, or a quote stops matching a fill.

## One program, two halves

The AMM used to be its own program. It is now compiled into the launchpad:
one program ID, one binary, one rent deposit instead of two, and graduation
writes the pool directly instead of going through a CPI. It is still a general
AMM — any pair, anyone can add or remove liquidity — just served from the same
address as the curve.

| | |
|---|---|
| `programs/polyx-launchpad` | the program. `CCkwT5o6ieiyxuJvMJNtmrVe1tBwKU7sK47QLCnfTgL4` |
| `programs/polyx-launchpad/src/amm.rs` | the AMM's math and transfer helpers. Its handlers and accounts are in `lib.rs`, because Anchor's `#[program]` needs them at the crate root |
| `jupiter/` | the aggregator adapter (its own crate — see its README) |
| `tests/` | integration tests, run with `anchor test` |

PolyxSwap does not care where a pool came from. Anyone can open a pool for any
pair, anyone can add or remove liquidity. Pool addresses are a function of the
bytewise-sorted pair, so one pair cannot become two pools with half the depth in
each. Both sides are token accounts — SOL is wrapped SOL — and each side carries
its own token program, because our own main pair is legacy wSOL against a
Token-2022 launch mint.

The creator fee accrues against a counter **inside** the pool rather than being
pushed to a wallet mid-swap, and `reserve_a`/`reserve_b` exclude it. So a swap
needs no extra writable account, a quote is exact, and the invariant is:

```
vault_a.amount >= pool.reserve_a + pool.creator_fees_a
```

The program checks it on-chain at the end of every instruction that moves pool
tokens (`VaultShort`), so a counter bug can never pay LP money out as fees.

Public pools only accept plain mints: legacy SPL, or Token-2022 with nothing but
metadata extensions. Transfer fees, permanent delegates, hooks, pausable or
default-frozen mints would let an issuer move vault balances behind the
counters. PumpSwap enforces the same set.

**No pool is ever empty.** `create_pool` makes its first deposit in the same
instruction (the creator signs and deposits), graduation's `open_pool` seeds
from the curve in the same instruction, and `add_liquidity` refuses an empty
pool. An empty pool could be seeded with dust by anyone, at any price.

## Lifecycle

```
initialize                  once, by authority — sets curve params
  → create                  mint fixed supply into the curve vault, lock supply,
                            open trading, record the creator's chosen fee
  → buy / sell              constant-product curve on virtual reserves,
                            slippage-guarded (a buy needs a nonzero minimum),
                            creator fee accrued on the curve
  → (auto) graduate         when the last token sells (real_token_reserves
                            hits 0), as on pump, the curve flips `complete` —
                            which blocks buy AND sell
  → prepare_migration       wrap the raised SOL (the AMM is token/token)
  → open_pool               create the PolyxSwap pool AND deposit everything
                            the curve holds, in one instruction, naming the
                            launch's own creator as fee payee. The LP it earns
                            is counted in lp_supply but never minted, so no
                            token exists that could withdraw it: burned by
                            construction, as PumpSwap burns graduated LP.
                            Closes the curve's empty wSOL account.
  → swap        trade the pool forever, no protocol fee;
                            30 bps stays in the reserves for the LPs
  → add_liquidity / remove_liquidity   anyone can deepen it
```

Graduation is two instructions, both permissionless, and the crank sends them
as **one transaction** with a raised compute limit. That matters: if they land
separately, a coin sits `complete` — buy and sell both blocked — with no pool to
trade on, and the window lasts until whatever stopped gets retried. Atomically,
either the coin is on the curve or it is on a pool, never in between.

They stay two separate instructions so that a coin which somehow did stop
half-way can still be finished. The crank falls back to stepping through them one
at a time, resuming from on-chain state, if the batch will not fit or will not
land.

### Something has to call them

`complete` blocks buy and sell, so a graduated coin cannot trade until
`open_pool` has run. Permissionless means anyone *may* do it and therefore
nobody *will*. The operator is `apps/api/src/services/launchpadCrank.ts`, off
unless `POLYX_CRANK_ENABLED=true` with a funded signer. Without it, graduating
coins stop trading with their raised SOL stuck in the curve PDA.

## Suggested default economics (configurable at `initialize`)

6-decimal token:

| Param | Suggested value |
|---|---|
| token_total_supply | 1_000_000_000 × 10^6 |
| initial_virtual_token_reserves | 1_073_000_000 × 10^6 |
| initial_virtual_sol_reserves | 30 × 10^9 (30 SOL) |
| initial_real_token_reserves | 793_100_000 × 10^6 |
| graduation_sol_lamports | 85 × 10^9 (85 SOL) |

Graduation now triggers when the curve's last token sells, exactly as on pump,
so nothing unsold can ever be handed to the pool and the threshold no longer
decides when a coin graduates. It is still validated and snapshotted (below),
which keeps it meaningful as a reference figure.

**85 SOL is enforced, not suggested.** 793.1M is exactly `1.073B × 85/115` — the
point at which the curve sells out — and `InitializeParams::validate` computes
that sellout point on-chain and rejects any threshold outside `[98%, 100%]` of
it. Graduate earlier and the pool opens below the curve's exit price, because
migration hands it the unsold tokens on top of the reserved allocation:

| graduation | sold | pool receives | pool price ÷ curve exit |
|---|---|---|---|
| 0.5 SOL | 17.6M (2.2%) | 982.4M + 0.5 SOL | **0.0176** |
| 5 SOL | 153.3M (19.3%) | 846.7M + 5 SOL | 0.1552 |
| 25 SOL | 487.7M (61.5%) | 512.3M + 25 SOL | 0.5193 |
| 85 SOL | 793.1M (100%) | 206.9M + 85 SOL | **0.9999** |

The band means 0.5 SOL can no longer be configured at all. The **devnet global
is still on the old 0.5 SOL value**, set before the check existed;
`set_launch_params` (authority only, same validation) moves it to 85 SOL, and
reaching devnet needs a redeploy since that instruction is new.

Each curve snapshots its threshold at `create`, and `buy` reads it from there,
so re-pointing the global only affects future launches. A coin already trading
keeps the terms it launched under.

## Building and testing

Devnet, testnet and mainnet only accept new deployments built as **SBPF v3**
(SBPF v0-v2 deployment is disabled cluster-wide), which rules out Solana
Playground (Solana 1.17 tools, v0 only). Build with Agave's `cargo build-sbf`
(4.x defaults to `--arch v3`; the ELF header's `e_flags` reads 3). Host unit
tests need Rust 1.86 (solana-program 1.18); the Jupiter adapter needs a modern
stable, pinned in its own `rust-toolchain.toml`.

```sh
cargo test --workspace --lib                       # math — 28 tests
cd programs/polyx-launchpad && cargo build-sbf     # v3 .so
solana-test-validator --upgradeable-program <ID> <so> <authority>
ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=<key> \
  npx ts-mocha -p ./tsconfig.json -t 1000000 'tests/**/*.ts'   # integration — 44 tests
cd jupiter && cargo test                           # adapter, incl. quote parity — 6 tests
```

The tests read `target/idl/polyx_launchpad.json`. Anchor CLI 1.x cannot build
this 0.30 program's IDL; print it with
`cargo test -p polyx-launchpad --features idl-build __anchor_private_print_idl -- --show-output`
(with `ANCHOR_IDL_BUILD_PROGRAM_PATH` set) and merge the sections.

Two runtime rules the integration tests caught:

- **No CPI after a direct lamport move in the same instruction.** The runtime
  only syncs the accounts a CPI names, so it sees the credit without the debit
  and fails the instruction as unbalanced. `prepare_migration` therefore only
  moves the raised SOL into the wSOL account, and `open_pool` runs
  `sync_native` first thing.
- **4 KB stack frame.** `init_if_needed` on the pool vaults pushed
  `CreatePool`'s account validation to 4.6 KB. The vaults are now required to
  exist; every client creates them in the same transaction with the ATA
  program's idempotent create, so pre-creating them still can't block a pool.

## Before mainnet — non-negotiable

These programs custody user funds. Before touching real SOL:

1. **Run `anchor test`.** The unit tests cover the math; the integration tests
   in `tests/` have never been executed against a validator, because there is no
   Anchor or Solana CLI on the machine they were written on.
2. Run the whole path on devnet: create → buy out the curve → both
   graduation steps → swap → add and remove liquidity → claim fees.
3. `initialize` with **85 SOL**. `validate` enforces the band;
   `set_launch_params` re-points it for future launches afterwards.
4. Back up `target/deploy/polyx_launchpad-keypair.json` — it is gitignored and
   is the only way to ever upgrade the program. Then decide who holds its
   upgrade authority (a multisig is the safer default).
5. Get a **third-party audit**. Rounding direction and PDA/authority checks are
   the classic ways bonding-curve and AMM programs get drained.

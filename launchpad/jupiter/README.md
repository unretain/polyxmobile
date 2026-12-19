# jupiter-polyx-swap

The adapter Jupiter runs to route swaps through PolyxSwap. Implements
`jupiter_amm_interface::Amm` (v0.6.1) against the AMM inside the `polyx-launchpad` program.

```
cargo test        # 6 tests: layout, decode, quote parity, refusals
```

## Why this crate is separate from the programs

It is deliberately **not** a member of the Anchor workspace next door, and it
does not depend on the `polyx-launchpad` crate.

Jupiter's interface pulls the `solana-*` 2.x crates. An Anchor 0.30 program pins
`solana-program` 1.18. Those cannot resolve in one dependency graph, so the pool
layout is decoded here by explicit byte offsets instead. The
`layout_matches_the_program` test asserts the offsets are contiguous and end
exactly at `Pool::LEN` — if someone adds a field to the on-chain `Pool`, that
test fails rather than this crate silently decoding garbage.

It also needs a newer rustc than the programs do (`rust-toolchain.toml` pins
`stable`; the programs stay on 1.86).

### The pinned solana versions

`jupiter-amm-interface` 0.6.1 declares all of its solana dependencies as `>=2`
with no upper bound, so cargo resolves 4.x/5.x — where
`encode_ui_account`/`UiAccount` have moved and the interface stops compiling.
`Cargo.toml` caps the family at 2.x. The lockfile additionally pins the
transitive copies down; if you regenerate it from scratch you will need to redo
that:

```sh
for p in solana-account-decoder:2.3.13 solana-account:2.2.1 \
         solana-clock:2.2.3 solana-instruction:2.3.3 solana-pubkey:2.4.0; do
  name=${p%%:*}; want=${p##*:}
  cargo update -p "$name" --precise "$want"
done
```

## Quote parity

Jupiter's test kit snapshots a live pool, calls `quote`, executes the real swap
in LiteSVM, and requires the resulting token balance changes to match the quote
**exactly**. PolyxSwap is built so that is achievable:

- the creator fee accrues against a counter *inside* the pool account instead of
  being pushed to a wallet mid-swap, so there is no extra writable account and
  no balance we cannot see;
- `reserve_a`/`reserve_b` exclude unclaimed fees, so the pool account alone
  reproduces the program's arithmetic;
- `get_accounts_to_update` returns the pool plus the two mints — the mints only
  so their `owner` tells us which token program each side lives on, which a
  pool straddling legacy wSOL and Token-2022 cannot assume.

`math::fee_of` and `math::amount_out` here mirror `amm::math` in `programs/polyx-launchpad/src/amm.rs` line for
line, in the same order, with the same rounding. Changing one without the other
is what a parity failure looks like.

## Before this can actually route: the `Swap` variant

`get_swap_and_account_metas` currently returns **`Swap::Heaven { a_to_b }`** as a
placeholder.

`jupiter_amm_interface::Swap` is a closed enum with one variant per integrated
DEX. There is no generic or custom variant — Jupiter adds
`Swap::PolyxSwap { a_to_b }` when they accept the integration. `Heaven` is
borrowed only because it has the identical shape, which keeps this crate
compiling and its tests meaningful.

**Do not ship a routed swap against the placeholder.** It would encode a Heaven
swap and hit the wrong program. Replace it with `Swap::PolyxSwap { a_to_b }` as
soon as the variant lands.

## Submission checklist

Per Jupiter's own docs, the process is self-serve but gated:

1. Implement the `Amm` trait. ✅ this crate
2. Pass `jupiter-amm-test-kit` parity against a live pool. ⬜ needs a deployed
   program with a funded pool — not possible until PolyxSwap is on mainnet
3. Security and code-health review. ⬜
4. Demonstrate traction. ⬜ this is the real gate: one Jupiter page cites a
   **$500,000 minimum DEX TVL**, an older page says $500 per market. The figures
   conflict across their docs — confirm the current number with Jupiter before
   planning around either
5. Submit via their AMM integrators support form, and get `Swap::PolyxSwap`
   merged into the interface. ⬜

Steps 2 and 4 are not code problems. Until there is a mainnet deployment with
real liquidity, this crate is ready and waiting rather than usable.

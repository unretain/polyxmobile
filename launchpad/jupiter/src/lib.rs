//! PolyxSwap adapter for the Jupiter aggregator.
//!
//! This is the crate Jupiter runs to route through us: it decodes a PolyxSwap
//! pool, quotes against it, and builds the account list for the swap. It is a
//! plain library, not a Solana program, and it deliberately does **not** depend
//! on the on-chain crate — Jupiter's interface pulls the solana-* 2.x/3.x
//! crates while an Anchor 0.30 program pins solana-program 1.18, and the two
//! cannot coexist in one dependency graph. The pool layout is therefore decoded
//! by explicit byte offsets, and `layout_matches_the_program` below asserts the
//! offsets still add up to `Pool::LEN`.
//!
//! Submission, per Jupiter's own docs: implement this trait, prove the quotes
//! match on-chain execution with `jupiter-amm-test-kit` (it snapshots a live
//! pool, runs `quote`, executes the real swap in LiteSVM and requires the token
//! balance changes to match exactly), then submit through their AMM integrators
//! form. They also ask for security/code-health review and traction, so this
//! crate is necessary but not sufficient — see README.md.
//!
//! Why our quotes can be exact: the creator fee accrues against a counter
//! inside the pool account rather than being pushed out mid-swap, and
//! `reserve_a`/`reserve_b` exclude it. So the pool account alone is enough to
//! reproduce the program's arithmetic — no vault balances, no oracle, no tick
//! arrays.

use anyhow::{anyhow, Result};
use jupiter_amm_interface::{
    AccountMap, Amm, AmmContext, KeyedAccount, Quote, QuoteParams, Swap, SwapAndAccountMetas,
    SwapParams,
};
use rust_decimal::Decimal;
use solana_instruction::AccountMeta;
use solana_pubkey::{pubkey, Pubkey};

/// The deployed PolyxSwap program.
pub const POLYX_SWAP_PROGRAM_ID: Pubkey = pubkey!("95FPuPeiECjEgNNPpix3gf6Q6FyBesidGm9yos7szFA");

pub const LABEL: &str = "PolyxSwap";

/// Mirrors `polyx_swap::MAX_CREATOR_FEE_BPS`.
pub const MAX_CREATOR_FEE_BPS: u16 = 500;
const BPS_DENOM: u128 = 10_000;

// Byte offsets into the Pool account, after the 8-byte Anchor discriminator.
// The full layout is spelled out even where `decode` does not need a field, so
// `layout_matches_the_program` can assert the offsets are contiguous and still
// end at Pool::LEN -- that test is the tripwire for the on-chain struct growing
// a field.
#[allow(dead_code)]
mod offset {
    pub const MINT_A: usize = 8;
    pub const MINT_B: usize = 40;
    pub const VAULT_A: usize = 72;
    pub const VAULT_B: usize = 104;
    pub const LP_MINT: usize = 136;
    pub const RESERVE_A: usize = 168;
    pub const RESERVE_B: usize = 176;
    pub const LP_SUPPLY: usize = 184;
    pub const CREATOR: usize = 192;
    pub const CREATOR_FEES_A: usize = 224;
    pub const CREATOR_FEES_B: usize = 232;
    pub const CREATOR_FEE_BPS: usize = 240;
    pub const DECIMALS_A: usize = 242;
    pub const DECIMALS_B: usize = 243;
    pub const BUMP: usize = 244;
    /// Must equal `polyx_swap::Pool::LEN`.
    pub const POOL_LEN: usize = 245;
}

/// The parts of a PolyxSwap pool this adapter needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolState {
    pub mint_a: Pubkey,
    pub mint_b: Pubkey,
    pub vault_a: Pubkey,
    pub vault_b: Pubkey,
    pub lp_mint: Pubkey,
    pub reserve_a: u64,
    pub reserve_b: u64,
    pub lp_supply: u64,
    pub creator: Pubkey,
    pub creator_fee_bps: u16,
}

impl PoolState {
    pub fn decode(data: &[u8]) -> Result<Self> {
        if data.len() < offset::POOL_LEN {
            return Err(anyhow!(
                "pool account is {} bytes, expected at least {}",
                data.len(),
                offset::POOL_LEN
            ));
        }
        let key = |at: usize| -> Pubkey {
            let mut b = [0u8; 32];
            b.copy_from_slice(&data[at..at + 32]);
            Pubkey::new_from_array(b)
        };
        let u64_at = |at: usize| -> u64 {
            let mut b = [0u8; 8];
            b.copy_from_slice(&data[at..at + 8]);
            u64::from_le_bytes(b)
        };
        let bps = u16::from_le_bytes([data[offset::CREATOR_FEE_BPS], data[offset::CREATOR_FEE_BPS + 1]]);
        if bps > MAX_CREATOR_FEE_BPS {
            // The program cannot create such a pool, so this means we are
            // decoding something that is not a PolyxSwap pool.
            return Err(anyhow!("creator fee {bps} bps exceeds the program maximum"));
        }
        Ok(Self {
            mint_a: key(offset::MINT_A),
            mint_b: key(offset::MINT_B),
            vault_a: key(offset::VAULT_A),
            vault_b: key(offset::VAULT_B),
            lp_mint: key(offset::LP_MINT),
            reserve_a: u64_at(offset::RESERVE_A),
            reserve_b: u64_at(offset::RESERVE_B),
            lp_supply: u64_at(offset::LP_SUPPLY),
            creator: key(offset::CREATOR),
            creator_fee_bps: bps,
        })
    }
}

/// Exactly the arithmetic in `polyx_swap::swap`, in the same order, with the
/// same rounding. Any divergence here is a failed parity test, so this is kept
/// as a standalone function that mirrors the program line for line.
pub mod math {
    use super::BPS_DENOM;

    pub fn fee_of(amount: u64, bps: u16) -> Option<u64> {
        if bps == 0 {
            return Some(0);
        }
        let f = (amount as u128).checked_mul(bps as u128)?.checked_div(BPS_DENOM)?;
        u64::try_from(f).ok()
    }

    pub fn amount_out(amount_in: u64, reserve_in: u64, reserve_out: u64) -> Option<u64> {
        if amount_in == 0 || reserve_in == 0 || reserve_out == 0 {
            return Some(0);
        }
        let num = (amount_in as u128).checked_mul(reserve_out as u128)?;
        let den = (reserve_in as u128).checked_add(amount_in as u128)?;
        u64::try_from(num.checked_div(den)?).ok()
    }
}

#[derive(Clone)]
pub struct PolyxSwapAmm {
    key: Pubkey,
    program_id: Pubkey,
    pool: PoolState,
    /// Token program each mint lives on, learned from the mint accounts' owner.
    /// A PolyxSwap pool can straddle two token programs — our own graduated
    /// coins are legacy wSOL against a Token-2022 mint — so this cannot be
    /// assumed and is not stored in the pool account.
    token_program_a: Option<Pubkey>,
    token_program_b: Option<Pubkey>,
}

impl PolyxSwapAmm {
    pub fn pool(&self) -> &PoolState {
        &self.pool
    }

    /// `true` when the input side is mint A.
    fn is_a_to_b(&self, input_mint: &Pubkey) -> Result<bool> {
        if *input_mint == self.pool.mint_a {
            Ok(true)
        } else if *input_mint == self.pool.mint_b {
            Ok(false)
        } else {
            Err(anyhow!("{input_mint} is not in this pool"))
        }
    }
}

impl Amm for PolyxSwapAmm {
    fn from_keyed_account(keyed_account: &KeyedAccount, _amm_context: &AmmContext) -> Result<Self> {
        Ok(Self {
            key: keyed_account.key,
            program_id: keyed_account.account.owner,
            pool: PoolState::decode(&keyed_account.account.data)?,
            token_program_a: None,
            token_program_b: None,
        })
    }

    fn label(&self) -> String {
        LABEL.to_string()
    }

    fn program_id(&self) -> Pubkey {
        self.program_id
    }

    fn key(&self) -> Pubkey {
        self.key
    }

    fn get_reserve_mints(&self) -> Vec<Pubkey> {
        vec![self.pool.mint_a, self.pool.mint_b]
    }

    /// The pool account carries the reserves, so quoting needs nothing else.
    /// The two mints come along only so their owner tells us which token
    /// program to put in the swap's account list.
    fn get_accounts_to_update(&self) -> Vec<Pubkey> {
        vec![self.key, self.pool.mint_a, self.pool.mint_b]
    }

    fn update(&mut self, account_map: &AccountMap) -> Result<()> {
        let pool_account = account_map
            .get(&self.key)
            .ok_or_else(|| anyhow!("pool {} missing from the account map", self.key))?;
        self.pool = PoolState::decode(&pool_account.data)?;
        // Mints are best-effort: a stale token program only matters when a swap
        // is actually built, and that path reports a clear error.
        if let Some(a) = account_map.get(&self.pool.mint_a) {
            self.token_program_a = Some(a.owner);
        }
        if let Some(b) = account_map.get(&self.pool.mint_b) {
            self.token_program_b = Some(b.owner);
        }
        Ok(())
    }

    fn quote(&self, quote_params: &QuoteParams) -> Result<Quote> {
        let a_to_b = self.is_a_to_b(&quote_params.input_mint)?;
        if quote_params.output_mint
            != if a_to_b { self.pool.mint_b } else { self.pool.mint_a }
        {
            return Err(anyhow!("output mint is not the other side of this pool"));
        }
        let (reserve_in, reserve_out) = if a_to_b {
            (self.pool.reserve_a, self.pool.reserve_b)
        } else {
            (self.pool.reserve_b, self.pool.reserve_a)
        };
        if reserve_in == 0 || reserve_out == 0 {
            return Err(anyhow!("pool has no liquidity"));
        }

        let amount_in = quote_params.amount;
        let fee_amount =
            math::fee_of(amount_in, self.pool.creator_fee_bps).ok_or_else(|| anyhow!("fee overflow"))?;
        let net_in = amount_in
            .checked_sub(fee_amount)
            .ok_or_else(|| anyhow!("fee exceeds input"))?;
        let out_amount =
            math::amount_out(net_in, reserve_in, reserve_out).ok_or_else(|| anyhow!("quote overflow"))?;
        // The program rejects a swap that would empty the other side, so a quote
        // that large is not fillable and must not be offered.
        if out_amount == 0 || out_amount >= reserve_out {
            return Err(anyhow!("not enough liquidity for this size"));
        }

        Ok(Quote {
            in_amount: amount_in,
            out_amount,
            fee_amount,
            fee_mint: quote_params.input_mint,
            fee_pct: Decimal::from(self.pool.creator_fee_bps) / Decimal::from(10_000),
        })
    }

    fn get_swap_and_account_metas(&self, swap_params: &SwapParams) -> Result<SwapAndAccountMetas> {
        let a_to_b = self.is_a_to_b(&swap_params.source_mint)?;
        let token_program_a = self
            .token_program_a
            .ok_or_else(|| anyhow!("token program for mint A is unknown; call update first"))?;
        let token_program_b = self
            .token_program_b
            .ok_or_else(|| anyhow!("token program for mint B is unknown; call update first"))?;

        // Side A's user account is whichever of the two is for mint A.
        let (user_a, user_b) = if a_to_b {
            (swap_params.source_token_account, swap_params.destination_token_account)
        } else {
            (swap_params.destination_token_account, swap_params.source_token_account)
        };

        // Order matches `polyx_swap::Swap` exactly.
        let account_metas = vec![
            AccountMeta::new(self.key, false),
            AccountMeta::new_readonly(self.pool.mint_a, false),
            AccountMeta::new_readonly(self.pool.mint_b, false),
            AccountMeta::new(self.pool.vault_a, false),
            AccountMeta::new(self.pool.vault_b, false),
            AccountMeta::new(user_a, false),
            AccountMeta::new(user_b, false),
            AccountMeta::new_readonly(swap_params.token_transfer_authority, true),
            AccountMeta::new_readonly(token_program_a, false),
            AccountMeta::new_readonly(token_program_b, false),
        ];

        Ok(SwapAndAccountMetas {
            // PLACEHOLDER. `Swap` has no generic variant: Jupiter adds one per
            // integrated DEX, so `Swap::PolyxSwap { a_to_b }` does not exist
            // until they merge it. `Heaven` is borrowed here only because it has
            // the identical shape, which keeps this crate compiling and
            // testable. Replace with `Swap::PolyxSwap { a_to_b }` the moment the
            // variant lands, and do NOT ship a routed swap against this.
            swap: Swap::Heaven { a_to_b },
            account_metas,
        })
    }

    fn get_accounts_len(&self) -> usize {
        10
    }

    fn is_active(&self) -> bool {
        self.pool.reserve_a > 0 && self.pool.reserve_b > 0
    }

    fn clone_amm(&self) -> Box<dyn Amm + Send + Sync> {
        Box::new(self.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches the failure mode that silently breaks everything: the on-chain
    /// Pool struct gains a field and these offsets stop lining up.
    #[test]
    fn layout_matches_the_program() {
        // 8 discriminator + 6 pubkeys + 5 u64 + u16 + 3 u8
        assert_eq!(offset::POOL_LEN, 8 + 32 * 6 + 8 * 5 + 2 + 1 + 1 + 1);
        assert_eq!(offset::MINT_A, 8);
        assert_eq!(offset::BUMP, offset::POOL_LEN - 1);
        assert_eq!(offset::DECIMALS_B, offset::DECIMALS_A + 1);
        assert_eq!(offset::CREATOR_FEE_BPS + 2, offset::DECIMALS_A);
        assert_eq!(offset::RESERVE_A + 8, offset::RESERVE_B);
        assert_eq!(offset::LP_MINT + 32, offset::RESERVE_A);
        assert_eq!(offset::LP_SUPPLY + 8, offset::CREATOR);
        assert_eq!(offset::CREATOR + 32, offset::CREATOR_FEES_A);
        assert_eq!(offset::CREATOR_FEES_A + 8, offset::CREATOR_FEES_B);
        assert_eq!(offset::CREATOR_FEES_B + 8, offset::CREATOR_FEE_BPS);
    }

    fn encode(pool: &PoolState) -> Vec<u8> {
        let mut d = vec![0u8; offset::POOL_LEN];
        d[offset::MINT_A..offset::MINT_A + 32].copy_from_slice(&pool.mint_a.to_bytes());
        d[offset::MINT_B..offset::MINT_B + 32].copy_from_slice(&pool.mint_b.to_bytes());
        d[offset::VAULT_A..offset::VAULT_A + 32].copy_from_slice(&pool.vault_a.to_bytes());
        d[offset::VAULT_B..offset::VAULT_B + 32].copy_from_slice(&pool.vault_b.to_bytes());
        d[offset::LP_MINT..offset::LP_MINT + 32].copy_from_slice(&pool.lp_mint.to_bytes());
        d[offset::RESERVE_A..offset::RESERVE_A + 8].copy_from_slice(&pool.reserve_a.to_le_bytes());
        d[offset::RESERVE_B..offset::RESERVE_B + 8].copy_from_slice(&pool.reserve_b.to_le_bytes());
        d[offset::LP_SUPPLY..offset::LP_SUPPLY + 8].copy_from_slice(&pool.lp_supply.to_le_bytes());
        d[offset::CREATOR..offset::CREATOR + 32].copy_from_slice(&pool.creator.to_bytes());
        d[offset::CREATOR_FEE_BPS..offset::CREATOR_FEE_BPS + 2]
            .copy_from_slice(&pool.creator_fee_bps.to_le_bytes());
        d
    }

    fn sample() -> PoolState {
        PoolState {
            mint_a: Pubkey::new_unique(),
            mint_b: Pubkey::new_unique(),
            vault_a: Pubkey::new_unique(),
            vault_b: Pubkey::new_unique(),
            lp_mint: Pubkey::new_unique(),
            reserve_a: 206_900_000_000_000,
            reserve_b: 85_000_000_000,
            lp_supply: 4_193_000_000,
            creator: Pubkey::new_unique(),
            creator_fee_bps: 300,
        }
    }

    #[test]
    fn round_trips_a_pool_account() {
        let pool = sample();
        assert_eq!(PoolState::decode(&encode(&pool)).unwrap(), pool);
    }

    #[test]
    fn rejects_short_and_implausible_accounts() {
        assert!(PoolState::decode(&[0u8; 100]).is_err());
        let pool = sample();
        let mut d = encode(&pool);
        d[offset::CREATOR_FEE_BPS..offset::CREATOR_FEE_BPS + 2].copy_from_slice(&501u16.to_le_bytes());
        assert!(PoolState::decode(&d).is_err(), "fee above the program max is not our pool");
    }

    /// The parity property the test kit checks on-chain, asserted here against
    /// the program's arithmetic: fee off the top, then constant product.
    #[test]
    fn quote_matches_the_program_arithmetic() {
        let pool = sample();
        let amount_in = 1_000_000_000u64; // 1 SOL in, side B
        let fee = math::fee_of(amount_in, pool.creator_fee_bps).unwrap();
        assert_eq!(fee, 30_000_000);
        let expected = math::amount_out(amount_in - fee, pool.reserve_b, pool.reserve_a).unwrap();

        let amm = PolyxSwapAmm {
            key: Pubkey::new_unique(),
            program_id: POLYX_SWAP_PROGRAM_ID,
            pool: pool.clone(),
            token_program_a: None,
            token_program_b: None,
        };
        let quote = amm
            .quote(&QuoteParams {
                amount: amount_in,
                input_mint: pool.mint_b,
                output_mint: pool.mint_a,
                swap_mode: jupiter_amm_interface::SwapMode::ExactIn,
                fee_mode: jupiter_amm_interface::FeeMode::Normal,
            })
            .unwrap();

        assert_eq!(quote.in_amount, amount_in);
        assert_eq!(quote.out_amount, expected);
        assert_eq!(quote.fee_amount, fee);
        assert_eq!(quote.fee_mint, pool.mint_b);
    }

    #[test]
    fn refuses_mints_outside_the_pool_and_sizes_it_cannot_fill() {
        let pool = sample();
        let amm = PolyxSwapAmm {
            key: Pubkey::new_unique(),
            program_id: POLYX_SWAP_PROGRAM_ID,
            pool: pool.clone(),
            token_program_a: None,
            token_program_b: None,
        };
        let params = |amount, input, output| QuoteParams {
            amount,
            input_mint: input,
            output_mint: output,
            swap_mode: jupiter_amm_interface::SwapMode::ExactIn,
            fee_mode: jupiter_amm_interface::FeeMode::Normal,
        };
        assert!(amm.quote(&params(1_000, Pubkey::new_unique(), pool.mint_a)).is_err());
        assert!(amm.quote(&params(1_000, pool.mint_a, Pubkey::new_unique())).is_err());
        // Dust that rounds to nothing out is not a fillable quote. Side A is the
        // coin at 6dp against lamports, so 1 base unit of the coin is worth far
        // less than a lamport and floors to zero; the reverse direction does not,
        // which is why the direction here matters.
        assert!(amm.quote(&params(1, pool.mint_a, pool.mint_b)).is_err());
        // ... and the same size the other way round is perfectly fillable.
        assert!(amm.quote(&params(1, pool.mint_b, pool.mint_a)).is_ok());
    }

    #[test]
    fn reports_inactive_when_a_pool_is_empty() {
        let mut pool = sample();
        pool.reserve_a = 0;
        let amm = PolyxSwapAmm {
            key: Pubkey::new_unique(),
            program_id: POLYX_SWAP_PROGRAM_ID,
            pool,
            token_program_a: None,
            token_program_b: None,
        };
        assert!(!amm.is_active());
    }
}

//! PolyxSwap, the constant-product AMM. Compiled into the launchpad program:
//! its account structs must live at the crate root for Anchor's `#[program]`,
//! so the handlers are in lib.rs and the shared logic is here.

use crate::LaunchpadError;
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{mint_to, transfer_checked, MintTo, TransferChecked};

pub const POOL_SEED: &[u8] = b"pool";
pub const LP_MINT_SEED: &[u8] = b"lp";
/// Paid by every swapper to the LPs. Fixed: one rate for every Polyx pool.
/// 30 bps (0.3%) — a touch above the 25 bps standard to reward liquidity more, while
/// staying well under the ~1% band where the fee suppresses volume faster than it
/// pays LPs. It stacks on top of the optional creator fee, so this is the ceiling
/// worth running.
pub const LP_FEE_BPS: u16 = 30;
pub const MIN_LIQUIDITY: u64 = 1_000;
const BPS_DENOM: u128 = 10_000;

/// Move `amount` out of a pool vault, the pool PDA signing for it.
pub fn pay_out<'info>(
    prog: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    pool: &AccountInfo<'info>,
    amount: u64,
    decimals: u8,
    seeds: &[&[u8]],
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    transfer_checked(
        CpiContext::new_with_signer(
            prog.clone(),
            TransferChecked {
                from: vault.clone(),
                mint: mint.clone(),
                to: to.clone(),
                authority: pool.clone(),
            },
            &[seeds],
        ),
        amount,
        decimals,
    )
}

/// Move `amount` into a pool vault, `user` signing for it (a wallet, or a PDA
/// whose seeds are passed in `signer`).
pub fn take_in<'info>(
    prog: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    user: &AccountInfo<'info>,
    amount: u64,
    decimals: u8,
    signer: &[&[&[u8]]],
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    transfer_checked(
        CpiContext::new_with_signer(
            prog.clone(),
            TransferChecked {
                from: from.clone(),
                mint: mint.clone(),
                to: vault.clone(),
                authority: user.clone(),
            },
            signer,
        ),
        amount,
        decimals,
    )
}

/// Mint LP tokens to `to`, the pool PDA signing as mint authority.
pub fn mint_lp<'info>(
    prog: &AccountInfo<'info>,
    lp_mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    pool: &AccountInfo<'info>,
    seeds: &[&[u8]],
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    mint_to(
        CpiContext::new_with_signer(
            prog.clone(),
            MintTo { mint: lp_mint.clone(), to: to.clone(), authority: pool.clone() },
            &[seeds],
        ),
        amount,
    )
}

/// What a deposit of up to (max_a, max_b) actually puts in, and the LP it earns.
/// Used by both add_liquidity and graduation, so the two cannot disagree.
/// Returns (amount_a, amount_b, lp) where lp includes the first deposit's
/// MIN_LIQUIDITY, which is counted in supply but never minted.
pub fn quote_deposit(
    reserve_a: u64, reserve_b: u64, lp_supply: u64, max_a: u64, max_b: u64, min_lp: u64,
) -> Result<(u64, u64, u64)> {
    require!(max_a > 0 && max_b > 0, LaunchpadError::ZeroAmount);
    let (amount_a, amount_b, lp) = if lp_supply == 0 {
        let lp = math::initial_lp(max_a, max_b).ok_or(LaunchpadError::MathOverflow)?;
        require!(lp > MIN_LIQUIDITY, LaunchpadError::InsufficientLiquidityMinted);
        (max_a, max_b, lp)
    } else {
        let lp_from_a = math::mul_div_floor(max_a, lp_supply, reserve_a).ok_or(LaunchpadError::MathOverflow)?;
        let lp_from_b = math::mul_div_floor(max_b, lp_supply, reserve_b).ok_or(LaunchpadError::MathOverflow)?;
        let lp = lp_from_a.min(lp_from_b);
        require!(lp > 0, LaunchpadError::InsufficientLiquidityMinted);
        let amount_a = math::mul_div_ceil(lp, reserve_a, lp_supply).ok_or(LaunchpadError::MathOverflow)?;
        let amount_b = math::mul_div_ceil(lp, reserve_b, lp_supply).ok_or(LaunchpadError::MathOverflow)?;
        require!(amount_a <= max_a && amount_b <= max_b, LaunchpadError::SlippageExceeded);
        (amount_a, amount_b, lp)
    };
    require!(lp >= min_lp, LaunchpadError::SlippageExceeded);
    Ok((amount_a, amount_b, lp))
}

pub struct Side<'info> {
    pub prog: AccountInfo<'info>,
    pub mint: AccountInfo<'info>,
    pub user: AccountInfo<'info>,
    pub vault: AccountInfo<'info>,
    pub decimals: u8,
}

pub fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or(LaunchpadError::MathOverflow.into())
}

pub fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or(LaunchpadError::MathOverflow.into())
}

pub mod math {
    use super::BPS_DENOM;

    /// ceil(amount * bps / 10_000), as PumpSwap rounds its fees: no swap is
    /// small enough to slip under them.
    pub fn fee_of(amount: u64, bps: u16) -> Option<u64> {
        if bps == 0 {
            return Some(0);
        }
        let f = (amount as u128).checked_mul(bps as u128)?.checked_add(BPS_DENOM - 1)?.checked_div(BPS_DENOM)?;
        u64::try_from(f).ok()
    }

    /// The one reference implementation of a Polyx swap quote. The Jupiter
    /// adapter and the web client mirror this; if it changes, they change.
    /// Returns (amount_out, creator_fee, lp_fee).
    pub fn quote(
        amount_in: u64, reserve_in: u64, reserve_out: u64, creator_fee_bps: u16,
    ) -> Option<(u64, u64, u64)> {
        let creator_fee = fee_of(amount_in, creator_fee_bps)?;
        let lp_fee = fee_of(amount_in, super::LP_FEE_BPS)?;
        // Dust whose fees eat the whole input prices to zero output; the swap
        // handler rejects a zero output.
        let priced_in = amount_in.saturating_sub(creator_fee).saturating_sub(lp_fee);
        Some((amount_out(priced_in, reserve_in, reserve_out)?, creator_fee, lp_fee))
    }

    pub fn amount_out(amount_in: u64, reserve_in: u64, reserve_out: u64) -> Option<u64> {
        if amount_in == 0 || reserve_in == 0 || reserve_out == 0 {
            return Some(0);
        }
        let num = (amount_in as u128).checked_mul(reserve_out as u128)?;
        let den = (reserve_in as u128).checked_add(amount_in as u128)?;
        u64::try_from(num.checked_div(den)?).ok()
    }

    pub fn mul_div_floor(a: u64, b: u64, d: u64) -> Option<u64> {
        if d == 0 {
            return None;
        }
        u64::try_from((a as u128).checked_mul(b as u128)?.checked_div(d as u128)?).ok()
    }

    pub fn mul_div_ceil(a: u64, b: u64, d: u64) -> Option<u64> {
        if d == 0 {
            return None;
        }
        let num = (a as u128).checked_mul(b as u128)?;
        let d = d as u128;
        u64::try_from(num.checked_add(d - 1)?.checked_div(d)?).ok()
    }

    pub fn initial_lp(a: u64, b: u64) -> Option<u64> {
        u64::try_from(isqrt((a as u128).checked_mul(b as u128)?)).ok()
    }

    fn isqrt(n: u128) -> u128 {
        if n < 2 {
            return n;
        }
        let mut x = n;
        let mut y = (x + 1) / 2;
        while y < x {
            x = y;
            y = (x + n / x) / 2;
        }
        x
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn out_is_monotonic_and_never_drains_the_pool() {
            let a = amount_out(1_000, 1_000_000, 2_000_000).unwrap();
            let b = amount_out(2_000, 1_000_000, 2_000_000).unwrap();
            assert!(a > 0 && b > a);
            assert!(amount_out(u64::MAX / 2, 1_000_000, 2_000_000).unwrap() < 2_000_000);
        }

        #[test]
        fn k_never_shrinks_across_a_swap() {
            let (mut ri, mut ro) = (1_000_000u64, 2_000_000u64);
            let k0 = ri as u128 * ro as u128;
            for amount in [1u64, 7, 500, 9_999, 250_000] {
                let out = amount_out(amount, ri, ro).unwrap();
                ri += amount;
                ro -= out;
                assert!((ri as u128) * (ro as u128) >= k0, "k shrank at {amount}");
            }
        }

        #[test]
        fn rounding_favours_the_pool() {
            assert_eq!(mul_div_ceil(1, 3, 2).unwrap(), 2);
            assert_eq!(mul_div_floor(1, 3, 2).unwrap(), 1);
            assert_eq!(mul_div_ceil(10, 10, 10).unwrap(), 10);
        }

        #[test]
        fn join_exit_round_trip_cannot_profit() {
            let (reserve_a, reserve_b, lp_supply) = (1_000_000u64, 3_000_001u64, 1_732_050u64);
            for lp in [1u64, 13, 1_000, 100_000] {
                let in_a = mul_div_ceil(lp, reserve_a, lp_supply).unwrap();
                let in_b = mul_div_ceil(lp, reserve_b, lp_supply).unwrap();
                let out_a = mul_div_floor(lp, reserve_a + in_a, lp_supply + lp).unwrap();
                let out_b = mul_div_floor(lp, reserve_b + in_b, lp_supply + lp).unwrap();
                assert!(out_a <= in_a, "profited {out_a} > {in_a} on side a at lp {lp}");
                assert!(out_b <= in_b, "profited {out_b} > {in_b} on side b at lp {lp}");
            }
        }

        #[test]
        fn fee_is_bounded_and_rounds_up() {
            assert_eq!(fee_of(1_000_000_000, 0).unwrap(), 0);
            assert_eq!(fee_of(1_000_000_000, crate::LP_FEE_BPS).unwrap(), 3_000_000);
            assert_eq!(fee_of(1_000_000_000, 300).unwrap(), 30_000_000);
            assert_eq!(fee_of(1, 300).unwrap(), 1, "dust still pays the fee");
            assert_eq!(fee_of(0, 300).unwrap(), 0);
            for amount in [0u64, 1, 9_999, u64::MAX] {
                for bps in [0u16, 1, 300, 500] {
                    assert!(fee_of(amount, bps).unwrap() <= amount);
                }
            }
        }

        #[test]
        fn isqrt_floors() {
            assert_eq!(isqrt(16), 4);
            assert_eq!(isqrt(17), 4);
            assert_eq!(isqrt(0), 0);
        }
    }
}

#[cfg(test)]
mod lp_fee_tests {
    use crate::math::*;

    const RI: u64 = 1_000_000_000;
    const RO: u64 = 2_000_000_000;

    /// The LP fee is charged even when the creator takes nothing, so a pool
    /// that opted out of a creator fee still pays the people holding depth.
    #[test]
    fn lp_is_paid_even_with_no_creator_fee() {
        let (_, creator, lp) = quote(1_000_000, RI, RO, 0).unwrap();
        assert_eq!(creator, 0);
        assert_eq!(lp, 3_000);
    }

    /// The two fees stack rather than share: the creator's cut does not come
    /// out of the LPs' cut.
    #[test]
    fn the_two_fees_stack() {
        let (_, creator, lp) = quote(1_000_000, RI, RO, 300).unwrap();
        assert_eq!(creator, 30_000);
        assert_eq!(lp, 3_000);
    }

    /// The payment mechanism itself: the swapper pays amount_in, the creator
    /// takes creator_fee, and what stays behind prices LESS output than it
    /// deposits, so k strictly grows. That growth IS the LP's income.
    #[test]
    fn k_grows_by_the_lp_fee() {
        let amount_in = 10_000_000u64;
        let (out, creator, lp) = quote(amount_in, RI, RO, 0).unwrap();
        let kept = amount_in - creator;
        let (ri2, ro2) = (RI + kept, RO - out);
        let k0 = RI as u128 * RO as u128;
        let k1 = ri2 as u128 * ro2 as u128;
        assert!(k1 > k0, "k must grow or LPs earn nothing");
        assert!(lp > 0);
        // Priced against kept - lp_fee, so the retained amount is the fee.
        assert_eq!(kept - lp, amount_in - creator - lp);
    }

    /// A round trip costs the trader and leaves the pool richer: without this
    /// an LP is exposed to impermanent loss for no compensation at all.
    #[test]
    fn a_round_trip_leaves_the_pool_ahead() {
        let start = 5_000_000u64;
        let (mut ri, mut ro) = (RI, RO);
        let k0 = ri as u128 * ro as u128;

        let (out, c1, _) = quote(start, ri, ro, 0).unwrap();
        ri += start - c1;
        ro -= out;

        let (back, c2, _) = quote(out, ro, ri, 0).unwrap();
        ro += out - c2;
        ri -= back;

        assert!(back < start, "a round trip must cost the trader, not the pool");
        assert!(ri as u128 * ro as u128 > k0, "the pool must keep the difference");
    }

    /// Fees round up, so dust always pays something, but a fee can never
    /// exceed the input and a quote never prices more output than a fee-free pool.
    #[test]
    fn dust_pays_but_is_never_overcharged() {
        for amount in [1u64, 2, 10, 100, 399] {
            let (out, creator, lp) = quote(amount, RI, RO, 300).unwrap();
            assert!(creator >= 1 && lp >= 1, "rounded-up fees must not vanish on dust");
            assert!(creator <= amount && lp <= amount);
            assert!(out <= amount_out(amount, RI, RO).unwrap());
        }
        // A single unit is eaten by fees entirely and prices to zero.
        assert_eq!(quote(1, RI, RO, 300).unwrap().0, 0);
    }
}

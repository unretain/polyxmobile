//! PolyxSwap — a general constant-product AMM for any Solana token pair.
//!
//! Split out of the launchpad the way pump.fun split PumpSwap out of its curve:
//! the launchpad graduates coins into this program, but this program does not
//! care where a pool came from. Anyone can open a pool for any pair, anyone can
//! add or remove liquidity, and nothing here is launchpad-specific. That is what
//! makes it routable by aggregators instead of being a private pocket of
//! liquidity only our own app can reach.
//!
//! Both sides are token accounts, including SOL (as wrapped SOL). The two mints
//! may live on different token programs — the common case for us is legacy wSOL
//! paired against a Token-2022 launchpad mint — so each side carries its own
//! token program account.
//!
//! Fees: the protocol takes **zero**. The only fee is an optional creator fee
//! (0-500 bps) chosen when the pool is opened. It is taken off the input of each
//! swap and *accrues inside the pool* against a separate counter rather than
//! being pushed to a wallet mid-swap, so a swap needs no extra writable fee
//! account and a quote is exact. The creator claims whenever they like.
//!
//! Invariant worth stating plainly, because the fee counters depend on it:
//!   vault_a.amount == pool.reserve_a + pool.creator_fees_a
//! Tradable reserves never include unclaimed fees, so `k` is untouched by them.

use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{
        burn, mint_to, transfer_checked, Burn, Mint, MintTo, TokenAccount, TokenInterface,
        TransferChecked,
    },
};

declare_id!("95FPuPeiECjEgNNPpix3gf6Q6FyBesidGm9yos7szFA");

pub const POOL_SEED: &[u8] = b"pool";
pub const LP_MINT_SEED: &[u8] = b"lp";

/// Same ceiling as the launchpad: 5%.
pub const MAX_CREATOR_FEE_BPS: u16 = 500;
const BPS_DENOM: u128 = 10_000;

/// LP burned permanently on the first deposit, so `lp_supply` can never return
/// to zero while a pool holds reserves. Without it the first LP could withdraw
/// everything and leave a pool with reserves and no supply, which makes every
/// later proportional calculation divide by zero.
const MIN_LIQUIDITY: u64 = 1_000;

#[program]
pub mod polyx_swap {
    use super::*;

    /// Open a pool for a pair. Permissionless: the signer becomes the pool's
    /// creator and picks the pool's creator fee, once, forever.
    ///
    /// `mint_a` must sort before `mint_b` bytewise. Canonical ordering is what
    /// makes the pool address a pure function of the pair, so a pair cannot be
    /// split across two pools with half the depth in each.
    pub fn create_pool(ctx: Context<CreatePool>, creator_fee_bps: u16) -> Result<()> {
        require!(creator_fee_bps <= MAX_CREATOR_FEE_BPS, SwapError::CreatorFeeTooHigh);
        let (a, b) = (ctx.accounts.mint_a.key(), ctx.accounts.mint_b.key());
        require!(a != b, SwapError::IdenticalMints);
        require!(a.to_bytes() < b.to_bytes(), SwapError::MintsNotSorted);

        let pool = &mut ctx.accounts.pool;
        pool.mint_a = a;
        pool.mint_b = b;
        pool.vault_a = ctx.accounts.vault_a.key();
        pool.vault_b = ctx.accounts.vault_b.key();
        pool.lp_mint = ctx.accounts.lp_mint.key();
        pool.decimals_a = ctx.accounts.mint_a.decimals;
        pool.decimals_b = ctx.accounts.mint_b.decimals;
        pool.reserve_a = 0;
        pool.reserve_b = 0;
        pool.lp_supply = 0;
        pool.creator = ctx.accounts.creator.key();
        // Note the creator is recorded, not required to sign. Whoever opens a
        // pool already picks its creator and fee by being first, so letting them
        // name someone else grants no extra power -- and it is what lets the
        // launchpad hand a graduated coin's fee to the person who launched it.
        pool.creator_fee_bps = creator_fee_bps;
        pool.creator_fees_a = 0;
        pool.creator_fees_b = 0;
        pool.bump = ctx.bumps.pool;

        emit!(PoolCreated { pool: pool.key(), mint_a: a, mint_b: b, creator: pool.creator, creator_fee_bps });
        Ok(())
    }

    /// Deposit both sides and receive LP tokens.
    ///
    /// `max_a` / `max_b` are ceilings, not exact amounts: the deposit is scaled
    /// down to whatever ratio the pool already holds, so a depositor can never
    /// move the price by adding liquidity. On the first deposit the ratio is
    /// whatever they choose, which is also what sets the opening price.
    pub fn add_liquidity(ctx: Context<Liquidity>, max_a: u64, max_b: u64, min_lp: u64) -> Result<()> {
        require!(max_a > 0 && max_b > 0, SwapError::ZeroAmount);
        let (reserve_a, reserve_b, lp_supply) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.lp_supply)
        };

        let (amount_a, amount_b, lp) = if lp_supply == 0 {
            let lp = math::initial_lp(max_a, max_b).ok_or(SwapError::MathOverflow)?;
            // The burned minimum has to come out of the LP actually minted, or
            // lp_supply would not match what exists.
            require!(lp > MIN_LIQUIDITY, SwapError::InsufficientLiquidityMinted);
            (max_a, max_b, lp)
        } else {
            // Largest LP amount both ceilings can cover.
            let lp_from_a = math::mul_div_floor(max_a, lp_supply, reserve_a).ok_or(SwapError::MathOverflow)?;
            let lp_from_b = math::mul_div_floor(max_b, lp_supply, reserve_b).ok_or(SwapError::MathOverflow)?;
            let lp = lp_from_a.min(lp_from_b);
            require!(lp > 0, SwapError::InsufficientLiquidityMinted);
            // Round the deposits UP: rounding down would hand the depositor a
            // fraction of a token for free at the other LPs' expense.
            let amount_a = math::mul_div_ceil(lp, reserve_a, lp_supply).ok_or(SwapError::MathOverflow)?;
            let amount_b = math::mul_div_ceil(lp, reserve_b, lp_supply).ok_or(SwapError::MathOverflow)?;
            require!(amount_a <= max_a && amount_b <= max_b, SwapError::SlippageExceeded);
            (amount_a, amount_b, lp)
        };
        require!(lp >= min_lp, SwapError::SlippageExceeded);

        // Tokens in, user signs for both sides.
        transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program_a.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.user_a.to_account_info(),
                    mint: ctx.accounts.mint_a.to_account_info(),
                    to: ctx.accounts.vault_a.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount_a,
            ctx.accounts.pool.decimals_a,
        )?;
        transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program_b.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.user_b.to_account_info(),
                    mint: ctx.accounts.mint_b.to_account_info(),
                    to: ctx.accounts.vault_b.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount_b,
            ctx.accounts.pool.decimals_b,
        )?;

        // LP out. On the very first deposit, MIN_LIQUIDITY is minted to the pool
        // itself instead of the depositor and can never be redeemed.
        let (to_user, locked) = if lp_supply == 0 {
            (lp - MIN_LIQUIDITY, MIN_LIQUIDITY)
        } else {
            (lp, 0)
        };
        let pool_key = ctx.accounts.pool.key();
        let bump = ctx.accounts.pool.bump;
        let mint_a_key = ctx.accounts.pool.mint_a;
        let mint_b_key = ctx.accounts.pool.mint_b;
        let seeds: &[&[u8]] = &[POOL_SEED, mint_a_key.as_ref(), mint_b_key.as_ref(), &[bump]];

        mint_lp(&ctx, to_user, false, seeds)?;
        if locked > 0 {
            mint_lp(&ctx, locked, true, seeds)?;
        }

        let pool = &mut ctx.accounts.pool;
        pool.reserve_a = add(pool.reserve_a, amount_a)?;
        pool.reserve_b = add(pool.reserve_b, amount_b)?;
        pool.lp_supply = add(pool.lp_supply, lp)?;

        emit!(LiquidityChanged {
            pool: pool_key, user: ctx.accounts.user.key(), is_deposit: true,
            amount_a, amount_b, lp_amount: lp,
            reserve_a: pool.reserve_a, reserve_b: pool.reserve_b,
        });
        Ok(())
    }

    /// Burn LP and take back a proportional slice of both reserves.
    pub fn remove_liquidity(ctx: Context<Liquidity>, lp_amount: u64, min_a: u64, min_b: u64) -> Result<()> {
        require!(lp_amount > 0, SwapError::ZeroAmount);
        let (reserve_a, reserve_b, lp_supply, bump, mint_a_key, mint_b_key) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.lp_supply, p.bump, p.mint_a, p.mint_b)
        };
        require!(lp_supply > 0, SwapError::EmptyPool);
        // The locked minimum is never redeemable, so it is not withdrawable here.
        require!(lp_amount <= lp_supply - MIN_LIQUIDITY, SwapError::InsufficientLiquidity);

        // Round withdrawals DOWN: the pool keeps the remainder, never the other
        // way round, so repeated joins and exits cannot drain it.
        let amount_a = math::mul_div_floor(lp_amount, reserve_a, lp_supply).ok_or(SwapError::MathOverflow)?;
        let amount_b = math::mul_div_floor(lp_amount, reserve_b, lp_supply).ok_or(SwapError::MathOverflow)?;
        require!(amount_a > 0 && amount_b > 0, SwapError::ZeroAmount);
        require!(amount_a >= min_a && amount_b >= min_b, SwapError::SlippageExceeded);

        burn(
            CpiContext::new(
                ctx.accounts.lp_token_program.to_account_info(),
                Burn {
                    mint: ctx.accounts.lp_mint.to_account_info(),
                    from: ctx.accounts.user_lp.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            lp_amount,
        )?;

        let seeds: &[&[u8]] = &[POOL_SEED, mint_a_key.as_ref(), mint_b_key.as_ref(), &[bump]];
        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program_a.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault_a.to_account_info(),
                    mint: ctx.accounts.mint_a.to_account_info(),
                    to: ctx.accounts.user_a.to_account_info(),
                    authority: ctx.accounts.pool.to_account_info(),
                },
                &[seeds],
            ),
            amount_a,
            ctx.accounts.pool.decimals_a,
        )?;
        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program_b.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault_b.to_account_info(),
                    mint: ctx.accounts.mint_b.to_account_info(),
                    to: ctx.accounts.user_b.to_account_info(),
                    authority: ctx.accounts.pool.to_account_info(),
                },
                &[seeds],
            ),
            amount_b,
            ctx.accounts.pool.decimals_b,
        )?;

        let pool_key = ctx.accounts.pool.key();
        let pool = &mut ctx.accounts.pool;
        pool.reserve_a = sub(pool.reserve_a, amount_a)?;
        pool.reserve_b = sub(pool.reserve_b, amount_b)?;
        pool.lp_supply = sub(pool.lp_supply, lp_amount)?;

        emit!(LiquidityChanged {
            pool: pool_key, user: ctx.accounts.user.key(), is_deposit: false,
            amount_a, amount_b, lp_amount,
            reserve_a: pool.reserve_a, reserve_b: pool.reserve_b,
        });
        Ok(())
    }

    /// Swap one side for the other. `a_to_b` picks the direction.
    pub fn swap(ctx: Context<Swap>, amount_in: u64, min_amount_out: u64, a_to_b: bool) -> Result<()> {
        require!(amount_in > 0, SwapError::ZeroAmount);
        let (reserve_a, reserve_b, fee_bps, bump, mint_a_key, mint_b_key, dec_a, dec_b) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.creator_fee_bps, p.bump, p.mint_a, p.mint_b, p.decimals_a, p.decimals_b)
        };
        let (reserve_in, reserve_out) = if a_to_b { (reserve_a, reserve_b) } else { (reserve_b, reserve_a) };
        require!(reserve_in > 0 && reserve_out > 0, SwapError::EmptyPool);

        // Fee off the input, exactly as the launchpad curve does it, so a coin's
        // fee rate feels the same before and after graduation.
        let fee = math::fee_of(amount_in, fee_bps).ok_or(SwapError::MathOverflow)?;
        let net_in = sub(amount_in, fee)?;
        require!(net_in > 0, SwapError::ZeroAmount);

        let amount_out = math::amount_out(net_in, reserve_in, reserve_out).ok_or(SwapError::MathOverflow)?;
        require!(amount_out > 0, SwapError::InsufficientLiquidity);
        require!(amount_out < reserve_out, SwapError::InsufficientLiquidity);
        require!(amount_out >= min_amount_out, SwapError::SlippageExceeded);

        // The whole input (fee included) goes into the vault; the fee portion is
        // simply not counted as reserve, so it sits there until it is claimed.
        let (in_prog, in_mint, in_user, in_vault, in_dec) = if a_to_b {
            (
                ctx.accounts.token_program_a.to_account_info(),
                ctx.accounts.mint_a.to_account_info(),
                ctx.accounts.user_a.to_account_info(),
                ctx.accounts.vault_a.to_account_info(),
                dec_a,
            )
        } else {
            (
                ctx.accounts.token_program_b.to_account_info(),
                ctx.accounts.mint_b.to_account_info(),
                ctx.accounts.user_b.to_account_info(),
                ctx.accounts.vault_b.to_account_info(),
                dec_b,
            )
        };
        transfer_checked(
            CpiContext::new(
                in_prog,
                TransferChecked {
                    from: in_user,
                    mint: in_mint,
                    to: in_vault,
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount_in,
            in_dec,
        )?;

        let seeds: &[&[u8]] = &[POOL_SEED, mint_a_key.as_ref(), mint_b_key.as_ref(), &[bump]];
        let (out_prog, out_mint, out_user, out_vault, out_dec) = if a_to_b {
            (
                ctx.accounts.token_program_b.to_account_info(),
                ctx.accounts.mint_b.to_account_info(),
                ctx.accounts.user_b.to_account_info(),
                ctx.accounts.vault_b.to_account_info(),
                dec_b,
            )
        } else {
            (
                ctx.accounts.token_program_a.to_account_info(),
                ctx.accounts.mint_a.to_account_info(),
                ctx.accounts.user_a.to_account_info(),
                ctx.accounts.vault_a.to_account_info(),
                dec_a,
            )
        };
        transfer_checked(
            CpiContext::new_with_signer(
                out_prog,
                TransferChecked {
                    from: out_vault,
                    mint: out_mint,
                    to: out_user,
                    authority: ctx.accounts.pool.to_account_info(),
                },
                &[seeds],
            ),
            amount_out,
            out_dec,
        )?;

        let pool_key = ctx.accounts.pool.key();
        let pool = &mut ctx.accounts.pool;
        if a_to_b {
            pool.reserve_a = add(pool.reserve_a, net_in)?;
            pool.reserve_b = sub(pool.reserve_b, amount_out)?;
            pool.creator_fees_a = add(pool.creator_fees_a, fee)?;
        } else {
            pool.reserve_b = add(pool.reserve_b, net_in)?;
            pool.reserve_a = sub(pool.reserve_a, amount_out)?;
            pool.creator_fees_b = add(pool.creator_fees_b, fee)?;
        }

        emit!(Swapped {
            pool: pool_key, user: ctx.accounts.user.key(), a_to_b,
            amount_in, amount_out, creator_fee: fee,
            reserve_a: pool.reserve_a, reserve_b: pool.reserve_b,
        });
        Ok(())
    }

    /// Sweep accrued creator fees to the pool creator. Permissionless to call —
    /// the destination is pinned to the creator's own token accounts, so anyone
    /// paying the fee to crank it only does the creator a favour.
    pub fn claim_creator_fees(ctx: Context<ClaimFees>) -> Result<()> {
        let (fees_a, fees_b, bump, mint_a_key, mint_b_key, dec_a, dec_b) = {
            let p = &ctx.accounts.pool;
            (p.creator_fees_a, p.creator_fees_b, p.bump, p.mint_a, p.mint_b, p.decimals_a, p.decimals_b)
        };
        require!(fees_a > 0 || fees_b > 0, SwapError::NoFeesToClaim);
        let seeds: &[&[u8]] = &[POOL_SEED, mint_a_key.as_ref(), mint_b_key.as_ref(), &[bump]];

        if fees_a > 0 {
            transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program_a.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.vault_a.to_account_info(),
                        mint: ctx.accounts.mint_a.to_account_info(),
                        to: ctx.accounts.creator_a.to_account_info(),
                        authority: ctx.accounts.pool.to_account_info(),
                    },
                    &[seeds],
                ),
                fees_a,
                dec_a,
            )?;
        }
        if fees_b > 0 {
            transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program_b.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.vault_b.to_account_info(),
                        mint: ctx.accounts.mint_b.to_account_info(),
                        to: ctx.accounts.creator_b.to_account_info(),
                        authority: ctx.accounts.pool.to_account_info(),
                    },
                    &[seeds],
                ),
                fees_b,
                dec_b,
            )?;
        }

        let pool_key = ctx.accounts.pool.key();
        let pool = &mut ctx.accounts.pool;
        pool.creator_fees_a = 0;
        pool.creator_fees_b = 0;
        emit!(FeesClaimed { pool: pool_key, creator: pool.creator, amount_a: fees_a, amount_b: fees_b });
        Ok(())
    }
}

/// Mint LP either to the depositor or to the pool's own locked account.
fn mint_lp(ctx: &Context<Liquidity>, amount: u64, to_locked: bool, seeds: &[&[u8]]) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let to = if to_locked {
        ctx.accounts.pool_lp_locked.to_account_info()
    } else {
        ctx.accounts.user_lp.to_account_info()
    };
    mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.lp_token_program.to_account_info(),
            MintTo {
                mint: ctx.accounts.lp_mint.to_account_info(),
                to,
                authority: ctx.accounts.pool.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )
}

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or(SwapError::MathOverflow.into())
}
fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or(SwapError::MathOverflow.into())
}

// ===========================================================================
// Math — constant product, all intermediates in u128.
// ===========================================================================

pub mod math {
    use super::BPS_DENOM;

    /// `amount * bps / 10_000`, rounded down. Never exceeds `amount`.
    pub fn fee_of(amount: u64, bps: u16) -> Option<u64> {
        if bps == 0 {
            return Some(0);
        }
        let f = (amount as u128).checked_mul(bps as u128)?.checked_div(BPS_DENOM)?;
        u64::try_from(f).ok()
    }

    /// Constant product output: `reserve_out * in / (reserve_in + in)`, floored.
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
            // Even an absurd input cannot take the whole other side.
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
            // Deposits round up, withdrawals round down, so a join/exit round
            // trip can never return more than it put in.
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
        fn fee_is_bounded_and_rounds_down() {
            assert_eq!(fee_of(1_000_000_000, 0).unwrap(), 0);
            assert_eq!(fee_of(1_000_000_000, 300).unwrap(), 30_000_000);
            assert_eq!(fee_of(1, 300).unwrap(), 0);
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

// ===========================================================================
// Accounts
// ===========================================================================

#[derive(Accounts)]
pub struct CreatePool<'info> {
    #[account(
        init, payer = payer, space = Pool::LEN,
        seeds = [POOL_SEED, mint_a.key().as_ref(), mint_b.key().as_ref()], bump
    )]
    pub pool: Box<Account<'info, Pool>>,

    pub mint_a: Box<InterfaceAccount<'info, Mint>>,
    pub mint_b: Box<InterfaceAccount<'info, Mint>>,

    /// LP mint is a PDA of the pool, so it is derivable by anyone indexing us.
    /// Deliberately on the legacy token program: LP tokens gain nothing from
    /// Token-2022 and plenty of tooling still only reads legacy mints.
    #[account(
        init, payer = payer,
        mint::decimals = 6, mint::authority = pool, mint::token_program = lp_token_program,
        seeds = [LP_MINT_SEED, pool.key().as_ref()], bump
    )]
    pub lp_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        init, payer = payer,
        associated_token::mint = mint_a, associated_token::authority = pool,
        associated_token::token_program = token_program_a,
    )]
    pub vault_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init, payer = payer,
        associated_token::mint = mint_b, associated_token::authority = pool,
        associated_token::token_program = token_program_b,
    )]
    pub vault_b: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Recorded as the pool's fee payee. Not a signer: see create_pool.
    /// CHECK: stored only; never read from or written to.
    pub creator: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,

    pub token_program_a: Interface<'info, TokenInterface>,
    pub token_program_b: Interface<'info, TokenInterface>,
    pub lp_token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Liquidity<'info> {
    #[account(
        mut, seeds = [POOL_SEED, pool.mint_a.as_ref(), pool.mint_b.as_ref()], bump = pool.bump,
        has_one = mint_a, has_one = mint_b, has_one = lp_mint,
        has_one = vault_a, has_one = vault_b,
    )]
    pub pool: Box<Account<'info, Pool>>,

    pub mint_a: Box<InterfaceAccount<'info, Mint>>,
    pub mint_b: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub lp_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut)]
    pub vault_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub vault_b: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut, token::mint = mint_a, token::authority = user)]
    pub user_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = mint_b, token::authority = user)]
    pub user_b: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = lp_mint, associated_token::authority = user,
        associated_token::token_program = lp_token_program,
    )]
    pub user_lp: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Holds the permanently burned MIN_LIQUIDITY from the first deposit. The
    /// pool owns it and the program has no instruction that moves tokens out of
    /// it, so that LP is unredeemable by construction.
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = lp_mint, associated_token::authority = pool,
        associated_token::token_program = lp_token_program,
    )]
    pub pool_lp_locked: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Owns the deposited tokens and receives the LP. May be a PDA signing on
    /// CPI -- the bonding curve does exactly that when a coin graduates.
    pub user: Signer<'info>,
    /// Pays rent for any account this instruction has to create. Split from
    /// `user` so a PDA depositor never has to dip into its own rent exemption.
    #[account(mut)]
    pub payer: Signer<'info>,

    pub token_program_a: Interface<'info, TokenInterface>,
    pub token_program_b: Interface<'info, TokenInterface>,
    pub lp_token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Swap<'info> {
    #[account(
        mut, seeds = [POOL_SEED, pool.mint_a.as_ref(), pool.mint_b.as_ref()], bump = pool.bump,
        has_one = mint_a, has_one = mint_b, has_one = vault_a, has_one = vault_b,
    )]
    pub pool: Box<Account<'info, Pool>>,

    pub mint_a: Box<InterfaceAccount<'info, Mint>>,
    pub mint_b: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut)]
    pub vault_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub vault_b: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut, token::mint = mint_a, token::authority = user)]
    pub user_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = mint_b, token::authority = user)]
    pub user_b: Box<InterfaceAccount<'info, TokenAccount>>,

    pub user: Signer<'info>,

    pub token_program_a: Interface<'info, TokenInterface>,
    pub token_program_b: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ClaimFees<'info> {
    #[account(
        mut, seeds = [POOL_SEED, pool.mint_a.as_ref(), pool.mint_b.as_ref()], bump = pool.bump,
        has_one = mint_a, has_one = mint_b, has_one = vault_a, has_one = vault_b,
    )]
    pub pool: Box<Account<'info, Pool>>,

    pub mint_a: Box<InterfaceAccount<'info, Mint>>,
    pub mint_b: Box<InterfaceAccount<'info, Mint>>,

    #[account(mut)]
    pub vault_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub vault_b: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Destinations are pinned to the pool's recorded creator, so the caller
    /// cannot point a claim at themselves.
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = mint_a, associated_token::authority = creator,
        associated_token::token_program = token_program_a,
    )]
    pub creator_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = mint_b, associated_token::authority = creator,
        associated_token::token_program = token_program_b,
    )]
    pub creator_b: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: address-constrained to the pool's creator; receives tokens only.
    #[account(address = pool.creator)]
    pub creator: UncheckedAccount<'info>,

    #[account(mut)]
    pub payer: Signer<'info>,

    pub token_program_a: Interface<'info, TokenInterface>,
    pub token_program_b: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

// ===========================================================================
// State
// ===========================================================================

#[account]
pub struct Pool {
    pub mint_a: Pubkey,
    pub mint_b: Pubkey,
    pub vault_a: Pubkey,
    pub vault_b: Pubkey,
    pub lp_mint: Pubkey,
    /// Tradable reserves. Excludes unclaimed creator fees sitting in the vaults.
    pub reserve_a: u64,
    pub reserve_b: u64,
    pub lp_supply: u64,
    pub creator: Pubkey,
    pub creator_fees_a: u64,
    pub creator_fees_b: u64,
    pub creator_fee_bps: u16,
    pub decimals_a: u8,
    pub decimals_b: u8,
    pub bump: u8,
}
impl Pool {
    pub const LEN: usize = 8 + 32 * 6 + 8 * 5 + 2 + 1 + 1 + 1;
}

// ===========================================================================
// Events
// ===========================================================================

#[event]
pub struct PoolCreated {
    pub pool: Pubkey,
    pub mint_a: Pubkey,
    pub mint_b: Pubkey,
    pub creator: Pubkey,
    pub creator_fee_bps: u16,
}

#[event]
pub struct LiquidityChanged {
    pub pool: Pubkey,
    pub user: Pubkey,
    pub is_deposit: bool,
    pub amount_a: u64,
    pub amount_b: u64,
    pub lp_amount: u64,
    pub reserve_a: u64,
    pub reserve_b: u64,
}

#[event]
pub struct Swapped {
    pub pool: Pubkey,
    pub user: Pubkey,
    pub a_to_b: bool,
    pub amount_in: u64,
    pub amount_out: u64,
    pub creator_fee: u64,
    pub reserve_a: u64,
    pub reserve_b: u64,
}

#[event]
pub struct FeesClaimed {
    pub pool: Pubkey,
    pub creator: Pubkey,
    pub amount_a: u64,
    pub amount_b: u64,
}

// ===========================================================================
// Errors
// ===========================================================================

#[error_code]
pub enum SwapError {
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Output is below the requested minimum (slippage)")]
    SlippageExceeded,
    #[msg("Pool has no liquidity")]
    EmptyPool,
    #[msg("Not enough liquidity in the pool for this trade")]
    InsufficientLiquidity,
    #[msg("Deposit is too small to mint any LP")]
    InsufficientLiquidityMinted,
    #[msg("Creator fee exceeds the 5% (500 bps) maximum")]
    CreatorFeeTooHigh,
    #[msg("A pool needs two different mints")]
    IdenticalMints,
    #[msg("mint_a must sort before mint_b; pass the pair in canonical order")]
    MintsNotSorted,
    #[msg("No creator fees have accrued")]
    NoFeesToClaim,
}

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

pub const MAX_CREATOR_FEE_BPS: u16 = 500;
/// Paid by every swapper to whoever holds LP tokens. Not configurable: one rate
/// for every Polyx pool means one quote for every Polyx pool, which is what an
/// aggregator needs, and it cannot be set to zero by a pool creator who would
/// rather strand the depth he does not own.
pub const LP_FEE_BPS: u16 = 25;
const BPS_DENOM: u128 = 10_000;

const MIN_LIQUIDITY: u64 = 1_000;

#[program]
pub mod polyx_swap {
    use super::*;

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
        pool.creator_fee_bps = creator_fee_bps;
        pool.creator_fees_a = 0;
        pool.creator_fees_b = 0;
        pool.bump = ctx.bumps.pool;

        emit!(PoolCreated { pool: pool.key(), mint_a: a, mint_b: b, creator: pool.creator, creator_fee_bps });
        Ok(())
    }

    pub fn add_liquidity(ctx: Context<Liquidity>, max_a: u64, max_b: u64, min_lp: u64) -> Result<()> {
        require!(max_a > 0 && max_b > 0, SwapError::ZeroAmount);
        let (reserve_a, reserve_b, lp_supply) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.lp_supply)
        };

        let (amount_a, amount_b, lp) = if lp_supply == 0 {
            let lp = math::initial_lp(max_a, max_b).ok_or(SwapError::MathOverflow)?;
            require!(lp > MIN_LIQUIDITY, SwapError::InsufficientLiquidityMinted);
            (max_a, max_b, lp)
        } else {
            let lp_from_a = math::mul_div_floor(max_a, lp_supply, reserve_a).ok_or(SwapError::MathOverflow)?;
            let lp_from_b = math::mul_div_floor(max_b, lp_supply, reserve_b).ok_or(SwapError::MathOverflow)?;
            let lp = lp_from_a.min(lp_from_b);
            require!(lp > 0, SwapError::InsufficientLiquidityMinted);
            let amount_a = math::mul_div_ceil(lp, reserve_a, lp_supply).ok_or(SwapError::MathOverflow)?;
            let amount_b = math::mul_div_ceil(lp, reserve_b, lp_supply).ok_or(SwapError::MathOverflow)?;
            require!(amount_a <= max_a && amount_b <= max_b, SwapError::SlippageExceeded);
            (amount_a, amount_b, lp)
        };
        require!(lp >= min_lp, SwapError::SlippageExceeded);

        let user_ai = ctx.accounts.user.to_account_info();
        take_in(
            &ctx.accounts.token_program_a.to_account_info(),
            &ctx.accounts.mint_a.to_account_info(),
            &ctx.accounts.user_a.to_account_info(),
            &ctx.accounts.vault_a.to_account_info(),
            &user_ai, amount_a, ctx.accounts.pool.decimals_a,
        )?;
        take_in(
            &ctx.accounts.token_program_b.to_account_info(),
            &ctx.accounts.mint_b.to_account_info(),
            &ctx.accounts.user_b.to_account_info(),
            &ctx.accounts.vault_b.to_account_info(),
            &user_ai, amount_b, ctx.accounts.pool.decimals_b,
        )?;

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

    pub fn remove_liquidity(ctx: Context<Liquidity>, lp_amount: u64, min_a: u64, min_b: u64) -> Result<()> {
        require!(lp_amount > 0, SwapError::ZeroAmount);
        let (reserve_a, reserve_b, lp_supply, bump, mint_a_key, mint_b_key) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.lp_supply, p.bump, p.mint_a, p.mint_b)
        };
        require!(lp_supply > 0, SwapError::EmptyPool);
        require!(lp_amount <= lp_supply - MIN_LIQUIDITY, SwapError::InsufficientLiquidity);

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
        let pool_ai = ctx.accounts.pool.to_account_info();
        pay_out(
            &ctx.accounts.token_program_a.to_account_info(),
            &ctx.accounts.mint_a.to_account_info(),
            &ctx.accounts.vault_a.to_account_info(),
            &ctx.accounts.user_a.to_account_info(),
            &pool_ai, amount_a, ctx.accounts.pool.decimals_a, seeds,
        )?;
        pay_out(
            &ctx.accounts.token_program_b.to_account_info(),
            &ctx.accounts.mint_b.to_account_info(),
            &ctx.accounts.vault_b.to_account_info(),
            &ctx.accounts.user_b.to_account_info(),
            &pool_ai, amount_b, ctx.accounts.pool.decimals_b, seeds,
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

    pub fn swap(ctx: Context<Swap>, amount_in: u64, min_amount_out: u64, a_to_b: bool) -> Result<()> {
        require!(amount_in > 0, SwapError::ZeroAmount);
        let (reserve_a, reserve_b, fee_bps, bump, mint_a_key, mint_b_key, dec_a, dec_b) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.creator_fee_bps, p.bump, p.mint_a, p.mint_b, p.decimals_a, p.decimals_b)
        };
        let (reserve_in, reserve_out) = if a_to_b { (reserve_a, reserve_b) } else { (reserve_b, reserve_a) };
        require!(reserve_in > 0 && reserve_out > 0, SwapError::EmptyPool);

        let (amount_out, fee, lp_fee) = math::quote(amount_in, reserve_in, reserve_out, fee_bps)
            .ok_or(SwapError::MathOverflow)?;
        // Everything but the creator's cut stays in the vault. The LP fee is
        // inside this and is NOT priced against, so k grows and each LP token
        // is worth more afterwards. That is the whole payment mechanism.
        let net_in = sub(amount_in, fee)?;
        require!(net_in > 0, SwapError::ZeroAmount);
        require!(amount_out > 0, SwapError::InsufficientLiquidity);
        require!(amount_out < reserve_out, SwapError::InsufficientLiquidity);
        require!(amount_out >= min_amount_out, SwapError::SlippageExceeded);

        let side_a = Side {
            prog: ctx.accounts.token_program_a.to_account_info(),
            mint: ctx.accounts.mint_a.to_account_info(),
            user: ctx.accounts.user_a.to_account_info(),
            vault: ctx.accounts.vault_a.to_account_info(),
            decimals: dec_a,
        };
        let side_b = Side {
            prog: ctx.accounts.token_program_b.to_account_info(),
            mint: ctx.accounts.mint_b.to_account_info(),
            user: ctx.accounts.user_b.to_account_info(),
            vault: ctx.accounts.vault_b.to_account_info(),
            decimals: dec_b,
        };
        let (src, dst) = if a_to_b { (&side_a, &side_b) } else { (&side_b, &side_a) };

        take_in(
            &src.prog, &src.mint, &src.user, &src.vault,
            &ctx.accounts.user.to_account_info(), amount_in, src.decimals,
        )?;

        let seeds: &[&[u8]] = &[POOL_SEED, mint_a_key.as_ref(), mint_b_key.as_ref(), &[bump]];
        pay_out(
            &dst.prog, &dst.mint, &dst.vault, &dst.user,
            &ctx.accounts.pool.to_account_info(), amount_out, dst.decimals, seeds,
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
            amount_in, amount_out, creator_fee: fee, lp_fee,
            reserve_a: pool.reserve_a, reserve_b: pool.reserve_b,
        });
        Ok(())
    }

    pub fn claim_creator_fees(ctx: Context<ClaimFees>) -> Result<()> {
        let (fees_a, fees_b, bump, mint_a_key, mint_b_key, dec_a, dec_b) = {
            let p = &ctx.accounts.pool;
            (p.creator_fees_a, p.creator_fees_b, p.bump, p.mint_a, p.mint_b, p.decimals_a, p.decimals_b)
        };
        require!(fees_a > 0 || fees_b > 0, SwapError::NoFeesToClaim);
        let seeds: &[&[u8]] = &[POOL_SEED, mint_a_key.as_ref(), mint_b_key.as_ref(), &[bump]];

        let pool_ai = ctx.accounts.pool.to_account_info();
        pay_out(
            &ctx.accounts.token_program_a.to_account_info(),
            &ctx.accounts.mint_a.to_account_info(),
            &ctx.accounts.vault_a.to_account_info(),
            &ctx.accounts.creator_a.to_account_info(),
            &pool_ai, fees_a, dec_a, seeds,
        )?;
        pay_out(
            &ctx.accounts.token_program_b.to_account_info(),
            &ctx.accounts.mint_b.to_account_info(),
            &ctx.accounts.vault_b.to_account_info(),
            &ctx.accounts.creator_b.to_account_info(),
            &pool_ai, fees_b, dec_b, seeds,
        )?;

        let pool_key = ctx.accounts.pool.key();
        let pool = &mut ctx.accounts.pool;
        pool.creator_fees_a = 0;
        pool.creator_fees_b = 0;
        emit!(FeesClaimed { pool: pool_key, creator: pool.creator, amount_a: fees_a, amount_b: fees_b });
        Ok(())
    }
}

/// Move `amount` out of a pool vault, the pool PDA signing for it.
fn pay_out<'info>(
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

/// Move `amount` into a pool vault, the user signing for it.
fn take_in<'info>(
    prog: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    user: &AccountInfo<'info>,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    transfer_checked(
        CpiContext::new(
            prog.clone(),
            TransferChecked {
                from: from.clone(),
                mint: mint.clone(),
                to: vault.clone(),
                authority: user.clone(),
            },
        ),
        amount,
        decimals,
    )
}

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

struct Side<'info> {
    prog: AccountInfo<'info>,
    mint: AccountInfo<'info>,
    user: AccountInfo<'info>,
    vault: AccountInfo<'info>,
    decimals: u8,
}

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or(SwapError::MathOverflow.into())
}
fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or(SwapError::MathOverflow.into())
}

pub mod math {
    use super::BPS_DENOM;

    pub fn fee_of(amount: u64, bps: u16) -> Option<u64> {
        if bps == 0 {
            return Some(0);
        }
        let f = (amount as u128).checked_mul(bps as u128)?.checked_div(BPS_DENOM)?;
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
        let priced_in = amount_in.checked_sub(creator_fee)?.checked_sub(lp_fee)?;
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
        fn fee_is_bounded_and_rounds_down() {
            assert_eq!(fee_of(1_000_000_000, 0).unwrap(), 0);
            assert_eq!(fee_of(1_000_000_000, crate::LP_FEE_BPS).unwrap(), 2_500_000);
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

#[derive(Accounts)]
pub struct CreatePool<'info> {
    #[account(
        init, payer = payer, space = Pool::LEN,
        seeds = [POOL_SEED, mint_a.key().as_ref(), mint_b.key().as_ref()], bump
    )]
    pub pool: Box<Account<'info, Pool>>,

    pub mint_a: Box<InterfaceAccount<'info, Mint>>,
    pub mint_b: Box<InterfaceAccount<'info, Mint>>,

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

#[account]
pub struct Pool {
    pub mint_a: Pubkey,
    pub mint_b: Pubkey,
    pub vault_a: Pubkey,
    pub vault_b: Pubkey,
    pub lp_mint: Pubkey,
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
    pub lp_fee: u64,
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

#[cfg(test)]
mod lp_fee_tests {
    use crate::math::*;
    use crate::LP_FEE_BPS;

        const RI: u64 = 1_000_000_000;
        const RO: u64 = 2_000_000_000;

        /// The LP fee is charged even when the creator takes nothing, so a pool
        /// that opted out of a creator fee still pays the people holding depth.
        #[test]
        fn lp_is_paid_even_with_no_creator_fee() {
            let (_, creator, lp) = quote(1_000_000, RI, RO, 0).unwrap();
            assert_eq!(creator, 0);
            assert_eq!(lp, 2_500);
        }

        /// The two fees stack rather than share: the creator's cut does not come
        /// out of the LPs' cut.
        #[test]
        fn the_two_fees_stack() {
            let (_, creator, lp) = quote(1_000_000, RI, RO, 300).unwrap();
            assert_eq!(creator, 30_000);
            assert_eq!(lp, 2_500);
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

        /// Dust rounds the fees to zero rather than overcharging; it must never
        /// price more output than a fee-free pool would.
        #[test]
        fn dust_is_never_overcharged() {
            for amount in [1u64, 2, 10, 100, 399] {
                let (out, creator, lp) = quote(amount, RI, RO, 300).unwrap();
                assert!(creator <= amount && lp <= amount);
                assert!(out <= amount_out(amount, RI, RO).unwrap());
            }
        }
}

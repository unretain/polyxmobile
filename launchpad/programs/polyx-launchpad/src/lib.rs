//! Polyx Launchpad — an original, fee-free bonding-curve launchpad **and** AMM in
//! a single program, one file.
//!
//! Tokens are **Token-2022** with the metadata stored INSIDE the mint (metadata
//! extension) — like pump.fun — so there's no separate ~0.015 SOL Metaplex account.
//! A launch costs only the mint + curve + vault rent.
//!
//! Lifecycle: initialize (once) → create → buy/sell on the curve → auto-graduate at
//! the SOL threshold → migrate to the internal AMM (LP permanently locked) →
//! swap_sol_for_token / swap_token_for_sol. Zero fees. Constant-product (`x·y=k`).

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::{
    associated_token::AssociatedToken,
    token::Token,
    token_2022::{spl_token_2022::instruction::AuthorityType, Token2022},
    token_2022_extensions::{token_metadata_initialize, TokenMetadataInitialize},
    token_interface::{
        mint_to, set_authority, sync_native, transfer_checked, Mint, MintTo, SetAuthority,
        SyncNative, TokenAccount, TransferChecked,
    },
};

declare_id!("CCkwT5o6ieiyxuJvMJNtmrVe1tBwKU7sK47QLCnfTgL4");

const DECIMALS: u8 = 6;

/// Hard ceiling on the optional creator fee: 5%. The protocol itself always
/// takes 0 - Global::fee_basis_points stays 0 forever. This is the only fee in
/// the program and every lamport of it goes to the launch's creator. It is set
/// once at create and is never changeable afterward, so a launch cannot rug
/// its own fee upward after people have bought in.
pub const MAX_CREATOR_FEE_BPS: u16 = 500;
const BPS_DENOM: u128 = 10_000;

/// amount * bps / 10_000, rounded down. Returns 0 when bps is 0.
fn fee_of(amount: u64, bps: u16) -> Result<u64> {
    if bps == 0 { return Ok(0); }
    let f = (amount as u128)
        .checked_mul(bps as u128)
        .and_then(|v| v.checked_div(BPS_DENOM))
        .ok_or(LaunchpadError::MathOverflow)?;
    u64::try_from(f).map_err(|_| LaunchpadError::MathOverflow.into())
}

#[program]
pub mod polyx_launchpad {
    use super::*;

    /// Seed the global config once. `params` sets all launch economics.
    pub fn initialize(ctx: Context<Initialize>, params: InitializeParams) -> Result<()> {
        let g = &mut ctx.accounts.global;
        require!(!g.initialized, LaunchpadError::AlreadyInitialized);
        g.authority = ctx.accounts.authority.key();
        g.initialized = true;
        g.mint_decimals = params.mint_decimals;
        g.token_total_supply = params.token_total_supply;
        g.initial_virtual_token_reserves = params.initial_virtual_token_reserves;
        g.initial_virtual_sol_reserves = params.initial_virtual_sol_reserves;
        g.initial_real_token_reserves = params.initial_real_token_reserves;
        g.graduation_sol_lamports = params.graduation_sol_lamports;
        g.fee_basis_points = 0; // Polyx is fee-free.
        g.bump = ctx.bumps.global;
        Ok(())
    }

    /// Launch a token: Token-2022 mint with inline metadata (name/symbol/uri),
    /// full supply minted into the curve vault, supply locked, trading open.
    pub fn create(
        ctx: Context<Create>,
        name: String,
        symbol: String,
        uri: String,
        creator_fee_bps: u16,
    ) -> Result<()> {
        require!(ctx.accounts.global.initialized, LaunchpadError::NotInitialized);
        require!(name.len() <= 32 && symbol.len() <= 10 && uri.len() <= 200, LaunchpadError::MetadataTooLong);
        // Opt-in. Pass 0 for a launch with no fee at all, anywhere, ever.
        require!(creator_fee_bps <= MAX_CREATOR_FEE_BPS, LaunchpadError::CreatorFeeTooHigh);

        let mint_key = ctx.accounts.mint.key();
        let creator_key = ctx.accounts.creator.key();
        let bump = ctx.bumps.bonding_curve;
        let total_supply = ctx.accounts.global.token_total_supply;
        let ivt = ctx.accounts.global.initial_virtual_token_reserves;
        let ivs = ctx.accounts.global.initial_virtual_sol_reserves;
        let irt = ctx.accounts.global.initial_real_token_reserves;

        {
            let curve = &mut ctx.accounts.bonding_curve;
            curve.mint = mint_key;
            curve.creator = creator_key;
            curve.virtual_token_reserves = ivt;
            curve.virtual_sol_reserves = ivs;
            curve.real_token_reserves = irt;
            curve.real_sol_reserves = 0;
            curve.token_total_supply = total_supply;
            curve.complete = false;
            curve.creator_fee_bps = creator_fee_bps;
            curve.migration_prepared = false;
            curve.bump = bump;
        }

        let seeds: &[&[u8]] = &[BONDING_CURVE_SEED, mint_key.as_ref(), &[bump]];

        // Write name/symbol/uri INTO the mint (Token-2022 metadata extension). The
        // token program reallocs the mint to fit the metadata; afterward we top the
        // mint's lamports back up to rent-exempt for the new size. This mirrors the
        // official Anchor 0.30 token-extensions example (fund AFTER, not before).
        token_metadata_initialize(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TokenMetadataInitialize {
                    token_program_id: ctx.accounts.token_program.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    metadata: ctx.accounts.mint.to_account_info(),
                    mint_authority: ctx.accounts.bonding_curve.to_account_info(),
                    update_authority: ctx.accounts.bonding_curve.to_account_info(),
                },
                &[seeds],
            ),
            name,
            symbol,
            uri,
        )?;
        ctx.accounts.mint.reload()?;
        {
            let mint_ai = ctx.accounts.mint.to_account_info();
            let needed = Rent::get()?.minimum_balance(mint_ai.data_len());
            let cur = mint_ai.lamports();
            if needed > cur {
                system_program::transfer(
                    CpiContext::new(
                        ctx.accounts.system_program.to_account_info(),
                        system_program::Transfer {
                            from: ctx.accounts.creator.to_account_info(),
                            to: mint_ai,
                        },
                    ),
                    needed - cur,
                )?;
            }
        }

        // Mint the full supply into the curve vault.
        mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                MintTo {
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.curve_vault.to_account_info(),
                    authority: ctx.accounts.bonding_curve.to_account_info(),
                },
                &[seeds],
            ),
            total_supply,
        )?;

        // Revoke mint authority — supply permanently fixed.
        set_authority(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                SetAuthority {
                    current_authority: ctx.accounts.bonding_curve.to_account_info(),
                    account_or_mint: ctx.accounts.mint.to_account_info(),
                },
                &[seeds],
            ),
            AuthorityType::MintTokens,
            None,
        )?;

        emit!(TokenCreated { mint: mint_key, creator: creator_key, creator_fee_bps });
        Ok(())
    }

    /// Buy tokens with `sol_in` lamports on the bonding curve.
    pub fn buy(ctx: Context<Trade>, sol_in: u64, min_token_out: u64) -> Result<()> {
        require!(sol_in > 0, LaunchpadError::ZeroAmount);
        require!(!ctx.accounts.bonding_curve.complete, LaunchpadError::CurveComplete);

        let (v_sol, v_tok, r_tok, bump, mint_key, fee_bps) = {
            let c = &ctx.accounts.bonding_curve;
            (c.virtual_sol_reserves, c.virtual_token_reserves, c.real_token_reserves, c.bump, c.mint,
             c.creator_fee_bps)
        };

        // The creator fee comes off the top, so the curve only ever sees - and
        // only ever owes back - the net amount. Quoting against sol_in minus the
        // fee keeps the curve's k in step with the lamports it actually holds.
        let fee = fee_of(sol_in, fee_bps)?;
        let curve_in = sub(sol_in, fee)?;
        require!(curve_in > 0, LaunchpadError::ZeroAmount);

        let token_out = curve::tokens_out_for_sol_in(curve_in, v_sol, v_tok, r_tok)
            .ok_or(LaunchpadError::MathOverflow)?;
        require!(token_out > 0, LaunchpadError::InsufficientReserves);
        require!(token_out >= min_token_out, LaunchpadError::SlippageExceeded);

        // SOL: user -> curve PDA (full amount, one CPI), then the fee moves on to
        // the creator by direct lamport debit. Routing it through the PDA rather
        // than a second system transfer means the creator account never has to be
        // system-owned, so a squads multisig or PDA creator still gets paid.
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.user.to_account_info(),
                    to: ctx.accounts.bonding_curve.to_account_info(),
                },
            ),
            sol_in,
        )?;
        if fee > 0 {
            **ctx.accounts.bonding_curve.to_account_info().try_borrow_mut_lamports()? -= fee;
            **ctx.accounts.creator.to_account_info().try_borrow_mut_lamports()? += fee;
        }

        // Tokens: curve vault -> user, curve PDA signs.
        let seeds: &[&[u8]] = &[BONDING_CURVE_SEED, mint_key.as_ref(), &[bump]];
        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.curve_vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.user_ata.to_account_info(),
                    authority: ctx.accounts.bonding_curve.to_account_info(),
                },
                &[seeds],
            ),
            token_out,
            DECIMALS,
        )?;

        let graduation_threshold = ctx.accounts.global.graduation_sol_lamports;
        let user_key = ctx.accounts.user.key();

        let (just_graduated, vsr, vtr, rsr, rtr) = {
            let curve = &mut ctx.accounts.bonding_curve;
            curve.virtual_sol_reserves = add(curve.virtual_sol_reserves, curve_in)?;
            curve.virtual_token_reserves = sub(curve.virtual_token_reserves, token_out)?;
            curve.real_sol_reserves = add(curve.real_sol_reserves, curve_in)?;
            curve.real_token_reserves = sub(curve.real_token_reserves, token_out)?;
            let grad = !curve.complete && curve.real_sol_reserves >= graduation_threshold;
            if grad {
                curve.complete = true;
            }
            (grad, curve.virtual_sol_reserves, curve.virtual_token_reserves,
             curve.real_sol_reserves, curve.real_token_reserves)
        };

        if just_graduated {
            emit!(Graduated { mint: mint_key, real_sol_reserves: rsr, real_token_reserves: rtr });
        }
        emit!(Traded {
            mint: mint_key, user: user_key, is_buy: true,
            sol_amount: sol_in, token_amount: token_out, creator_fee: fee,
            virtual_sol_reserves: vsr, virtual_token_reserves: vtr,
        });
        Ok(())
    }

    /// Sell tokens back to the bonding curve for SOL.
    pub fn sell(ctx: Context<Trade>, token_in: u64, min_sol_out: u64) -> Result<()> {
        require!(token_in > 0, LaunchpadError::ZeroAmount);
        require!(!ctx.accounts.bonding_curve.complete, LaunchpadError::CurveComplete);

        let (v_sol, v_tok, r_sol, mint_key, fee_bps) = {
            let c = &ctx.accounts.bonding_curve;
            (c.virtual_sol_reserves, c.virtual_token_reserves, c.real_sol_reserves, c.mint,
             c.creator_fee_bps)
        };

        let sol_out = curve::sol_out_for_tokens_in(token_in, v_sol, v_tok, r_sol)
            .ok_or(LaunchpadError::MathOverflow)?;
        require!(sol_out > 0, LaunchpadError::InsufficientReserves);
        // The curve pays out sol_out either way; the fee is skimmed from the
        // seller's proceeds, so slippage is checked against what they receive.
        let fee = fee_of(sol_out, fee_bps)?;
        let user_out = sub(sol_out, fee)?;
        require!(user_out > 0, LaunchpadError::InsufficientReserves);
        require!(user_out >= min_sol_out, LaunchpadError::SlippageExceeded);

        // Tokens: user -> curve vault.
        transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.user_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.curve_vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            token_in,
            DECIMALS,
        )?;

        // SOL: curve PDA -> user, plus the fee on to the creator. Both are
        // program-owned moves, so lamports are debited/credited directly.
        **ctx.accounts.bonding_curve.to_account_info().try_borrow_mut_lamports()? -= sol_out;
        **ctx.accounts.user.to_account_info().try_borrow_mut_lamports()? += user_out;
        if fee > 0 {
            **ctx.accounts.creator.to_account_info().try_borrow_mut_lamports()? += fee;
        }

        let user_key = ctx.accounts.user.key();
        let (vsr, vtr) = {
            let curve = &mut ctx.accounts.bonding_curve;
            curve.virtual_token_reserves = add(curve.virtual_token_reserves, token_in)?;
            curve.virtual_sol_reserves = sub(curve.virtual_sol_reserves, sol_out)?;
            curve.real_token_reserves = add(curve.real_token_reserves, token_in)?;
            curve.real_sol_reserves = sub(curve.real_sol_reserves, sol_out)?;
            (curve.virtual_sol_reserves, curve.virtual_token_reserves)
        };

        emit!(Traded {
            mint: mint_key, user: user_key, is_buy: false,
            sol_amount: sol_out, token_amount: token_in, creator_fee: fee,
            virtual_sol_reserves: vsr, virtual_token_reserves: vtr,
        });
        Ok(())
    }

    /// Step 1 of graduation: wrap the curve's raised SOL into wrapped SOL.
    ///
    /// PolyxSwap is a token/token AMM — that is what makes it a general DEX an
    /// aggregator can route through, rather than a SOL-only side pocket — so the
    /// curve's native lamports have to become wSOL before they can be deposited.
    ///
    /// Graduation is three separate transactions (prepare, open, seed) on
    /// purpose. Done as one it would mean creating a pool, an LP mint, two
    /// vaults and two associated token accounts in a single transaction while
    /// also moving funds; splitting it keeps every step small, independently
    /// retryable and impossible to half-apply. Each one is permissionless.
    pub fn prepare_migration(ctx: Context<PrepareMigration>) -> Result<()> {
        let curve = &ctx.accounts.bonding_curve;
        require!(curve.complete, LaunchpadError::NotGraduated);
        require!(!curve.migration_prepared, LaunchpadError::AlreadyPrepared);
        let sol_amount = curve.real_sol_reserves;
        require!(sol_amount > 0, LaunchpadError::InsufficientReserves);

        // Lamports: curve PDA -> its own wSOL account, then tell the token
        // program to recognise them. The account's rent-exempt balance is
        // already there and is not part of `amount`, so this credits exactly
        // the raised SOL.
        **ctx.accounts.bonding_curve.to_account_info().try_borrow_mut_lamports()? -= sol_amount;
        **ctx.accounts.curve_wsol.to_account_info().try_borrow_mut_lamports()? += sol_amount;
        sync_native(CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            SyncNative { account: ctx.accounts.curve_wsol.to_account_info() },
        ))?;

        ctx.accounts.bonding_curve.migration_prepared = true;
        emit!(MigrationPrepared { mint: ctx.accounts.bonding_curve.mint, sol_amount });
        Ok(())
    }

    /// Step 2: open the PolyxSwap pool for wSOL / this coin.
    ///
    /// This has to go through the launchpad rather than calling PolyxSwap
    /// directly, because the pool's creator and fee rate are copied from the
    /// curve. Called directly, whoever got there first could open the pool
    /// naming themselves as the fee payee.
    pub fn open_pool(ctx: Context<OpenPool>) -> Result<()> {
        let curve = &ctx.accounts.bonding_curve;
        require!(curve.complete, LaunchpadError::NotGraduated);
        require!(curve.migration_prepared, LaunchpadError::NotPrepared);

        // The pool address is a function of the sorted pair, so the caller picks
        // the order; all we care about is that it really is this coin and wSOL.
        let (a, b) = (ctx.accounts.mint_a.key(), ctx.accounts.mint_b.key());
        let coin = curve.mint;
        let wsol = anchor_spl::token::spl_token::native_mint::ID;
        require!(
            (a == coin && b == wsol) || (a == wsol && b == coin),
            LaunchpadError::WrongPair
        );

        polyx_swap::cpi::create_pool(
            CpiContext::new(
                ctx.accounts.polyx_swap_program.to_account_info(),
                polyx_swap::cpi::accounts::CreatePool {
                    pool: ctx.accounts.pool.to_account_info(),
                    mint_a: ctx.accounts.mint_a.to_account_info(),
                    mint_b: ctx.accounts.mint_b.to_account_info(),
                    lp_mint: ctx.accounts.lp_mint.to_account_info(),
                    vault_a: ctx.accounts.vault_a.to_account_info(),
                    vault_b: ctx.accounts.vault_b.to_account_info(),
                    creator: ctx.accounts.creator.to_account_info(),
                    payer: ctx.accounts.payer.to_account_info(),
                    token_program_a: ctx.accounts.token_program_a.to_account_info(),
                    token_program_b: ctx.accounts.token_program_b.to_account_info(),
                    lp_token_program: ctx.accounts.lp_token_program.to_account_info(),
                    associated_token_program: ctx.accounts.associated_token_program.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                },
            ),
            curve.creator_fee_bps,
        )?;

        emit!(PoolOpened { mint: coin, pool: ctx.accounts.pool.key(), creator: curve.creator });
        Ok(())
    }

    /// Step 3: move everything the curve holds into the pool and lock the LP.
    ///
    /// The deposit is the curve vault's whole token balance — the reserved pool
    /// allocation (`token_total_supply - initial_real_token_reserves`, 206.9M on
    /// the production curve) plus anything the curve did not sell — paired with
    /// the wrapped SOL from step 1. At the designed graduation point the curve
    /// has sold out, so this lands the pool on the curve's exit price.
    ///
    /// The LP goes to the curve PDA's own LP account. The launchpad has no
    /// instruction that moves tokens out of it, so that liquidity is locked by
    /// construction — but anyone can still add their own via PolyxSwap, which
    /// is the point of graduating into a real AMM instead of a frozen pool.
    pub fn seed_pool(ctx: Context<SeedPool>) -> Result<()> {
        let (complete, prepared, coin, bump, fee_bps) = {
            let c = &ctx.accounts.bonding_curve;
            (c.complete, c.migration_prepared, c.mint, c.bump, c.creator_fee_bps)
        };
        require!(complete, LaunchpadError::NotGraduated);
        require!(prepared, LaunchpadError::NotPrepared);
        let _ = fee_bps;

        let token_amount = ctx.accounts.curve_vault.amount;
        let sol_amount = ctx.accounts.curve_wsol.amount;
        require!(token_amount > 0 && sol_amount > 0, LaunchpadError::InsufficientReserves);

        // Whichever way the pair sorted, side A is whichever mint PolyxSwap
        // recorded first.
        let a_is_coin = ctx.accounts.mint_a.key() == coin;
        let (max_a, max_b) = if a_is_coin {
            (token_amount, sol_amount)
        } else {
            (sol_amount, token_amount)
        };

        let seeds: &[&[u8]] = &[BONDING_CURVE_SEED, coin.as_ref(), &[bump]];
        polyx_swap::cpi::add_liquidity(
            CpiContext::new_with_signer(
                ctx.accounts.polyx_swap_program.to_account_info(),
                polyx_swap::cpi::accounts::Liquidity {
                    pool: ctx.accounts.pool.to_account_info(),
                    mint_a: ctx.accounts.mint_a.to_account_info(),
                    mint_b: ctx.accounts.mint_b.to_account_info(),
                    lp_mint: ctx.accounts.lp_mint.to_account_info(),
                    vault_a: ctx.accounts.vault_a.to_account_info(),
                    vault_b: ctx.accounts.vault_b.to_account_info(),
                    user_a: ctx.accounts.user_a.to_account_info(),
                    user_b: ctx.accounts.user_b.to_account_info(),
                    user_lp: ctx.accounts.curve_lp.to_account_info(),
                    pool_lp_locked: ctx.accounts.pool_lp_locked.to_account_info(),
                    user: ctx.accounts.bonding_curve.to_account_info(),
                    payer: ctx.accounts.payer.to_account_info(),
                    token_program_a: ctx.accounts.token_program_a.to_account_info(),
                    token_program_b: ctx.accounts.token_program_b.to_account_info(),
                    lp_token_program: ctx.accounts.lp_token_program.to_account_info(),
                    associated_token_program: ctx.accounts.associated_token_program.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                },
                &[seeds],
            ),
            max_a,
            max_b,
            0, // take whatever LP the deposit earns; nobody is quoting against it
        )?;

        let curve = &mut ctx.accounts.bonding_curve;
        curve.real_token_reserves = 0;
        curve.real_sol_reserves = 0;

        emit!(Migrated {
            mint: coin, pool: ctx.accounts.pool.key(),
            token_amount, sol_amount,
        });
        Ok(())
    }
}

// ===========================================================================
// PDA seeds + checked helpers
// ===========================================================================

pub const GLOBAL_SEED: &[u8] = b"global";
pub const BONDING_CURVE_SEED: &[u8] = b"bonding_curve";
pub const POOL_SEED: &[u8] = b"pool";

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or(LaunchpadError::MathOverflow.into())
}
fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or(LaunchpadError::MathOverflow.into())
}

// ===========================================================================
// Bonding-curve math — constant product (`x·y=k`) over virtual reserves.
// ===========================================================================

pub mod curve {
    pub fn tokens_out_for_sol_in(sol_in: u64, virtual_sol: u64, virtual_token: u64, real_token: u64) -> Option<u64> {
        if sol_in == 0 { return Some(0); }
        let k = (virtual_sol as u128).checked_mul(virtual_token as u128)?;
        let new_virtual_sol = (virtual_sol as u128).checked_add(sol_in as u128)?;
        let new_virtual_token = k.checked_div(new_virtual_sol)?;
        let mut tokens_out = (virtual_token as u128).checked_sub(new_virtual_token)?;
        let real_token = real_token as u128;
        if tokens_out > real_token { tokens_out = real_token; }
        u64::try_from(tokens_out).ok()
    }

    pub fn sol_out_for_tokens_in(token_in: u64, virtual_sol: u64, virtual_token: u64, real_sol: u64) -> Option<u64> {
        if token_in == 0 { return Some(0); }
        let k = (virtual_sol as u128).checked_mul(virtual_token as u128)?;
        let new_virtual_token = (virtual_token as u128).checked_add(token_in as u128)?;
        let new_virtual_sol = k.checked_div(new_virtual_token)?;
        let mut sol_out = (virtual_sol as u128).checked_sub(new_virtual_sol)?;
        let real_sol = real_sol as u128;
        if sol_out > real_sol { sol_out = real_sol; }
        u64::try_from(sol_out).ok()
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        const V_SOL: u64 = 30_000_000_000;
        const V_TOK: u64 = 1_073_000_000_000_000;
        const R_TOK: u64 = 793_100_000_000_000;
        #[test]
        fn buy_monotonic_and_capped() {
            let a = tokens_out_for_sol_in(1_000_000_000, V_SOL, V_TOK, R_TOK).unwrap();
            let b = tokens_out_for_sol_in(2_000_000_000, V_SOL, V_TOK, R_TOK).unwrap();
            assert!(a > 0 && b > a);
            assert!(tokens_out_for_sol_in(u64::MAX / 2, V_SOL, V_TOK, R_TOK).unwrap() <= R_TOK);
        }
        #[test]
        fn round_trip_cannot_mint_sol() {
            let sol_in = 5_000_000_000u64;
            let tok = tokens_out_for_sol_in(sol_in, V_SOL, V_TOK, R_TOK).unwrap();
            let back = sol_out_for_tokens_in(tok, V_SOL + sol_in, V_TOK - tok, sol_in).unwrap();
            assert!(back <= sol_in);
        }
    }
}

// ===========================================================================
// Instruction params + account contexts
// ===========================================================================

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitializeParams {
    pub mint_decimals: u8,
    pub token_total_supply: u64,
    pub initial_virtual_token_reserves: u64,
    pub initial_virtual_sol_reserves: u64,
    pub initial_real_token_reserves: u64,
    pub graduation_sol_lamports: u64,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(init, payer = authority, space = Global::LEN, seeds = [GLOBAL_SEED], bump)]
    pub global: Account<'info, Global>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Create<'info> {
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        init, payer = creator,
        mint::decimals = DECIMALS,
        mint::authority = bonding_curve,
        mint::token_program = token_program,
        extensions::metadata_pointer::authority = bonding_curve,
        extensions::metadata_pointer::metadata_address = mint,
    )]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init, payer = creator, space = BondingCurve::LEN,
        seeds = [BONDING_CURVE_SEED, mint.key().as_ref()], bump
    )]
    pub bonding_curve: Account<'info, BondingCurve>,
    #[account(
        init, payer = creator,
        associated_token::mint = mint,
        associated_token::authority = bonding_curve,
        associated_token::token_program = token_program,
    )]
    pub curve_vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub creator: Signer<'info>,
    pub token_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        mut, seeds = [BONDING_CURVE_SEED, mint.key().as_ref()], bump = bonding_curve.bump,
        has_one = mint,
    )]
    pub bonding_curve: Account<'info, BondingCurve>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = bonding_curve, associated_token::token_program = token_program)]
    pub curve_vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = user, associated_token::token_program = token_program)]
    pub user_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub user: Signer<'info>,
    /// Payee for the optional creator fee. Pinned to the address recorded on the
    /// curve at launch, so a caller cannot redirect the fee. Still required when
    /// the fee is 0 (it is simply never credited) to keep the account layout the
    /// same for every launch.
    /// CHECK: address-constrained to bonding_curve.creator; lamports only.
    #[account(mut, address = bonding_curve.creator)]
    pub creator: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PrepareMigration<'info> {
    #[account(
        mut, seeds = [BONDING_CURVE_SEED, bonding_curve.mint.as_ref()], bump = bonding_curve.bump,
    )]
    pub bonding_curve: Box<Account<'info, BondingCurve>>,

    #[account(address = anchor_spl::token::spl_token::native_mint::ID)]
    pub wsol_mint: Box<InterfaceAccount<'info, Mint>>,
    /// The curve's own wrapped-SOL account. init_if_needed so a retry after a
    /// failed transaction does not get stuck on an account that already exists.
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = wsol_mint,
        associated_token::authority = bonding_curve,
        associated_token::token_program = token_program,
    )]
    pub curve_wsol: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut)]
    pub payer: Signer<'info>,
    /// Legacy SPL Token: wrapped SOL lives there, not on Token-2022.
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Pass-through accounts for `polyx_swap::create_pool`. They are unchecked here
/// on purpose: PolyxSwap's own `CreatePool` constraints validate every one of
/// them when the CPI runs, and duplicating that here would only add a second
/// place to get it wrong. What the launchpad does check is the part PolyxSwap
/// cannot know: that the pair is this coin against wSOL, and that the fee payee
/// is the curve's recorded creator.
#[derive(Accounts)]
pub struct OpenPool<'info> {
    #[account(seeds = [BONDING_CURVE_SEED, bonding_curve.mint.as_ref()], bump = bonding_curve.bump)]
    pub bonding_curve: Box<Account<'info, BondingCurve>>,

    /// CHECK: validated by PolyxSwap; the pair is checked in-handler.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub mint_a: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub mint_b: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub lp_mint: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub vault_a: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub vault_b: UncheckedAccount<'info>,
    /// Fee payee for the pool, pinned to whoever launched the coin.
    /// CHECK: address-constrained; recorded by PolyxSwap, never read here.
    #[account(address = bonding_curve.creator)]
    pub creator: UncheckedAccount<'info>,

    #[account(mut)]
    pub payer: Signer<'info>,

    /// CHECK: validated by PolyxSwap.
    pub token_program_a: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub token_program_b: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub lp_token_program: UncheckedAccount<'info>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub polyx_swap_program: Program<'info, polyx_swap::program::PolyxSwap>,
}

#[derive(Accounts)]
pub struct SeedPool<'info> {
    #[account(
        mut, seeds = [BONDING_CURVE_SEED, bonding_curve.mint.as_ref()], bump = bonding_curve.bump,
    )]
    pub bonding_curve: Box<Account<'info, BondingCurve>>,
    #[account(address = bonding_curve.mint)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,

    // Typed, because the deposit amounts are read off them.
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = bonding_curve,
        associated_token::token_program = token_program_coin,
    )]
    pub curve_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = anchor_spl::token::spl_token::native_mint::ID)]
    pub wsol_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        associated_token::mint = wsol_mint,
        associated_token::authority = bonding_curve,
        associated_token::token_program = token_program_wsol,
    )]
    pub curve_wsol: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub mint_a: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub mint_b: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub lp_mint: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub vault_a: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub vault_b: UncheckedAccount<'info>,
    /// Source for side A — one of curve_vault / curve_wsol, whichever matches
    /// mint_a. PolyxSwap enforces that the curve owns it.
    /// CHECK: validated by PolyxSwap (token::authority = user).
    #[account(mut)]
    pub user_a: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap (token::authority = user).
    #[account(mut)]
    pub user_b: UncheckedAccount<'info>,
    /// The curve's LP account. Nothing in this program can move tokens out of
    /// it, so the migration LP is locked for good.
    /// CHECK: validated by PolyxSwap as the curve's ATA for lp_mint.
    #[account(mut)]
    pub curve_lp: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    #[account(mut)]
    pub pool_lp_locked: UncheckedAccount<'info>,

    #[account(mut)]
    pub payer: Signer<'info>,

    /// Token program the coin's mint lives on (Token-2022 for our launches).
    pub token_program_coin: Program<'info, Token2022>,
    /// Token program wrapped SOL lives on (legacy SPL Token).
    pub token_program_wsol: Program<'info, Token>,
    /// CHECK: validated by PolyxSwap.
    pub token_program_a: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub token_program_b: UncheckedAccount<'info>,
    /// CHECK: validated by PolyxSwap.
    pub lp_token_program: UncheckedAccount<'info>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub polyx_swap_program: Program<'info, polyx_swap::program::PolyxSwap>,
}

// ===========================================================================
// Account state
// ===========================================================================

#[account]
pub struct Global {
    pub authority: Pubkey,
    pub initialized: bool,
    pub mint_decimals: u8,
    pub token_total_supply: u64,
    pub initial_virtual_token_reserves: u64,
    pub initial_virtual_sol_reserves: u64,
    pub initial_real_token_reserves: u64,
    pub graduation_sol_lamports: u64,
    pub fee_basis_points: u16,
    pub bump: u8,
}
impl Global { pub const LEN: usize = 8 + 32 + 1 + 1 + 8 * 5 + 2 + 1; }

#[account]
pub struct BondingCurve {
    pub mint: Pubkey,
    pub creator: Pubkey,
    pub virtual_token_reserves: u64,
    pub virtual_sol_reserves: u64,
    pub real_token_reserves: u64,
    pub real_sol_reserves: u64,
    pub token_total_supply: u64,
    pub complete: bool,
    /// Optional, creator-set, immutable after launch. 0 = no fee at all.
    pub creator_fee_bps: u16,
    /// Set by prepare_migration once the raised SOL is wrapped. Makes the three
    /// graduation steps ordered and each one safe to retry.
    pub migration_prepared: bool,
    pub bump: u8,
}
impl BondingCurve { pub const LEN: usize = 8 + 32 + 32 + 8 * 5 + 1 + 2 + 1 + 1; }

// ===========================================================================
// Events
// ===========================================================================

#[event]
pub struct TokenCreated { pub mint: Pubkey, pub creator: Pubkey, pub creator_fee_bps: u16 }

#[event]
pub struct Traded {
    pub mint: Pubkey, pub user: Pubkey, pub is_buy: bool,
    pub sol_amount: u64, pub token_amount: u64,
    /// Lamports paid to the creator out of sol_amount (0 for a no-fee launch).
    pub creator_fee: u64,
    pub virtual_sol_reserves: u64, pub virtual_token_reserves: u64,
}

#[event]
pub struct Graduated { pub mint: Pubkey, pub real_sol_reserves: u64, pub real_token_reserves: u64 }

#[event]
pub struct MigrationPrepared { pub mint: Pubkey, pub sol_amount: u64 }

#[event]
pub struct PoolOpened { pub mint: Pubkey, pub pool: Pubkey, pub creator: Pubkey }

#[event]
pub struct Migrated {
    pub mint: Pubkey, pub pool: Pubkey,
    pub token_amount: u64, pub sol_amount: u64,
}

// ===========================================================================
// Errors
// ===========================================================================

#[error_code]
pub enum LaunchpadError {
    #[msg("Global config is already initialized")]
    AlreadyInitialized,
    #[msg("Global config is not initialized")]
    NotInitialized,
    #[msg("Bonding curve is complete; this token has graduated to the AMM")]
    CurveComplete,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Output amount is below the requested minimum (slippage)")]
    SlippageExceeded,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Not enough reserves on the curve to fill this trade")]
    InsufficientReserves,
    #[msg("Curve has not reached the graduation threshold")]
    NotGraduated,
    #[msg("Metadata name/symbol/uri too long")]
    MetadataTooLong,
    #[msg("Creator fee exceeds the 5% (500 bps) maximum")]
    CreatorFeeTooHigh,
    #[msg("This curve's SOL has already been wrapped for migration")]
    AlreadyPrepared,
    #[msg("Call prepare_migration first to wrap the curve's SOL")]
    NotPrepared,
    #[msg("The pool pair must be this coin against wrapped SOL")]
    WrongPair,
}

// ===========================================================================
// Creator-fee unit tests
// ===========================================================================

#[cfg(test)]
mod fee_tests {
    use super::*;

    #[test]
    fn zero_bps_is_free() {
        assert_eq!(fee_of(1_000_000_000, 0).unwrap(), 0);
        assert_eq!(fee_of(u64::MAX, 0).unwrap(), 0);
    }

    #[test]
    fn rounds_down_so_the_curve_is_never_short() {
        // 1 lamport at 3% rounds to 0 rather than 1: the fee may never exceed
        // the amount it is taken from, or sub() underflows and the trade fails.
        assert_eq!(fee_of(1, 300).unwrap(), 0);
        assert_eq!(fee_of(1_000_000_000, 300).unwrap(), 30_000_000);
        assert_eq!(fee_of(333, 300).unwrap(), 9); // 9.99 -> 9
    }

    #[test]
    fn fee_never_exceeds_the_amount() {
        for amount in [0u64, 1, 2, 9_999, 1_000_000_000, u64::MAX] {
            for bps in [0u16, 1, 300, MAX_CREATOR_FEE_BPS] {
                let f = fee_of(amount, bps).unwrap();
                assert!(f <= amount, "fee {f} > amount {amount} at {bps} bps");
            }
        }
    }

    #[test]
    fn max_bps_is_five_percent() {
        assert_eq!(MAX_CREATOR_FEE_BPS, 500);
        assert_eq!(fee_of(10_000_000_000, MAX_CREATOR_FEE_BPS).unwrap(), 500_000_000);
    }
}

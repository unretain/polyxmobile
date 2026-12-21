use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::system_program;
use anchor_spl::{
    associated_token::{self, AssociatedToken},
    token::Token,
    token_2022::{
        spl_token_2022::{
            self as spl_t22,
            extension::{
                metadata_pointer, BaseStateWithExtensions, ExtensionType, StateWithExtensions,
            },
            instruction::AuthorityType,
            state::Mint as SplMint,
        },
        Token2022,
    },
    token_interface::{
        burn, close_account, mint_to, set_authority, sync_native, transfer_checked, Burn, CloseAccount, Mint,
        MintTo, SetAuthority, SyncNative, TokenAccount, TokenInterface, TransferChecked,
    },
};

// One program, one binary: PolyxSwap (the AMM) is compiled in and its
// instructions are exposed below. Its declare_id is this same value.
pub mod amm;
use amm::*;

// Written for Anchor 0.29 / spl-token-2022 0.9, the versions Solana Playground
// builds with. Anchor 0.29 has no Token-2022 metadata helpers, so `create`
// makes the mint with direct Token-2022 instructions.
use spl_pod::optional_keys::OptionalNonZeroPubkey;
use spl_token_metadata_interface::{instruction as metadata_ix, state::TokenMetadata};

declare_id!("CCkwT5o6ieiyxuJvMJNtmrVe1tBwKU7sK47QLCnfTgL4");

const DECIMALS: u8 = 6;

pub const MAX_CREATOR_FEE_BPS: u16 = 500;

/// Creator fee on `amount`, rounded UP as pump does, so no trade is small
/// enough to slip under the fee. Never exceeds `amount` while bps <= 10_000.
fn fee_of(amount: u64, bps: u16) -> Result<u64> {
    curve::fee_ceil(amount, bps).ok_or(LaunchpadError::MathOverflow.into())
}

/// Public pools only take plain mints: a legacy SPL mint, or a Token-2022 mint
/// whose only extensions are metadata. Anything else (transfer fees, permanent
/// delegate, transfer hooks, pausable, default-frozen accounts, ...) lets the
/// issuer move or shrink vault balances behind the pool's counters, so the
/// last LPs or the creator could not be paid. PumpSwap enforces the same set.
fn require_plain_mint(mint: &AccountInfo) -> Result<()> {
    if *mint.owner != anchor_spl::token_2022::spl_token_2022::ID {
        return Ok(());
    }
    let data = mint.try_borrow_data()?;
    let state = StateWithExtensions::<SplMint>::unpack(&data)?;
    for ext in state.get_extension_types()? {
        require!(
            matches!(ext, ExtensionType::MetadataPointer | ExtensionType::TokenMetadata),
            LaunchpadError::MintExtensionNotAllowed
        );
    }
    Ok(())
}

/// Each vault must hold at least what the pool's counters say is in it:
/// reserves plus unclaimed creator fees. Checked after every instruction that
/// moves pool tokens, so a counter bug can never pay LP money out as fees.
fn require_vaults_cover(pool: &Pool, vault_a: u64, vault_b: u64) -> Result<()> {
    require!(vault_a >= add(pool.reserve_a, pool.creator_fees_a)?, LaunchpadError::VaultShort);
    require!(vault_b >= add(pool.reserve_b, pool.creator_fees_b)?, LaunchpadError::VaultShort);
    Ok(())
}

#[program]
pub mod polyx_launchpad {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, params: InitializeParams) -> Result<()> {
        require!(!ctx.accounts.global.initialized, LaunchpadError::AlreadyInitialized);
        params.validate()?;
        let g = &mut ctx.accounts.global;
        g.authority = ctx.accounts.authority.key();
        g.initialized = true;
        g.apply(&params);
        g.fee_basis_points = 0;
        g.bump = ctx.bumps.global;
        Ok(())
    }

    /// Re-point the economics for launches created from now on. Coins already
    /// on a curve keep the terms they launched under: `create` snapshots the
    /// threshold onto the curve and `buy` reads it from there, never from here.
    pub fn set_launch_params(ctx: Context<SetLaunchParams>, params: InitializeParams) -> Result<()> {
        params.validate()?;
        ctx.accounts.global.apply(&params);
        emit!(LaunchParamsChanged {
            graduation_sol_lamports: params.graduation_sol_lamports,
            initial_real_token_reserves: params.initial_real_token_reserves,
        });
        Ok(())
    }

    pub fn create(
        ctx: Context<Create>,
        name: String,
        symbol: String,
        uri: String,
        creator_fee_bps: u16,
    ) -> Result<()> {
        require!(ctx.accounts.global.initialized, LaunchpadError::NotInitialized);
        require!(name.len() <= 32 && symbol.len() <= 13 && uri.len() <= 200, LaunchpadError::MetadataTooLong);
        require!(creator_fee_bps <= MAX_CREATOR_FEE_BPS, LaunchpadError::CreatorFeeTooHigh);

        let mint_key = ctx.accounts.mint.key();
        let creator_key = ctx.accounts.creator.key();
        let bump = ctx.bumps.bonding_curve;
        let total_supply = ctx.accounts.global.token_total_supply;
        let ivt = ctx.accounts.global.initial_virtual_token_reserves;
        let ivs = ctx.accounts.global.initial_virtual_sol_reserves;
        let irt = ctx.accounts.global.initial_real_token_reserves;
        let grad = ctx.accounts.global.graduation_sol_lamports;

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
            curve.graduation_sol_lamports = grad;
            curve.creator_fee_accrued = 0;
        }

        let seeds: &[&[u8]] = &[BONDING_CURVE_SEED, mint_key.as_ref(), &[bump]];
        let curve_key = ctx.accounts.bonding_curve.key();
        let token_program = ctx.accounts.token_program.to_account_info();
        let mint_ai = ctx.accounts.mint.to_account_info();
        let curve_ai = ctx.accounts.bonding_curve.to_account_info();

        // 1. Allocate the mint, owned by Token-2022, with room for the metadata
        //    pointer. Token-2022 grows it for the metadata in step 4; the rent
        //    for that growth is deposited now, so the account is never short.
        let base_len =
            ExtensionType::try_calculate_account_len::<SplMint>(&[ExtensionType::MetadataPointer])?;
        let metadata = TokenMetadata {
            update_authority: OptionalNonZeroPubkey::try_from(Some(curve_key))?,
            mint: mint_key,
            name: name.clone(),
            symbol: symbol.clone(),
            uri: uri.clone(),
            additional_metadata: vec![],
        };
        let full_len = base_len
            .checked_add(metadata.tlv_size_of()?)
            .ok_or(LaunchpadError::MathOverflow)?;
        create_owned_account(
            &ctx.accounts.creator.to_account_info(),
            &mint_ai,
            &ctx.accounts.system_program.to_account_info(),
            Rent::get()?.minimum_balance(full_len),
            base_len,
            &spl_t22::ID,
        )?;

        // 2. The metadata lives in the mint itself. No pointer authority, so the
        //    pointer can never be moved.
        invoke(
            &metadata_pointer::instruction::initialize(&spl_t22::ID, &mint_key, None, Some(mint_key))?,
            &[mint_ai.clone(), token_program.clone()],
        )?;

        // 3. Mint with the curve as mint authority and no freeze authority.
        invoke(
            &spl_t22::instruction::initialize_mint2(&spl_t22::ID, &mint_key, &curve_key, None, DECIMALS)?,
            &[mint_ai.clone(), token_program.clone()],
        )?;

        // 4. Name, symbol and image link, signed by the curve as mint authority.
        invoke_signed(
            &metadata_ix::initialize(
                &spl_t22::ID, &mint_key, &curve_key, &mint_key, &curve_key,
                name.clone(), symbol.clone(), uri.clone(),
            ),
            &[mint_ai.clone(), curve_ai.clone(), mint_ai.clone(), curve_ai.clone(), token_program.clone()],
            &[seeds],
        )?;

        // 5. Lock the metadata for good, as pump does: with no update authority
        //    the name, symbol and image can never be changed, by us or by an
        //    upgrade. Rug checkers flag coins whose metadata is still mutable.
        invoke_signed(
            &metadata_ix::update_authority(
                &spl_t22::ID, &mint_key, &curve_key, OptionalNonZeroPubkey::default(),
            ),
            &[mint_ai.clone(), curve_ai.clone(), token_program.clone()],
            &[seeds],
        )?;

        // Belt and braces: if the metadata ever came out larger than sized for,
        // the creator tops the mint up to rent-exempt.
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

        // 6. The curve's token account. Its address is pinned in `Create`.
        associated_token::create(CpiContext::new(
            ctx.accounts.associated_token_program.to_account_info(),
            associated_token::Create {
                payer: ctx.accounts.creator.to_account_info(),
                associated_token: ctx.accounts.curve_vault.to_account_info(),
                authority: ctx.accounts.bonding_curve.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
                token_program: ctx.accounts.token_program.to_account_info(),
            },
        ))?;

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

        let event = TokenCreated {
            mint: mint_key,
            creator: creator_key,
            creator_fee_bps,
            name,
            symbol,
            uri,
            bonding_curve: ctx.accounts.bonding_curve.key(),
            timestamp: Clock::get()?.unix_timestamp,
            virtual_token_reserves: ivt,
            virtual_sol_reserves: ivs,
            real_token_reserves: irt,
            token_total_supply: total_supply,
            token_program: ctx.accounts.token_program.key(),
        };
        emit!(event);
        Ok(())
    }

    pub fn buy(ctx: Context<Trade>, sol_in: u64, min_token_out: u64) -> Result<()> {
        require!(sol_in > 0, LaunchpadError::ZeroAmount);
        // As pump: every buy must carry a slippage limit.
        require!(min_token_out > 0, LaunchpadError::ZeroAmount);
        require!(!ctx.accounts.bonding_curve.complete, LaunchpadError::CurveComplete);

        let (v_sol, v_tok, r_tok, bump, mint_key, fee_bps) = {
            let c = &ctx.accounts.bonding_curve;
            (c.virtual_sol_reserves, c.virtual_token_reserves, c.real_token_reserves, c.bump, c.mint,
             c.creator_fee_bps)
        };

        // pump's split: the fee is bps of what the curve receives, charged on top,
        // so buy and sell pay the same rate.
        let (curve_in0, fee0) = curve::split_buy(sol_in, fee_bps).ok_or(LaunchpadError::MathOverflow)?;
        require!(curve_in0 > 0, LaunchpadError::ZeroAmount);

        let token_out0 = curve::tokens_out_for_sol_in(curve_in0, v_sol, v_tok, r_tok)
            .ok_or(LaunchpadError::MathOverflow)?;
        require!(token_out0 > 0, LaunchpadError::InsufficientReserves);

        // Last-buyer protection. tokens_out caps at the curve's remaining reserve, so
        // an order bigger than what is left pays only for the remainder: the
        // smallest SOL that buys it all (rounded UP, so the reserve hits exactly 0
        // and the coin graduates), plus the fee on that. The rest stays with the
        // buyer. Reaching this branch means curve_in0 >= needed, and the fee only
        // grows with the amount, so total_paid <= sol_in.
        let (curve_in, fee, token_out) = if token_out0 >= r_tok {
            let needed = curve::sol_to_buy_all(v_sol, v_tok, r_tok)
                .ok_or(LaunchpadError::MathOverflow)?;
            let c_in = needed.min(curve_in0);
            require!(c_in > 0, LaunchpadError::ZeroAmount);
            let t_out = curve::tokens_out_for_sol_in(c_in, v_sol, v_tok, r_tok)
                .ok_or(LaunchpadError::MathOverflow)?;
            (c_in, fee_of(c_in, fee_bps)?, t_out)
        } else {
            (curve_in0, fee0, token_out0)
        };
        let total_paid = add(curve_in, fee)?;
        require!(total_paid <= sol_in, LaunchpadError::MathOverflow);
        require!(token_out > 0, LaunchpadError::InsufficientReserves);
        require!(token_out >= min_token_out, LaunchpadError::SlippageExceeded);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.user.to_account_info(),
                    to: ctx.accounts.bonding_curve.to_account_info(),
                },
            ),
            total_paid,
        )?;
        // The fee stays in the curve account as the creator's accrued income (booked
        // below); nothing is sent to the creator's wallet here, so trading can never
        // be frozen by the state of that wallet.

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

        let user_key = ctx.accounts.user.key();

        let just_graduated = {
            let curve = &mut ctx.accounts.bonding_curve;
            curve.virtual_sol_reserves = add(curve.virtual_sol_reserves, curve_in)?;
            curve.virtual_token_reserves = sub(curve.virtual_token_reserves, token_out)?;
            curve.real_sol_reserves = add(curve.real_sol_reserves, curve_in)?;
            curve.real_token_reserves = sub(curve.real_token_reserves, token_out)?;
            curve.creator_fee_accrued = add(curve.creator_fee_accrued, fee)?;
            // pump's rule: the curve completes when its last token is sold, not at
            // a SOL threshold, so nothing unsold is ever handed to the pool.
            let grad = !curve.complete && curve.real_token_reserves == 0;
            if grad {
                curve.complete = true;
            }
            grad
        };

        let traded = traded_event(&ctx.accounts.bonding_curve, user_key, true, curve_in, token_out, fee)?;
        emit!(traded);
        if just_graduated {
            let done = Graduated {
                mint: mint_key,
                real_sol_reserves: ctx.accounts.bonding_curve.real_sol_reserves,
                real_token_reserves: ctx.accounts.bonding_curve.real_token_reserves,
                user: user_key,
                bonding_curve: ctx.accounts.bonding_curve.key(),
                timestamp: Clock::get()?.unix_timestamp,
            };
            emit!(done);
        }
        Ok(())
    }

    pub fn sell(ctx: Context<Trade>, token_in: u64, min_sol_out: u64) -> Result<()> {
        require!(token_in > 0, LaunchpadError::ZeroAmount);
        require!(!ctx.accounts.bonding_curve.complete, LaunchpadError::CurveComplete);

        let (v_sol, v_tok, r_sol, _mint, fee_bps) = {
            let c = &ctx.accounts.bonding_curve;
            (c.virtual_sol_reserves, c.virtual_token_reserves, c.real_sol_reserves, c.mint,
             c.creator_fee_bps)
        };

        require!(ctx.accounts.user_ata.amount >= token_in, LaunchpadError::NotEnoughTokens);

        // Reverts rather than paying out less if the curve could not cover it.
        let sol_out = curve::sol_out_for_tokens_in(token_in, v_sol, v_tok, r_sol)
            .ok_or(LaunchpadError::InsufficientReserves)?;
        require!(sol_out > 0, LaunchpadError::InsufficientReserves);
        let fee = fee_of(sol_out, fee_bps)?;
        let user_out = sub(sol_out, fee)?;
        require!(user_out > 0, LaunchpadError::InsufficientReserves);
        require!(user_out >= min_sol_out, LaunchpadError::SlippageExceeded);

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

        // Pay the seller only their net; the fee stays in the curve account as the
        // creator's accrued income (booked below). The curve's lamports fall by
        // user_out = sol_out - fee, which is exactly real_sol_reserves down by sol_out
        // and creator_fee_accrued up by fee.
        **ctx.accounts.bonding_curve.to_account_info().try_borrow_mut_lamports()? -= user_out;
        **ctx.accounts.user.to_account_info().try_borrow_mut_lamports()? += user_out;

        let user_key = ctx.accounts.user.key();
        {
            let curve = &mut ctx.accounts.bonding_curve;
            curve.virtual_token_reserves = add(curve.virtual_token_reserves, token_in)?;
            curve.virtual_sol_reserves = sub(curve.virtual_sol_reserves, sol_out)?;
            curve.real_token_reserves = add(curve.real_token_reserves, token_in)?;
            curve.real_sol_reserves = sub(curve.real_sol_reserves, sol_out)?;
            curve.creator_fee_accrued = add(curve.creator_fee_accrued, fee)?;
        }

        let traded = traded_event(&ctx.accounts.bonding_curve, user_key, false, sol_out, token_in, fee)?;
        emit!(traded);
        Ok(())
    }

    /// Pay out the creator fees a curve has accrued from trading. The creator
    /// signs, so the destination is always a live account — a buy or sell never
    /// touches it, so no wallet state can stall trading. Works before or after
    /// graduation; the parked fee lamports are never swept into the pool.
    pub fn claim_curve_fees(ctx: Context<ClaimCurveFees>) -> Result<()> {
        let amount = ctx.accounts.bonding_curve.creator_fee_accrued;
        require!(amount > 0, LaunchpadError::NoFeesToClaim);
        **ctx.accounts.bonding_curve.to_account_info().try_borrow_mut_lamports()? -= amount;
        **ctx.accounts.creator.to_account_info().try_borrow_mut_lamports()? += amount;
        let mint = ctx.accounts.bonding_curve.mint;
        let curve = &mut ctx.accounts.bonding_curve;
        curve.creator_fee_accrued = 0;
        emit!(CurveFeesClaimed { mint, creator: curve.creator, amount });
        Ok(())
    }

    pub fn prepare_migration(ctx: Context<PrepareMigration>) -> Result<()> {
        let curve = &ctx.accounts.bonding_curve;
        require!(curve.complete, LaunchpadError::NotGraduated);
        require!(!curve.migration_prepared, LaunchpadError::AlreadyPrepared);
        let sol_amount = curve.real_sol_reserves;
        require!(sol_amount > 0, LaunchpadError::InsufficientReserves);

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

    /// Graduation's last step, in ONE instruction as pump does it: create the
    /// coin/wSOL pool and pour the curve's whole balance into it. A pool that
    /// existed empty between two steps could be seeded with dust by anyone,
    /// after which the curve's real seed would fail forever and strand its SOL.
    ///
    /// The LP this deposit earns is counted in lp_supply but NEVER MINTED, so no
    /// token exists that could withdraw it. The reserves it backs are locked
    /// permanently, which is what PumpSwap's burned graduation LP does too.
    pub fn open_pool(ctx: Context<OpenPool>) -> Result<()> {
        let (coin, curve_bump, curve_creator, fee_bps) = {
            let c = &ctx.accounts.bonding_curve;
            c.require_prepared()?;
            (c.mint, c.bump, c.creator, c.creator_fee_bps)
        };
        let wsol = anchor_spl::token::spl_token::native_mint::ID;
        let (a, b) = (ctx.accounts.amm.mint_a.key(), ctx.accounts.amm.mint_b.key());
        require!((a == coin && b == wsol) || (a == wsol && b == coin), LaunchpadError::WrongPair);
        require!(a.to_bytes() < b.to_bytes(), LaunchpadError::MintsNotSorted);
        require_keys_eq!(ctx.accounts.amm.creator.key(), curve_creator, LaunchpadError::WrongPair);

        let token_amount = ctx.accounts.curve_vault.amount;
        let sol_amount = ctx.accounts.curve_wsol.amount;
        require!(token_amount > 0 && sol_amount > 0, LaunchpadError::InsufficientReserves);

        let coin_is_a = a == coin;
        let (max_a, max_b) = if coin_is_a { (token_amount, sol_amount) } else { (sol_amount, token_amount) };
        let (amount_a, amount_b, lp) = quote_deposit(0, 0, 0, max_a, max_b, 0)?;

        let curve_seeds: &[&[u8]] = &[BONDING_CURVE_SEED, coin.as_ref(), &[curve_bump]];
        let signer: &[&[&[u8]]] = &[curve_seeds];
        let curve_ai = ctx.accounts.bonding_curve.to_account_info();
        let (coin_vault, wsol_vault) = if coin_is_a {
            (ctx.accounts.amm.vault_a.to_account_info(), ctx.accounts.amm.vault_b.to_account_info())
        } else {
            (ctx.accounts.amm.vault_b.to_account_info(), ctx.accounts.amm.vault_a.to_account_info())
        };
        take_in(
            &ctx.accounts.token_program_coin.to_account_info(),
            &ctx.accounts.mint.to_account_info(),
            &ctx.accounts.curve_vault.to_account_info(),
            &coin_vault, &curve_ai, token_amount, ctx.accounts.mint.decimals, signer,
        )?;
        take_in(
            &ctx.accounts.token_program_wsol.to_account_info(),
            &ctx.accounts.wsol_mint.to_account_info(),
            &ctx.accounts.curve_wsol.to_account_info(),
            &wsol_vault, &curve_ai, sol_amount, ctx.accounts.wsol_mint.decimals, signer,
        )?;

        // The curve's wSOL account is empty now; close it so whoever paid its rent
        // in prepare_migration gets it back.
        close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program_wsol.to_account_info(),
            CloseAccount {
                account: ctx.accounts.curve_wsol.to_account_info(),
                destination: ctx.accounts.amm.payer.to_account_info(),
                authority: curve_ai.clone(),
            },
            signer,
        ))?;

        let pool_key = ctx.accounts.amm.pool.key();
        {
            let amm = &mut ctx.accounts.amm;
            let (vault_a, vault_b, lp_mint) = (amm.vault_a.key(), amm.vault_b.key(), amm.lp_mint.key());
            let (dec_a, dec_b) = (amm.mint_a.decimals, amm.mint_b.decimals);
            let pool = &mut amm.pool;
            pool.mint_a = a;
            pool.mint_b = b;
            pool.vault_a = vault_a;
            pool.vault_b = vault_b;
            pool.lp_mint = lp_mint;
            pool.decimals_a = dec_a;
            pool.decimals_b = dec_b;
            pool.reserve_a = amount_a;
            pool.reserve_b = amount_b;
            pool.lp_supply = lp;
            pool.creator = curve_creator;
            pool.creator_fee_bps = fee_bps;
            pool.creator_fees_a = 0;
            pool.creator_fees_b = 0;
            pool.bump = ctx.bumps.amm.pool;
        }
        {
            let curve = &mut ctx.accounts.bonding_curve;
            curve.real_token_reserves = 0;
            curve.real_sol_reserves = 0;
        }

        let amm = &mut ctx.accounts.amm;
        amm.vault_a.reload()?;
        amm.vault_b.reload()?;
        require_vaults_cover(&amm.pool, amm.vault_a.amount, amm.vault_b.amount)?;

        emit!(PoolOpened { mint: coin, pool: pool_key, creator: curve_creator });
        emit!(Migrated { mint: coin, pool: pool_key, token_amount, sol_amount });
        Ok(())
    }

    /// Open a pool for any pair of plain mints and make its first deposit in the
    /// same instruction, as PumpSwap does. No pool is ever empty, so nobody can
    /// slip in first and set its price. The creator signs: they are the first
    /// depositor and the one who sets the fee.
    pub fn create_pool(
        ctx: Context<NewPool>, creator_fee_bps: u16, amount_a: u64, amount_b: u64, min_lp: u64,
    ) -> Result<()> {
        require!(creator_fee_bps <= MAX_CREATOR_FEE_BPS, LaunchpadError::CreatorFeeTooHigh);
        let (a, b) = (ctx.accounts.amm.mint_a.key(), ctx.accounts.amm.mint_b.key());
        require!(a != b, LaunchpadError::IdenticalMints);
        require!(a.to_bytes() < b.to_bytes(), LaunchpadError::MintsNotSorted);
        // A launch coin's pool is opened by graduation and nothing else. Without
        // this, anyone could open coin/wSOL first, name themselves creator at 5%,
        // and graduation would have nowhere to go.
        require!(
            ctx.accounts.amm.curve_a.data_is_empty() && ctx.accounts.amm.curve_b.data_is_empty(),
            LaunchpadError::LaunchCoinPool
        );
        require_keys_eq!(ctx.accounts.amm.creator.key(), ctx.accounts.user.key(), LaunchpadError::CreatorMustSign);
        require_plain_mint(&ctx.accounts.amm.mint_a.to_account_info())?;
        require_plain_mint(&ctx.accounts.amm.mint_b.to_account_info())?;
        require_keys_eq!(ctx.accounts.user_a.mint, a, LaunchpadError::WrongPair);
        require_keys_eq!(ctx.accounts.user_b.mint, b, LaunchpadError::WrongPair);

        let (amount_a, amount_b, lp) = quote_deposit(0, 0, 0, amount_a, amount_b, min_lp)?;

        let user_ai = ctx.accounts.user.to_account_info();
        take_in(
            &ctx.accounts.amm.token_program_a.to_account_info(),
            &ctx.accounts.amm.mint_a.to_account_info(),
            &ctx.accounts.user_a.to_account_info(),
            &ctx.accounts.amm.vault_a.to_account_info(),
            &user_ai, amount_a, ctx.accounts.amm.mint_a.decimals, &[],
        )?;
        take_in(
            &ctx.accounts.amm.token_program_b.to_account_info(),
            &ctx.accounts.amm.mint_b.to_account_info(),
            &ctx.accounts.user_b.to_account_info(),
            &ctx.accounts.amm.vault_b.to_account_info(),
            &user_ai, amount_b, ctx.accounts.amm.mint_b.decimals, &[],
        )?;

        // The first deposit's MIN_LIQUIDITY is counted in lp_supply but never
        // minted, so it is locked by construction.
        let bump = ctx.bumps.amm.pool;
        let seeds: &[&[u8]] = &[POOL_SEED, a.as_ref(), b.as_ref(), &[bump]];
        mint_lp(
            &ctx.accounts.amm.lp_token_program.to_account_info(),
            &ctx.accounts.amm.lp_mint.to_account_info(),
            &ctx.accounts.user_lp.to_account_info(),
            &ctx.accounts.amm.pool.to_account_info(),
            seeds, sub(lp, MIN_LIQUIDITY)?,
        )?;

        let pool_key = ctx.accounts.amm.pool.key();
        let creator = ctx.accounts.user.key();
        {
            let amm = &mut ctx.accounts.amm;
            let (vault_a, vault_b, lp_mint) = (amm.vault_a.key(), amm.vault_b.key(), amm.lp_mint.key());
            let (dec_a, dec_b) = (amm.mint_a.decimals, amm.mint_b.decimals);
            let pool = &mut amm.pool;
            pool.mint_a = a;
            pool.mint_b = b;
            pool.vault_a = vault_a;
            pool.vault_b = vault_b;
            pool.lp_mint = lp_mint;
            pool.decimals_a = dec_a;
            pool.decimals_b = dec_b;
            pool.reserve_a = amount_a;
            pool.reserve_b = amount_b;
            pool.lp_supply = lp;
            pool.creator = creator;
            pool.creator_fee_bps = creator_fee_bps;
            pool.creator_fees_a = 0;
            pool.creator_fees_b = 0;
            pool.bump = bump;
        }

        let amm = &mut ctx.accounts.amm;
        amm.vault_a.reload()?;
        amm.vault_b.reload()?;
        require_vaults_cover(&amm.pool, amm.vault_a.amount, amm.vault_b.amount)?;

        emit!(PoolCreated { pool: pool_key, mint_a: a, mint_b: b, creator, creator_fee_bps });
        emit!(LiquidityChanged {
            pool: pool_key, user: creator, is_deposit: true,
            amount_a, amount_b, lp_amount: lp,
            reserve_a: amount_a, reserve_b: amount_b,
        });
        Ok(())
    }

    pub fn add_liquidity(ctx: Context<Liquidity>, max_a: u64, max_b: u64, min_lp: u64) -> Result<()> {
        require!(max_a > 0 && max_b > 0, LaunchpadError::ZeroAmount);
        let (reserve_a, reserve_b, lp_supply) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.lp_supply)
        };
        // Every pool is born seeded (create_pool and graduation both deposit in the
        // same instruction), so an empty pool here is never legitimate. Refusing it
        // closes the "seed it with dust first" attack for good.
        require!(lp_supply > 0, LaunchpadError::EmptyPool);

        let (amount_a, amount_b, lp) = quote_deposit(reserve_a, reserve_b, lp_supply, max_a, max_b, min_lp)?;

        let user_ai = ctx.accounts.user.to_account_info();
        take_in(
            &ctx.accounts.token_program_a.to_account_info(),
            &ctx.accounts.mint_a.to_account_info(),
            &ctx.accounts.user_a.to_account_info(),
            &ctx.accounts.vault_a.to_account_info(),
            &user_ai, amount_a, ctx.accounts.pool.decimals_a, &[],
        )?;
        take_in(
            &ctx.accounts.token_program_b.to_account_info(),
            &ctx.accounts.mint_b.to_account_info(),
            &ctx.accounts.user_b.to_account_info(),
            &ctx.accounts.vault_b.to_account_info(),
            &user_ai, amount_b, ctx.accounts.pool.decimals_b, &[],
        )?;

        let to_user = lp;
        let pool_key = ctx.accounts.pool.key();
        let bump = ctx.accounts.pool.bump;
        let mint_a_key = ctx.accounts.pool.mint_a;
        let mint_b_key = ctx.accounts.pool.mint_b;
        let seeds: &[&[u8]] = &[POOL_SEED, mint_a_key.as_ref(), mint_b_key.as_ref(), &[bump]];

        mint_lp(
            &ctx.accounts.lp_token_program.to_account_info(),
            &ctx.accounts.lp_mint.to_account_info(),
            &ctx.accounts.user_lp.to_account_info(),
            &ctx.accounts.pool.to_account_info(),
            seeds, to_user,
        )?;

        let pool = &mut ctx.accounts.pool;
        pool.reserve_a = add(pool.reserve_a, amount_a)?;
        pool.reserve_b = add(pool.reserve_b, amount_b)?;
        pool.lp_supply = add(pool.lp_supply, lp)?;

        let a = &mut *ctx.accounts;
        a.vault_a.reload()?;
        a.vault_b.reload()?;
        require_vaults_cover(&a.pool, a.vault_a.amount, a.vault_b.amount)?;
        let pool = &a.pool;

        emit!(LiquidityChanged {
            pool: pool_key, user: a.user.key(), is_deposit: true,
            amount_a, amount_b, lp_amount: lp,
            reserve_a: pool.reserve_a, reserve_b: pool.reserve_b,
        });
        Ok(())
    }

    pub fn remove_liquidity(ctx: Context<Liquidity>, lp_amount: u64, min_a: u64, min_b: u64) -> Result<()> {
        require!(lp_amount > 0, LaunchpadError::ZeroAmount);
        let (reserve_a, reserve_b, lp_supply, bump, mint_a_key, mint_b_key) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.lp_supply, p.bump, p.mint_a, p.mint_b)
        };
        require!(lp_supply > 0, LaunchpadError::EmptyPool);
        // Every minted LP token is counted in lp_supply (plus the locked, never-
        // minted share), so the mint can never show more than the pool books.
        require!(lp_supply >= ctx.accounts.lp_mint.supply, LaunchpadError::LpSupplyMismatch);
        require!(lp_amount <= lp_supply - MIN_LIQUIDITY, LaunchpadError::InsufficientLiquidity);

        let amount_a = math::mul_div_floor(lp_amount, reserve_a, lp_supply).ok_or(LaunchpadError::MathOverflow)?;
        let amount_b = math::mul_div_floor(lp_amount, reserve_b, lp_supply).ok_or(LaunchpadError::MathOverflow)?;
        require!(amount_a > 0 && amount_b > 0, LaunchpadError::ZeroAmount);
        require!(amount_a >= min_a && amount_b >= min_b, LaunchpadError::SlippageExceeded);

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

        let a = &mut *ctx.accounts;
        a.vault_a.reload()?;
        a.vault_b.reload()?;
        require_vaults_cover(&a.pool, a.vault_a.amount, a.vault_b.amount)?;
        let pool = &a.pool;

        emit!(LiquidityChanged {
            pool: pool_key, user: a.user.key(), is_deposit: false,
            amount_a, amount_b, lp_amount,
            reserve_a: pool.reserve_a, reserve_b: pool.reserve_b,
        });
        Ok(())
    }

    pub fn swap(ctx: Context<Swap>, amount_in: u64, min_amount_out: u64, a_to_b: bool) -> Result<()> {
        require!(amount_in > 0, LaunchpadError::ZeroAmount);
        let (reserve_a, reserve_b, fee_bps, bump, mint_a_key, mint_b_key, dec_a, dec_b) = {
            let p = &ctx.accounts.pool;
            (p.reserve_a, p.reserve_b, p.creator_fee_bps, p.bump, p.mint_a, p.mint_b, p.decimals_a, p.decimals_b)
        };
        let (reserve_in, reserve_out) = if a_to_b { (reserve_a, reserve_b) } else { (reserve_b, reserve_a) };
        require!(reserve_in > 0 && reserve_out > 0, LaunchpadError::EmptyPool);

        let (amount_out, fee, lp_fee) = math::quote(amount_in, reserve_in, reserve_out, fee_bps)
            .ok_or(LaunchpadError::MathOverflow)?;
        // Everything but the creator's cut stays in the vault. The LP fee is
        // inside this and is NOT priced against, so k grows and each LP token
        // is worth more afterwards. That is the whole payment mechanism.
        let net_in = sub(amount_in, fee)?;
        require!(net_in > 0, LaunchpadError::ZeroAmount);
        require!(amount_out > 0, LaunchpadError::InsufficientLiquidity);
        require!(amount_out < reserve_out, LaunchpadError::InsufficientLiquidity);
        require!(amount_out >= min_amount_out, LaunchpadError::SlippageExceeded);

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
            &ctx.accounts.user.to_account_info(), amount_in, src.decimals, &[],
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

        let a = &mut *ctx.accounts;
        a.vault_a.reload()?;
        a.vault_b.reload()?;
        require_vaults_cover(&a.pool, a.vault_a.amount, a.vault_b.amount)?;
        let pool = &a.pool;

        emit!(Swapped {
            pool: pool_key, user: a.user.key(), a_to_b,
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
        require!(fees_a > 0 || fees_b > 0, LaunchpadError::NoFeesToClaim);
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
        let a = &mut *ctx.accounts;
        a.pool.creator_fees_a = 0;
        a.pool.creator_fees_b = 0;
        a.vault_a.reload()?;
        a.vault_b.reload()?;
        require_vaults_cover(&a.pool, a.vault_a.amount, a.vault_b.amount)?;
        let pool = &a.pool;
        emit!(FeesClaimed { pool: pool_key, creator: pool.creator, amount_a: fees_a, amount_b: fees_b });
        Ok(())
    }

}

pub const GLOBAL_SEED: &[u8] = b"global";
pub const BONDING_CURVE_SEED: &[u8] = b"bonding_curve";


pub mod curve {
    const BPS: u128 = 10_000;

    /// ceil(amount * bps / 10_000). Never exceeds `amount` while bps <= 10_000.
    pub fn fee_ceil(amount: u64, bps: u16) -> Option<u64> {
        if bps == 0 { return Some(0); }
        let f = (amount as u128).checked_mul(bps as u128)?.checked_add(BPS - 1)?.checked_div(BPS)?;
        u64::try_from(f).ok()
    }

    /// pump's buy split. Of `sol_in`, the curve gets floor(sol_in * 10_000 /
    /// (10_000 + bps)) and the fee is bps of THAT, rounded up, so the fee is the
    /// same rate on buys as on sells. If rounding makes the two overshoot
    /// sol_in, the curve amount gives way. Returns (curve_in, fee), summing to
    /// at most sol_in.
    pub fn split_buy(sol_in: u64, bps: u16) -> Option<(u64, u64)> {
        let mut curve_in = u64::try_from(
            (sol_in as u128).checked_mul(BPS)?.checked_div(BPS.checked_add(bps as u128)?)?,
        ).ok()?;
        let fee = fee_ceil(curve_in, bps)?;
        let total = curve_in.checked_add(fee)?;
        if total > sol_in {
            curve_in = curve_in.checked_sub(total - sol_in)?;
        }
        Some((curve_in, fee))
    }

    pub fn tokens_out_for_sol_in(sol_in: u64, virtual_sol: u64, virtual_token: u64, real_token: u64) -> Option<u64> {
        if sol_in == 0 { return Some(0); }
        let k = (virtual_sol as u128).checked_mul(virtual_token as u128)?;
        let new_virtual_sol = (virtual_sol as u128).checked_add(sol_in as u128)?;
        // Round the remaining token reserve UP so the tokens handed out round DOWN:
        // a sub-unit of rounding error stays with the curve, never the buyer.
        let new_virtual_token = k.checked_add(new_virtual_sol - 1)?.checked_div(new_virtual_sol)?;
        let mut tokens_out = (virtual_token as u128).checked_sub(new_virtual_token)?;
        let real_token = real_token as u128;
        if tokens_out > real_token { tokens_out = real_token; }
        u64::try_from(tokens_out).ok()
    }

    /// Lamports needed to drain `real_token` from the curve: the point at
    /// which the curve has sold its whole allocation. Inverting
    /// tokens_out = vTok - k/(vSol + x) gives x = k/(vTok - real_token) - vSol.
    /// Floors — undershoots by at most dust, which is what keeps the graduation
    /// threshold reachable at the top of the accepted band.
    pub fn sol_to_sell_out(virtual_sol: u64, virtual_token: u64, real_token: u64) -> Option<u64> {
        let k = (virtual_sol as u128).checked_mul(virtual_token as u128)?;
        let left = (virtual_token as u128).checked_sub(real_token as u128)?;
        if left == 0 { return None; }
        u64::try_from(k.checked_div(left)?.checked_sub(virtual_sol as u128)?).ok()
    }

    /// The same inversion as `sol_to_sell_out`, but CEILED: the smallest number of
    /// lamports whose `tokens_out` reaches the entire `real_token` reserve. The
    /// buy handler charges this when an order would overfill the curve, so the last
    /// tokens sell out exactly (reserve -> 0) and the curve is never left short.
    pub fn sol_to_buy_all(virtual_sol: u64, virtual_token: u64, real_token: u64) -> Option<u64> {
        let k = (virtual_sol as u128).checked_mul(virtual_token as u128)?;
        let left = (virtual_token as u128).checked_sub(real_token as u128)?;
        if left == 0 { return None; }
        let ceil = k.checked_add(left - 1)?.checked_div(left)?;
        u64::try_from(ceil.checked_sub(virtual_sol as u128)?).ok()
    }

    pub fn sol_out_for_tokens_in(token_in: u64, virtual_sol: u64, virtual_token: u64, real_sol: u64) -> Option<u64> {
        if token_in == 0 { return Some(0); }
        let k = (virtual_sol as u128).checked_mul(virtual_token as u128)?;
        let new_virtual_token = (virtual_token as u128).checked_add(token_in as u128)?;
        // Round the remaining SOL reserve UP so the SOL paid out rounds DOWN: the
        // curve keeps any sub-lamport of rounding error rather than the seller.
        let new_virtual_sol = k.checked_add(new_virtual_token - 1)?.checked_div(new_virtual_token)?;
        let sol_out = (virtual_sol as u128).checked_sub(new_virtual_sol)?;
        // A sale the curve cannot cover reverts rather than paying out less.
        if sol_out > real_sol as u128 { return None; }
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
        fn sellout_point_is_the_production_threshold() {
            // 793.1M is not a chosen number: it is where this curve sells out,
            // and 85 SOL is what that costs. Being 99.99% of the real figure is
            // the whole reason 85 is the threshold.
            let sellout = sol_to_sell_out(V_SOL, V_TOK, R_TOK).unwrap();
            assert!(sellout > 85_000_000_000, "sellout {sellout} should be just over 85 SOL");
            assert!(sellout < 85_010_000_000, "sellout {sellout} should be just over 85 SOL");

            // sol_to_sell_out floors, so spending exactly that much lands a
            // hair short -- dust, under 0.01 of a token out of 793.1M. It
            // undershoots rather than overshoots, which is what keeps the
            // threshold reachable at the top of the accepted band.
            let got = tokens_out_for_sol_in(sellout, V_SOL, V_TOK, R_TOK).unwrap();
            assert!(R_TOK - got < 10_000, "left {} base units unsold", R_TOK - got);
            // A rounding error's worth more empties it exactly.
            assert_eq!(tokens_out_for_sol_in(sellout + 10, V_SOL, V_TOK, R_TOK).unwrap(), R_TOK);
        }

        #[test]
        fn round_trip_cannot_mint_sol() {
            let sol_in = 5_000_000_000u64;
            let tok = tokens_out_for_sol_in(sol_in, V_SOL, V_TOK, R_TOK).unwrap();
            let back = sol_out_for_tokens_in(tok, V_SOL + sol_in, V_TOK - tok, sol_in).unwrap();
            assert!(back <= sol_in);
        }

        #[test]
        fn quotes_round_against_the_trader() {
            // The curve must never pay out more than the exact-math amount: buying
            // yields no more tokens, selling no more SOL, than infinite precision.
            let sol_in = 1_234_567u64;
            let tok = tokens_out_for_sol_in(sol_in, V_SOL, V_TOK, R_TOK).unwrap();
            let k = V_SOL as u128 * V_TOK as u128;
            let exact_tok = V_TOK as u128 - k / (V_SOL as u128 + sol_in as u128);
            assert!(tok as u128 <= exact_tok, "buy handed out a rounding unit to the trader");

            let token_in = 9_876_543u64;
            let sol = sol_out_for_tokens_in(token_in, V_SOL, V_TOK, R_TOK).unwrap();
            let exact_sol = V_SOL as u128 - k / (V_TOK as u128 + token_in as u128);
            assert!(sol as u128 <= exact_sol, "sell paid a rounding unit to the trader");
        }

        #[test]
        fn buy_fee_is_on_top_of_the_curve_amount() {
            // 5% creator fee: on 1.05 SOL the curve gets 1 SOL and the fee is
            // 0.05 SOL, i.e. exactly 5% of the trade, the same rate a sell pays.
            let (c, f) = split_buy(1_050_000_000, 500).unwrap();
            assert_eq!(c, 1_000_000_000);
            assert_eq!(f, 50_000_000);
            // Never spends more than was sent, whatever the rounding.
            for sol_in in [1u64, 2, 3, 99, 1_000, 123_457, 1_000_000_007, u64::MAX / 20_000] {
                for bps in [0u16, 1, 50, 300, 500] {
                    let (c, f) = split_buy(sol_in, bps).unwrap();
                    assert!(c + f <= sol_in, "{c}+{f} > {sol_in} at {bps}");
                    assert_eq!(f, fee_ceil(c, bps).unwrap().max(f));
                }
            }
            // No fee: the curve gets every lamport.
            assert_eq!(split_buy(777, 0).unwrap(), (777, 0));
        }

        #[test]
        fn a_sale_the_curve_cannot_cover_reverts() {
            // Paying out less than the math says would short the seller; pump
            // reverts instead. With almost no real SOL booked, a big sale fails.
            let big = 100_000_000_000_000u64;
            assert!(sol_out_for_tokens_in(big, V_SOL, V_TOK, 1_000).is_none());
            // Within the booked SOL it quotes normally.
            assert!(sol_out_for_tokens_in(1_000_000, V_SOL, V_TOK, 85_000_000_000).unwrap() > 0);
        }

        #[test]
        fn overfilling_the_curve_costs_only_what_is_left() {
            // The fix for the last-buyer overcharge: no matter how much SOL is thrown
            // at a nearly-exhausted curve, the lamports that buy the whole remaining
            // reserve are sol_to_buy_all(..) — the `buy` handler charges that, not the
            // full send, so the surplus is never pocketed.
            let needed = sol_to_buy_all(V_SOL, V_TOK, R_TOK).unwrap();
            // Spending far more than `needed` still can't pull out more than R_TOK.
            let got = tokens_out_for_sol_in(needed.saturating_mul(1000), V_SOL, V_TOK, R_TOK).unwrap();
            assert_eq!(got, R_TOK, "an overspend must fill exactly the reserve");
            // `needed` lamports fill the reserve EXACTLY — no dust left unsold, so the
            // curve reaches zero and graduates, while the buyer pays no overspend.
            let at_needed = tokens_out_for_sol_in(needed, V_SOL, V_TOK, R_TOK).unwrap();
            assert_eq!(at_needed, R_TOK, "needed must sell the reserve out to zero");
            // One lamport less must NOT reach the full reserve (needed is minimal).
            let under = tokens_out_for_sol_in(needed - 1, V_SOL, V_TOK, R_TOK).unwrap();
            assert!(under < R_TOK, "needed should be the smallest amount that fills it");
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitializeParams {
    pub mint_decimals: u8,
    pub token_total_supply: u64,
    pub initial_virtual_token_reserves: u64,
    pub initial_virtual_sol_reserves: u64,
    pub initial_real_token_reserves: u64,
    pub graduation_sol_lamports: u64,
}

/// Minimum fraction of the sellout point a threshold may sit at, in percent.
const MIN_GRADUATION_PCT_OF_SELLOUT: u128 = 98;

impl InitializeParams {
    /// A threshold is only legitimate next to the curve it graduates. Below the
    /// sellout point the curve still holds unsold tokens, and migration hands
    /// those to the pool on top of the reserved allocation -- so the pool opens
    /// priced below the curve's exit and everyone who bought on the curve is
    /// instantly underwater. At 2% of sellout the gap is ~57x. Above the
    /// sellout point the threshold is simply unreachable, because `buy` clamps
    /// its output to the remaining reserve.
    ///
    /// So the only safe band is just under sellout, and that is enforced here
    /// rather than left to whoever calls `initialize` once and forever.
    pub fn validate(&self) -> Result<()> {
        require!(self.mint_decimals == DECIMALS, LaunchpadError::BadParams);
        require!(
            self.initial_real_token_reserves > 0
                && self.initial_real_token_reserves <= self.token_total_supply,
            LaunchpadError::BadParams
        );
        require!(
            self.initial_virtual_token_reserves > self.initial_real_token_reserves,
            LaunchpadError::BadParams
        );
        require!(self.initial_virtual_sol_reserves > 0, LaunchpadError::BadParams);

        let sellout = curve::sol_to_sell_out(
            self.initial_virtual_sol_reserves,
            self.initial_virtual_token_reserves,
            self.initial_real_token_reserves,
        )
        .ok_or(LaunchpadError::MathOverflow)?;
        let floor = u64::try_from(
            (sellout as u128)
                .checked_mul(MIN_GRADUATION_PCT_OF_SELLOUT)
                .and_then(|v| v.checked_div(100))
                .ok_or(LaunchpadError::MathOverflow)?,
        )
        .map_err(|_| LaunchpadError::MathOverflow)?;

        require!(
            self.graduation_sol_lamports >= floor
                && self.graduation_sol_lamports <= sellout,
            LaunchpadError::GraduationOffCurve
        );
        Ok(())
    }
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
pub struct SetLaunchParams<'info> {
    #[account(mut, seeds = [GLOBAL_SEED], bump = global.bump, has_one = authority)]
    pub global: Account<'info, Global>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct Create<'info> {
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    /// A fresh keypair. The handler creates it as a Token-2022 mint with
    /// metadata; it signs so nobody else can create an account at its address.
    #[account(mut)]
    pub mint: Signer<'info>,
    #[account(
        init, payer = creator, space = BondingCurve::LEN,
        seeds = [BONDING_CURVE_SEED, mint.key().as_ref()], bump
    )]
    pub bonding_curve: Account<'info, BondingCurve>,
    /// CHECK: the curve's associated token account for `mint`. The address is
    /// pinned here; the handler creates it once the mint exists.
    #[account(
        mut,
        address = associated_token::get_associated_token_address_with_program_id(
            &bonding_curve.key(), &mint.key(), &token_program.key(),
        ),
    )]
    pub curve_vault: UncheckedAccount<'info>,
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
    /// The curve's creator, kept in the account list for a stable instruction
    /// layout. Fees are no longer paid here — they accrue on the curve and the
    /// creator withdraws them with `claim_curve_fees` — but the address is still
    /// pinned so a caller cannot substitute a different one.
    /// CHECK: address-constrained to bonding_curve.creator; not read or written.
    #[account(address = bonding_curve.creator)]
    pub creator: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

/// Creator withdraws the fees their curve has accrued. The creator signs, so the
/// payout always lands in a live, rent-exempt account.
#[derive(Accounts)]
pub struct ClaimCurveFees<'info> {
    #[account(
        mut, seeds = [BONDING_CURVE_SEED, bonding_curve.mint.as_ref()], bump = bonding_curve.bump,
        has_one = creator,
    )]
    pub bonding_curve: Account<'info, BondingCurve>,
    #[account(mut)]
    pub creator: Signer<'info>,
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
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = wsol_mint,
        associated_token::authority = bonding_curve,
        associated_token::token_program = token_program,
    )]
    pub curve_wsol: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Graduation: creates the coin/wSOL pool and seeds it with the curve's whole
/// balance in one instruction. Reuses CreatePool, so a graduated pool is created
/// under exactly the same constraints as any other pool. The curve's two token
/// accounts are pinned to its ATAs, so nobody can substitute a dust account.
#[derive(Accounts)]
pub struct OpenPool<'info> {
    #[account(mut, seeds = [BONDING_CURVE_SEED, bonding_curve.mint.as_ref()], bump = bonding_curve.bump)]
    pub bonding_curve: Box<Account<'info, BondingCurve>>,
    #[account(address = bonding_curve.mint)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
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
    /// Token program the coin's mint lives on (Token-2022 for our launches).
    pub token_program_coin: Program<'info, Token2022>,
    /// Token program wrapped SOL lives on (legacy SPL Token).
    pub token_program_wsol: Program<'info, Token>,
    /// The pool to open. `creator` is recorded from the curve, not signed for.
    pub amm: CreatePool<'info>,
}

/// Public pool creation with its first deposit. The creator signs and deposits.
#[derive(Accounts)]
pub struct NewPool<'info> {
    pub amm: CreatePool<'info>,
    #[account(mut, token::authority = user)]
    pub user_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::authority = user)]
    pub user_b: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Same LP mint the nested CreatePool just initialized (address-pinned).
    #[account(address = amm.lp_mint.key())]
    pub lp_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = amm.lp_token_program.key())]
    pub lp_token_program: Interface<'info, TokenInterface>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    #[account(
        init_if_needed, payer = user,
        associated_token::mint = lp_mint, associated_token::authority = user,
        associated_token::token_program = lp_token_program,
    )]
    pub user_lp: Box<InterfaceAccount<'info, TokenAccount>>,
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

    // init_if_needed, as PumpSwap: anyone can create a pool's ATAs ahead of
    // time, and a plain init would then fail forever.
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = mint_a, associated_token::authority = pool,
        associated_token::token_program = token_program_a,
    )]
    pub vault_a: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = payer,
        associated_token::mint = mint_b, associated_token::authority = pool,
        associated_token::token_program = token_program_b,
    )]
    pub vault_b: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Recorded as the pool's fee payee. Graduation takes it from the curve;
    /// public create_pool requires it to be the signing depositor.
    /// CHECK: stored only; never read from or written to.
    pub creator: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,

    pub token_program_a: Interface<'info, TokenInterface>,
    pub token_program_b: Interface<'info, TokenInterface>,
    pub lp_token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    /// CHECK: seeds-constrained; create_pool requires it to be empty.
    #[account(seeds = [BONDING_CURVE_SEED, mint_a.key().as_ref()], bump)]
    pub curve_a: UncheckedAccount<'info>,
    /// CHECK: seeds-constrained; create_pool requires it to be empty.
    #[account(seeds = [BONDING_CURVE_SEED, mint_b.key().as_ref()], bump)]
    pub curve_b: UncheckedAccount<'info>,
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
impl Global {
    pub const LEN: usize = 8 + 32 + 1 + 1 + 8 * 5 + 2 + 1;

    fn apply(&mut self, p: &InitializeParams) {
        self.mint_decimals = p.mint_decimals;
        self.token_total_supply = p.token_total_supply;
        self.initial_virtual_token_reserves = p.initial_virtual_token_reserves;
        self.initial_virtual_sol_reserves = p.initial_virtual_sol_reserves;
        self.initial_real_token_reserves = p.initial_real_token_reserves;
        self.graduation_sol_lamports = p.graduation_sol_lamports;
    }
}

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
    pub creator_fee_bps: u16,
    pub migration_prepared: bool,
    pub bump: u8,
    /// Snapshotted from the global config at `create`. Appended last so the
    /// offsets of every field before it stay put for off-chain decoders.
    pub graduation_sol_lamports: u64,
    /// Creator fees earned on the curve, parked in this account's lamports until
    /// the creator calls `claim_curve_fees`. Appended last so earlier offsets
    /// stay put. Trading never pays the creator's wallet directly, so a drained
    /// creator wallet can no longer freeze buys and sells on their coin.
    pub creator_fee_accrued: u64,
}
impl BondingCurve {
    pub const LEN: usize = 8 + 32 + 32 + 8 * 5 + 1 + 2 + 1 + 1 + 8 + 8;

    fn require_prepared(&self) -> Result<()> {
        require!(self.complete, LaunchpadError::NotGraduated);
        require!(self.migration_prepared, LaunchpadError::NotPrepared);
        Ok(())
    }
}

/// Create `account` owned by `owner` with `space` bytes and `lamports`,
/// paid by `payer`. If someone already sent lamports to the address (which
/// would make a plain create_account fail), top it up, allocate and assign
/// instead, as Anchor's `init` does.
fn create_owned_account<'info>(
    payer: &AccountInfo<'info>,
    account: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    lamports: u64,
    space: usize,
    owner: &Pubkey,
) -> Result<()> {
    let current = account.lamports();
    if current == 0 {
        return system_program::create_account(
            CpiContext::new(
                system.clone(),
                system_program::CreateAccount { from: payer.clone(), to: account.clone() },
            ),
            lamports,
            space as u64,
            owner,
        );
    }
    if lamports > current {
        system_program::transfer(
            CpiContext::new(system.clone(), system_program::Transfer { from: payer.clone(), to: account.clone() }),
            lamports - current,
        )?;
    }
    system_program::allocate(
        CpiContext::new(system.clone(), system_program::Allocate { account_to_allocate: account.clone() }),
        space as u64,
    )?;
    system_program::assign(
        CpiContext::new(system.clone(), system_program::Assign { account_to_assign: account.clone() }),
        owner,
    )
}

// Events carry pump's fields. The original fields come first, in their old
// order, so a decoder written for the old layout still reads its prefix.
#[event]
pub struct TokenCreated {
    pub mint: Pubkey, pub creator: Pubkey, pub creator_fee_bps: u16,
    pub name: String, pub symbol: String, pub uri: String,
    pub bonding_curve: Pubkey,
    pub timestamp: i64,
    pub virtual_token_reserves: u64, pub virtual_sol_reserves: u64,
    pub real_token_reserves: u64, pub token_total_supply: u64,
    pub token_program: Pubkey,
}

/// `sol_amount` is the curve-side amount on both buy and sell (fee excluded),
/// as pump reports it; `creator_fee` is the fee on top.
#[event]
pub struct Traded {
    pub mint: Pubkey, pub user: Pubkey, pub is_buy: bool,
    pub sol_amount: u64, pub token_amount: u64,
    pub creator_fee: u64,
    pub virtual_sol_reserves: u64, pub virtual_token_reserves: u64,
    pub real_sol_reserves: u64, pub real_token_reserves: u64,
    pub creator: Pubkey, pub creator_fee_bps: u16, pub creator_fee_accrued: u64,
    pub timestamp: i64,
}

#[event]
pub struct Graduated {
    pub mint: Pubkey, pub real_sol_reserves: u64, pub real_token_reserves: u64,
    pub user: Pubkey, pub bonding_curve: Pubkey, pub timestamp: i64,
}

fn traded_event(
    curve: &BondingCurve, user: Pubkey, is_buy: bool, sol_amount: u64, token_amount: u64, creator_fee: u64,
) -> Result<Traded> {
    Ok(Traded {
        mint: curve.mint, user, is_buy, sol_amount, token_amount, creator_fee,
        virtual_sol_reserves: curve.virtual_sol_reserves,
        virtual_token_reserves: curve.virtual_token_reserves,
        real_sol_reserves: curve.real_sol_reserves,
        real_token_reserves: curve.real_token_reserves,
        creator: curve.creator,
        creator_fee_bps: curve.creator_fee_bps,
        creator_fee_accrued: curve.creator_fee_accrued,
        timestamp: Clock::get()?.unix_timestamp,
    })
}

#[event]
pub struct CurveFeesClaimed { pub mint: Pubkey, pub creator: Pubkey, pub amount: u64 }

#[event]
pub struct LaunchParamsChanged {
    pub graduation_sol_lamports: u64,
    pub initial_real_token_reserves: u64,
}

#[event]
pub struct MigrationPrepared { pub mint: Pubkey, pub sol_amount: u64 }

#[event]
pub struct PoolOpened { pub mint: Pubkey, pub pool: Pubkey, pub creator: Pubkey }

#[event]
pub struct Migrated {
    pub mint: Pubkey, pub pool: Pubkey,
    pub token_amount: u64, pub sol_amount: u64,
}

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
    #[msg("Curve parameters are inconsistent")]
    BadParams,
    #[msg("Graduation threshold must sit just under the curve's sellout point")]
    GraduationOffCurve,
    #[msg("Pool has no liquidity")]
    EmptyPool,
    #[msg("Not enough liquidity in the pool for this trade")]
    InsufficientLiquidity,
    #[msg("Deposit is too small to mint any LP")]
    InsufficientLiquidityMinted,
    #[msg("A pool needs two different mints")]
    IdenticalMints,
    #[msg("mint_a must sort before mint_b; pass the pair in canonical order")]
    MintsNotSorted,
    #[msg("No creator fees have accrued")]
    NoFeesToClaim,
    #[msg("This pool already holds liquidity")]
    AlreadySeeded,
    #[msg("A Polyx launch coin's pool can only be opened by graduation")]
    LaunchCoinPool,
    #[msg("Not enough tokens to sell")]
    NotEnoughTokens,
    #[msg("This mint has a Token-2022 extension pools do not accept")]
    MintExtensionNotAllowed,
    #[msg("A pool vault holds less than its reserves plus unclaimed fees")]
    VaultShort,
    #[msg("LP mint supply exceeds what the pool has booked")]
    LpSupplyMismatch,
    #[msg("The pool creator must sign and make the first deposit")]
    CreatorMustSign,
}

#[cfg(test)]
mod fee_tests {
    use super::*;

    const PROD: InitializeParams = InitializeParams {
        mint_decimals: 6,
        token_total_supply: 1_000_000_000_000_000,
        initial_virtual_token_reserves: 1_073_000_000_000_000,
        initial_virtual_sol_reserves: 30_000_000_000,
        initial_real_token_reserves: 793_100_000_000_000,
        graduation_sol_lamports: 85_000_000_000,
    };

    fn with_threshold(lamports: u64) -> InitializeParams {
        InitializeParams { graduation_sol_lamports: lamports, ..PROD.clone() }
    }

    #[test]
    fn production_params_are_accepted() {
        assert!(PROD.validate().is_ok());
    }

    #[test]
    fn rejects_the_devnet_test_threshold() {
        // 0.5 SOL graduates after 2.2% of the sellable supply and opens the
        // pool ~57x below the curve's exit price. It must be impossible to
        // configure, not merely discouraged.
        assert!(with_threshold(500_000_000).validate().is_err());
        assert!(with_threshold(5_000_000_000).validate().is_err());
        assert!(with_threshold(60_000_000_000).validate().is_err());
    }

    #[test]
    fn rejects_an_unreachable_threshold() {
        // Above the sellout point buy clamps its output, so the curve can never
        // reach it and the coin would trade forever without graduating.
        assert!(with_threshold(86_000_000_000).validate().is_err());
        assert!(with_threshold(u64::MAX).validate().is_err());
    }

    #[test]
    fn accepts_only_the_band_just_under_sellout() {
        let sellout = curve::sol_to_sell_out(
            PROD.initial_virtual_sol_reserves,
            PROD.initial_virtual_token_reserves,
            PROD.initial_real_token_reserves,
        )
        .unwrap();
        assert!(with_threshold(sellout).validate().is_ok());
        assert!(with_threshold(sellout * 98 / 100).validate().is_ok());
        assert!(with_threshold(sellout * 97 / 100).validate().is_err());
    }

    #[test]
    fn rejects_inconsistent_curves() {
        let mut p = PROD.clone();
        p.initial_real_token_reserves = p.token_total_supply + 1;
        assert!(p.validate().is_err());

        let mut p = PROD.clone();
        p.initial_virtual_token_reserves = p.initial_real_token_reserves;
        assert!(p.validate().is_err());

        let mut p = PROD.clone();
        p.mint_decimals = 9;
        assert!(p.validate().is_err());
    }

    #[test]
    fn zero_bps_is_free() {
        assert_eq!(fee_of(1_000_000_000, 0).unwrap(), 0);
        assert_eq!(fee_of(u64::MAX, 0).unwrap(), 0);
    }

    #[test]
    fn rounds_up_like_pump() {
        assert_eq!(fee_of(1, 300).unwrap(), 1, "no trade is too small to pay the fee");
        assert_eq!(fee_of(1_000_000_000, 300).unwrap(), 30_000_000);
        assert_eq!(fee_of(333, 300).unwrap(), 10);
        assert_eq!(fee_of(0, 300).unwrap(), 0);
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

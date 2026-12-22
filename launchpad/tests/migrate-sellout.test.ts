import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
} from "@solana/spl-token";
import { assert } from "chai";

const pgGlobal = (globalThis as any).pg;
const program: any = pgGlobal
  ? pgGlobal.program
  : (() => {
      anchor.setProvider(anchor.AnchorProvider.env());
      return (anchor.workspace as any).PolyxLaunchpad;
    })();
const swap: any = pgGlobal
  ? (globalThis as any).polyxSwap
  : (anchor.workspace as any).PolyxLaunchpad;
const connection = pgGlobal ? pgGlobal.connection : program.provider.connection;
const me: PublicKey = pgGlobal ? pgGlobal.wallet.publicKey : program.provider.wallet.publicKey;

const enc = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
const ata = (mint: PublicKey, owner: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
const bn = (n: number | string | bigint) => new anchor.BN(n.toString());
const big = (x: { toString(): string }) => BigInt(x.toString());

const TOTAL_SUPPLY = new anchor.BN("1000000000000000");
const V_TOKEN = new anchor.BN("1073000000000000");
const V_SOL = new anchor.BN("10000000");
const REAL_TOKEN = new anchor.BN("793100000000000");
const GRADUATION = new anchor.BN("28000000");
const SMALL_CURVE = {
  mintDecimals: 6,
  tokenTotalSupply: TOTAL_SUPPLY,
  initialVirtualTokenReserves: V_TOKEN,
  initialVirtualSolReserves: V_SOL,
  initialRealTokenReserves: REAL_TOKEN,
  graduationSolLamports: GRADUATION,
};

// A creator fee, so the overfill path also proves the fee is charged only on what
// the curve actually sold, and that graduation never sweeps parked fees.
const CREATOR_FEE_BPS = 100;
const DUST = 1_000;
const BPS = 10_000n;

// Mirrors of the program's curve math (lib.rs `fee_of`, `curve::*`, amm `initial_lp`).
const feeOf = (amount: bigint, bps: number) =>
  bps === 0 ? 0n : (amount * BigInt(bps) + BPS - 1n) / BPS;
function splitBuy(solIn: bigint, bps: number): [bigint, bigint] {
  let curveIn = (solIn * BPS) / (BPS + BigInt(bps));
  const fee = feeOf(curveIn, bps);
  if (curveIn + fee > solIn) curveIn -= curveIn + fee - solIn;
  return [curveIn, fee];
}
function tokensOut(solIn: bigint, vSol: bigint, vTok: bigint, rTok: bigint): bigint {
  const k = vSol * vTok;
  const nvs = vSol + solIn;
  const nvt = (k + nvs - 1n) / nvs;
  const out = vTok - nvt;
  return out > rTok ? rTok : out;
}
// curve::sol_to_buy_all — the smallest curve-side amount that empties the reserve.
function solToBuyAll(vSol: bigint, vTok: bigint, realTok: bigint): bigint {
  const k = vSol * vTok;
  const left = vTok - realTok;
  return (k + left - 1n) / left - vSol;
}
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

describe("migrate after a clean sellout", () => {
  const global = pda([enc("global")]);
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const curve = pda([enc("bonding_curve"), mint.toBuffer()]);
  const curveVault = ata(mint, curve);
  const myAta = ata(mint, me);
  const curveWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT, curve, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
  );
  const myWsol = getAssociatedTokenAddressSync(NATIVE_MINT, me, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

  const [mintA, mintB] = Buffer.compare(mint.toBuffer(), NATIVE_MINT.toBuffer()) < 0
    ? [mint, NATIVE_MINT]
    : [NATIVE_MINT, mint];
  const coinIsA = () => mintA.equals(mint);
  const programOf = (m: PublicKey) => (m.equals(NATIVE_MINT) ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID);
  const swapPda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, swap.programId)[0];
  const pool = swapPda([enc("pool"), mintA.toBuffer(), mintB.toBuffer()]);
  const lpMint = swapPda([enc("lp"), pool.toBuffer()]);
  const vaultA = getAssociatedTokenAddressSync(mintA, pool, true, programOf(mintA), ASSOCIATED_TOKEN_PROGRAM_ID);
  const vaultB = getAssociatedTokenAddressSync(mintB, pool, true, programOf(mintB), ASSOCIATED_TOKEN_PROGRAM_ID);
  const coinVault = coinIsA() ? vaultA : vaultB;
  const wsolVault = coinIsA() ? vaultB : vaultA;
  const lpAta = (owner: PublicKey) =>
    getAssociatedTokenAddressSync(lpMint, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

  // The nested `amm: CreatePool` block shared by open_pool and create_pool.
  const ammAccounts = () => ({
    pool, mintA, mintB, lpMint, vaultA, vaultB,
    creator: me,
    payer: me,
    tokenProgramA: programOf(mintA),
    tokenProgramB: programOf(mintB),
    lpTokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
    curveA: swapPda([enc("bonding_curve"), mintA.toBuffer()]),
    curveB: swapPda([enc("bonding_curve"), mintB.toBuffer()]),
  });

  // create/buy/sell are #[event_cpi]; `.accounts()` fills in eventAuthority + program.
  const tradeAccounts = () => ({
    global, bondingCurve: curve, mint, curveVault, userAta: myAta, user: me,
    creator: me,
    tokenProgram: TOKEN_2022_PROGRAM_ID, systemProgram: SystemProgram.programId,
  });

  const tokenBalance = async (account: PublicKey) => {
    if (!(await connection.getAccountInfo(account))) return 0n;
    return BigInt((await connection.getTokenAccountBalance(account)).value.amount);
  };

  let skip = false;
  let cfg: any;
  let restoreParams: any = null;

  const sellout = (g: any) =>
    solToBuyAll(
      big(g.initialVirtualSolReserves),
      big(g.initialVirtualTokenReserves),
      big(g.initialRealTokenReserves)
    );

  after(async () => {
    if (restoreParams) {
      await program.methods
        .setLaunchParams(restoreParams)
        .accounts({ global, authority: me })
        .rpc();
    }
  });

  it("ensures a curve small enough to buy out", async () => {
    const existing = await connection.getAccountInfo(global);
    if (!existing) {
      await program.methods
        .initialize(SMALL_CURVE)
        .accounts({ global, authority: me, systemProgram: SystemProgram.programId })
        .rpc();
    }
    cfg = await program.account.global.fetch(global);

    if (sellout(cfg) > BigInt(2 * LAMPORTS_PER_SOL)) {
      if (cfg.authority.equals(me)) {
        // Another suite set up the production (85 SOL) curve. `create` snapshots
        // the curve's terms, so switch the global to the small curve for this
        // launch and put it back afterwards.
        restoreParams = {
          mintDecimals: cfg.mintDecimals,
          tokenTotalSupply: cfg.tokenTotalSupply,
          initialVirtualTokenReserves: cfg.initialVirtualTokenReserves,
          initialVirtualSolReserves: cfg.initialVirtualSolReserves,
          initialRealTokenReserves: cfg.initialRealTokenReserves,
          graduationSolLamports: cfg.graduationSolLamports,
        };
        await program.methods
          .setLaunchParams(SMALL_CURVE)
          .accounts({ global, authority: me })
          .rpc();
        cfg = await program.account.global.fetch(global);
      } else {
        console.log(
          `skipping: this global is configured with a ${Number(sellout(cfg)) / LAMPORTS_PER_SOL} SOL curve ` +
            `and is not ours to re-point. Run against a fresh validator to exercise the sellout path.`
        );
        skip = true;
      }
    }
  });

  it("creates a token", async function () {
    if (skip) return this.skip();
    await program.methods
      .create("Sellout Test", "SELL", "", CREATOR_FEE_BPS)
      .accounts({
        global, mint, bondingCurve: curve, curveVault, creator: me,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: anchor.web3.SYSVAR_RENT_PUBKEY,
      })
      .signers([mintKp])
      .rpc();

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.realTokenReserves.toString(), cfg.initialRealTokenReserves.toString());
    assert.equal(c.creatorFeeBps, CREATOR_FEE_BPS);

    const vault = await connection.getTokenAccountBalance(curveVault);
    assert.equal(vault.value.amount, cfg.tokenTotalSupply.toString(),
      "create should mint the full supply into the curve vault");
  });

  it("does not graduate at the SOL threshold while tokens are left unsold", async function () {
    if (skip) return this.skip();
    const before = await program.account.bondingCurve.fetch(curve);
    const threshold = big(before.graduationSolLamports);
    const vSol = big(before.virtualSolReserves);
    const vTok = big(before.virtualTokenReserves);
    const rTok = big(before.realTokenReserves);

    // Enough that the curve books at least the threshold.
    const solIn = threshold + feeOf(threshold, CREATOR_FEE_BPS) + 1n;
    const [curveIn, fee] = splitBuy(solIn, CREATOR_FEE_BPS);
    assert.isTrue(curveIn >= threshold, "precondition: this buy books at least the threshold");
    if (curveIn >= solToBuyAll(vSol, vTok, rTok)) {
      console.log("skipping: this curve's threshold sits at its sellout point");
      return this.skip();
    }
    const expectedTokens = tokensOut(curveIn, vSol, vTok, rTok);

    await program.methods
      .buy(bn(solIn), bn(1))
      .accounts(tradeAccounts())
      .preInstructions([
        createAssociatedTokenAccountIdempotentInstruction(
          me, myAta, me, mint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
      ])
      .rpc();

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.realSolReserves.toString(), curveIn.toString());
    assert.isTrue(big(c.realSolReserves) >= threshold, "the curve now holds the threshold in SOL");
    assert.isTrue(c.realTokenReserves.gtn(0), "but it still has tokens to sell");
    assert.isFalse(c.complete, "so it must NOT graduate: completion is the last token sold");
    assert.equal(c.creatorFeeAccrued.toString(), fee.toString());
    assert.equal((await tokenBalance(myAta)).toString(), expectedTokens.toString());
  });

  it("buys the curve out, charging only for what was left plus the fee on that", async function () {
    if (skip) return this.skip();
    const before = await program.account.bondingCurve.fetch(curve);
    const rTok = big(before.realTokenReserves);
    const need = solToBuyAll(big(before.virtualSolReserves), big(before.virtualTokenReserves), rTok);
    const needFee = feeOf(need, CREATOR_FEE_BPS);
    // Send 2% more than the remainder costs.
    const solIn = need + needFee + (need + needFee) / 50n;
    const [curveIn0] = splitBuy(solIn, CREATOR_FEE_BPS);
    assert.isTrue(curveIn0 > need, "precondition: this order overfills the curve");

    const curveLamportsBefore = BigInt(await connection.getBalance(curve));
    const tokensBefore = await tokenBalance(myAta);

    await program.methods
      // The minimum is the whole remaining reserve: it must fill exactly.
      .buy(bn(solIn), bn(rTok))
      .accounts(tradeAccounts())
      .preInstructions([
        createAssociatedTokenAccountIdempotentInstruction(
          me, myAta, me, mint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
      ])
      .rpc();

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.realTokenReserves.toString(), "0", "curve should be sold out");
    assert.isTrue(c.complete, "curve should have graduated");
    assert.equal(
      (big(c.realSolReserves) - big(before.realSolReserves)).toString(), need.toString(),
      "the curve books only sol_to_buy_all, not the whole order"
    );
    assert.equal(
      (big(c.creatorFeeAccrued) - big(before.creatorFeeAccrued)).toString(), needFee.toString(),
      "the fee is charged on what the curve sold, not on the order"
    );
    const charged = BigInt(await connection.getBalance(curve)) - curveLamportsBefore;
    assert.equal(charged.toString(), (need + needFee).toString(), "the buyer pays the remainder plus its fee");
    assert.isTrue(charged < solIn, "and the surplus stays with the buyer");
    assert.equal(((await tokenBalance(myAta)) - tokensBefore).toString(), rTok.toString());
  });

  it("refuses any further buy once graduated", async function () {
    if (skip) return this.skip();
    try {
      await program.methods
        .buy(bn(LAMPORTS_PER_SOL / 100), bn(1))
        .accounts(tradeAccounts())
        .rpc();
      assert.fail("a graduated curve must not sell");
    } catch (e: any) {
      assert.match(String(e), /CurveComplete/);
    }
  });

  it("wraps the raised SOL (step 1 of graduation)", async function () {
    if (skip) return this.skip();
    const before = await program.account.bondingCurve.fetch(curve);
    const curveLamportsBefore = BigInt(await connection.getBalance(curve));

    await program.methods
      .prepareMigration()
      .accounts({
        bondingCurve: curve,
        wsolMint: NATIVE_MINT,
        curveWsol,
        payer: me,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    // The SOL arrives as lamports; open_pool syncs the token amount (step 2).
    const wsolRent = BigInt(await connection.getMinimumBalanceForRentExemption(165));
    assert.equal(
      (BigInt(await connection.getBalance(curveWsol)) - wsolRent).toString(),
      before.realSolReserves.toString(),
      "every raised lamport should be moved into the wSOL account, and nothing more"
    );
    const c = await program.account.bondingCurve.fetch(curve);
    assert.isTrue(c.migrationPrepared, "the curve should be marked prepared");
    assert.equal(
      (curveLamportsBefore - BigInt(await connection.getBalance(curve))).toString(),
      before.realSolReserves.toString(),
      "only the reserves leave the curve; the creator's parked fees stay behind"
    );
    assert.equal(c.creatorFeeAccrued.toString(), before.creatorFeeAccrued.toString());
  });

  it("refuses to wrap twice", async function () {
    if (skip) return this.skip();
    try {
      await program.methods
        .prepareMigration()
        .accounts({
          bondingCurve: curve, wsolMint: NATIVE_MINT, curveWsol, payer: me,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      assert.fail("a second prepare_migration should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /AlreadyPrepared|custom program error/i);
    }
  });

  it("refuses a public create_pool for a launch coin, so nobody can front-run graduation", async function () {
    if (skip) return this.skip();
    // Without the guard, an attacker opens coin/wSOL first with themselves as
    // creator at 5%, and graduation would have nowhere to go.
    try {
      await swap.methods
        .createPool(500, bn(1_000_000), bn(1_000_000), bn(0))
        .accounts({
          amm: ammAccounts(),
          userA: coinIsA() ? myAta : myWsol,
          userB: coinIsA() ? myWsol : myAta,
          lpMint,
          lpTokenProgram: TOKEN_PROGRAM_ID,
          user: me,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          userLp: lpAta(me),
        })
        .preInstructions([
          // so the account checks pass and the program itself has to refuse
          createAssociatedTokenAccountIdempotentInstruction(
            me, myWsol, me, NATIVE_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
          ),
          createAssociatedTokenAccountIdempotentInstruction(
            me, vaultA, pool, mintA, programOf(mintA), ASSOCIATED_TOKEN_PROGRAM_ID
          ),
          createAssociatedTokenAccountIdempotentInstruction(
            me, vaultB, pool, mintB, programOf(mintB), ASSOCIATED_TOKEN_PROGRAM_ID
          ),
        ])
        .rpc();
      assert.fail("a public create_pool for a launch coin must be refused");
    } catch (e) {
      assert.match(String(e), /LaunchCoinPool/);
    }
  });

  it("opens AND seeds the pool in one step, even with its vaults pre-created and dusted (step 2)", async function () {
    if (skip) return this.skip();
    // The pool PDA is a known address, so anyone can create its vault ATAs ahead
    // of graduation and drop dust in them. That must neither block open_pool nor
    // move the price it opens at.
    await program.provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(
          me, vaultA, pool, mintA, programOf(mintA), ASSOCIATED_TOKEN_PROGRAM_ID
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          me, vaultB, pool, mintB, programOf(mintB), ASSOCIATED_TOKEN_PROGRAM_ID
        ),
        SystemProgram.transfer({ fromPubkey: me, toPubkey: wsolVault, lamports: DUST }),
        createSyncNativeInstruction(wsolVault, TOKEN_PROGRAM_ID)
      )
    );
    assert.equal((await tokenBalance(wsolVault)).toString(), String(DUST), "the dust landed");

    const before = await program.account.bondingCurve.fetch(curve);
    const reserved = BigInt(cfg.tokenTotalSupply.toString()) - BigInt(cfg.initialRealTokenReserves.toString());
    // still lamports until open_pool syncs them
    const raised = BigInt(await connection.getBalance(curveWsol))
      - BigInt(await connection.getMinimumBalanceForRentExemption(165));
    assert.equal(raised.toString(), before.realSolReserves.toString());
    assert.equal((await tokenBalance(curveVault)).toString(), reserved.toString(),
      "only the reserved allocation is left in the curve vault");

    await program.methods
      .openPool()
      .accounts({
        bondingCurve: curve,
        mint,
        curveVault,
        wsolMint: NATIVE_MINT,
        curveWsol,
        tokenProgramCoin: TOKEN_2022_PROGRAM_ID,
        tokenProgramWsol: TOKEN_PROGRAM_ID,
        amm: ammAccounts(),
      })
      .rpc();

    const p = await swap.account.pool.fetch(pool);
    assert.equal(p.mintA.toBase58(), mintA.toBase58());
    assert.equal(p.mintB.toBase58(), mintB.toBase58());
    assert.equal(p.creator.toBase58(), me.toBase58(),
      "the pool's fee payee must be whoever launched the coin, not whoever cranked");
    assert.equal(p.creatorFeeBps, CREATOR_FEE_BPS, "the pool carries the launch's creator fee");

    const poolCoin = coinIsA() ? p.reserveA : p.reserveB;
    const poolSol = coinIsA() ? p.reserveB : p.reserveA;
    assert.equal(poolCoin.toString(), reserved.toString(),
      "pool should receive the reserved allocation, not the (empty) unsold reserve");
    assert.equal(poolSol.toString(), raised.toString(),
      "pool should receive every lamport the curve raised, and the dust must not count");
    assert.equal(p.lpSupply.toString(), isqrt(reserved * raised).toString(),
      "the graduation deposit is booked as sqrt(coin * sol) LP");
    assert.equal(p.creatorFeesA.toString(), "0");
    assert.equal(p.creatorFeesB.toString(), "0");

    assert.equal((await tokenBalance(coinVault)).toString(), reserved.toString());
    assert.equal((await tokenBalance(wsolVault)).toString(), (raised + BigInt(DUST)).toString(),
      "the dust is still in the vault, outside the reserves");

    const lpOnChain = await connection.getTokenSupply(lpMint);
    assert.equal(lpOnChain.value.amount, "0",
      "the migration LP is never minted, so no token exists that could redeem it");

    assert.equal((await tokenBalance(curveVault)).toString(), "0", "curve vault should be empty after migration");
    assert.isNull(await connection.getAccountInfo(curveWsol),
      "the curve's emptied wSOL account is closed, its rent back to the payer");

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.realSolReserves.toString(), "0");
    assert.equal(c.realTokenReserves.toString(), "0");
  });

  it("still lets the creator claim the curve's fees after graduation", async function () {
    if (skip) return this.skip();
    const before = await program.account.bondingCurve.fetch(curve);
    const accrued = big(before.creatorFeeAccrued);
    assert.isTrue(accrued > 0n, "the buys above should have parked fees");
    const curveLamportsBefore = BigInt(await connection.getBalance(curve));

    await program.methods
      .claimCurveFees()
      .accounts({ bondingCurve: curve, creator: me })
      .rpc();

    const curveLamportsAfter = BigInt(await connection.getBalance(curve));
    assert.equal((curveLamportsBefore - curveLamportsAfter).toString(), accrued.toString());
    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.creatorFeeAccrued.toString(), "0");

    const info = await connection.getAccountInfo(curve);
    const rent = BigInt(await connection.getMinimumBalanceForRentExemption(info!.data.length));
    assert.equal(curveLamportsAfter.toString(), rent.toString(),
      "after graduation and the claim, the curve holds its rent and nothing else");
  });

  it("prices the pool near the curve's exit price", async function () {
    if (skip) return this.skip();
    const p = await swap.account.pool.fetch(pool);
    const poolCoin = Number((coinIsA() ? p.reserveA : p.reserveB).toString());
    const poolSol = Number((coinIsA() ? p.reserveB : p.reserveA).toString());
    const poolPrice = poolSol / poolCoin;

    const vSol = BigInt(cfg.initialVirtualSolReserves.toString());
    const vTok = BigInt(cfg.initialVirtualTokenReserves.toString());
    const realTok = BigInt(cfg.initialRealTokenReserves.toString());
    const k = vSol * vTok;
    const endVTok = vTok - realTok;
    const endVSol = k / endVTok;
    const curveExit = Number(endVSol) / Number(endVTok);

    const ratio = poolPrice / curveExit;
    assert.isAbove(ratio, 0.1, `pool price ${poolPrice} far below curve exit ${curveExit}`);
    assert.isBelow(ratio, 10, `pool price ${poolPrice} far above curve exit ${curveExit}`);
  });

  it("lets anyone deepen the pool afterwards", async function () {
    if (skip) return this.skip();
    const before = await swap.account.pool.fetch(pool);
    const myCoin = await connection.getTokenAccountBalance(myAta);
    if (Number(myCoin.value.amount) === 0) return this.skip();

    const addSol = new anchor.BN(0.01 * LAMPORTS_PER_SOL);
    const addCoin = new anchor.BN(myCoin.value.amount).divn(2);

    await swap.methods
      .addLiquidity(
        coinIsA() ? addCoin : addSol,
        coinIsA() ? addSol : addCoin,
        new anchor.BN(0)
      )
      .accounts({
        pool, mintA, mintB, lpMint, vaultA, vaultB,
        userA: coinIsA() ? myAta : myWsol,
        userB: coinIsA() ? myWsol : myAta,
        userLp: lpAta(me),
        user: me,
        payer: me,
        tokenProgramA: programOf(mintA),
        tokenProgramB: programOf(mintB),
        lpTokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        createAssociatedTokenAccountIdempotentInstruction(
          me, myWsol, me, NATIVE_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
        SystemProgram.transfer({ fromPubkey: me, toPubkey: myWsol, lamports: addSol.toNumber() }),
        createSyncNativeInstruction(myWsol, TOKEN_PROGRAM_ID),
      ])
      .rpc();

    const after = await swap.account.pool.fetch(pool);
    assert.isTrue(after.lpSupply.gt(before.lpSupply), "LP supply should grow");
    assert.isTrue(after.reserveA.gt(before.reserveA), "side A should deepen");
    assert.isTrue(after.reserveB.gt(before.reserveB), "side B should deepen");
    const minted = await connection.getTokenSupply(lpMint);
    assert.equal(
      minted.value.amount, after.lpSupply.sub(before.lpSupply).toString(),
      "only the new deposit's LP exists as tokens; the graduation LP stays unminted"
    );
  });
});

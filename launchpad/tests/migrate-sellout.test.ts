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
const provider: any = pgGlobal ?? program.provider;
const connection = pgGlobal ? pgGlobal.connection : program.provider.connection;
const me: PublicKey = pgGlobal ? pgGlobal.wallet.publicKey : program.provider.wallet.publicKey;

const enc = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
const ata = (mint: PublicKey, owner: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

const TOTAL_SUPPLY = new anchor.BN("1000000000000000");
const V_TOKEN = new anchor.BN("1073000000000000");
const V_SOL = new anchor.BN("10000000");
const REAL_TOKEN = new anchor.BN("793100000000000");
const GRADUATION = new anchor.BN("28000000");

function solToSellOut(vSol: bigint, vTok: bigint, realTok: bigint): bigint {
  const k = vSol * vTok;
  return k / (vTok - realTok) - vSol + 1n;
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
  const lpAta = (owner: PublicKey) =>
    getAssociatedTokenAddressSync(lpMint, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

  let skip = false;
  let cfg: any;

  it("ensures a curve small enough to buy out", async () => {
    const existing = await connection.getAccountInfo(global);
    if (!existing) {
      await program.methods
        .initialize({
          mintDecimals: 6,
          tokenTotalSupply: TOTAL_SUPPLY,
          initialVirtualTokenReserves: V_TOKEN,
          initialVirtualSolReserves: V_SOL,
          initialRealTokenReserves: REAL_TOKEN,
          graduationSolLamports: GRADUATION,
        })
        .accounts({ global, authority: me, systemProgram: SystemProgram.programId })
        .rpc();
    }
    cfg = await program.account.global.fetch(global);

    const need = solToSellOut(
      BigInt(cfg.initialVirtualSolReserves.toString()),
      BigInt(cfg.initialVirtualTokenReserves.toString()),
      BigInt(cfg.initialRealTokenReserves.toString())
    );
    if (need > BigInt(2 * LAMPORTS_PER_SOL)) {
      console.log(
        `skipping: this global is configured with a ${Number(need) / LAMPORTS_PER_SOL} SOL curve. ` +
          `Run against a fresh validator to exercise the sellout path.`
      );
      skip = true;
    }
  });

  it("creates a token", async function () {
    if (skip) return this.skip();
    await program.methods
      .create("Sellout Test", "SELL", "", 0)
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

    const vault = await connection.getTokenAccountBalance(curveVault);
    assert.equal(vault.value.amount, cfg.tokenTotalSupply.toString(),
      "create should mint the full supply into the curve vault");
  });

  it("buys the curve out completely", async function () {
    if (skip) return this.skip();
    const need = solToSellOut(
      BigInt(cfg.initialVirtualSolReserves.toString()),
      BigInt(cfg.initialVirtualTokenReserves.toString()),
      BigInt(cfg.initialRealTokenReserves.toString())
    );
    const solIn = new anchor.BN((need + need / 50n).toString());

    await program.methods
      .buy(solIn, new anchor.BN(0))
      .accounts({
        global, bondingCurve: curve, mint, curveVault, userAta: myAta, user: me,
        creator: me,
        tokenProgram: TOKEN_2022_PROGRAM_ID, systemProgram: SystemProgram.programId,
      })
      .preInstructions([
        createAssociatedTokenAccountIdempotentInstruction(
          me, myAta, me, mint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
      ])
      .rpc();

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.realTokenReserves.toString(), "0", "curve should be sold out");
    assert.isTrue(c.complete, "curve should have graduated");
  });

  it("wraps the raised SOL (step 1 of graduation)", async function () {
    if (skip) return this.skip();
    const before = await program.account.bondingCurve.fetch(curve);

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

    const wrapped = await connection.getTokenAccountBalance(curveWsol);
    assert.equal(wrapped.value.amount, before.realSolReserves.toString(),
      "every raised lamport should be wrapped, and nothing more");
    const c = await program.account.bondingCurve.fetch(curve);
    assert.isTrue(c.migrationPrepared, "the curve should be marked prepared");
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
    // creator at 5%, and seed_pool pours the whole curve into their pool.
    try {
      await swap.methods
        .createPool(500)
        .accounts({
          pool, mintA, mintB, lpMint, vaultA, vaultB,
          creator: me,
          payer: me,
          tokenProgramA: programOf(mintA),
          tokenProgramB: programOf(mintB),
          lpTokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      assert.fail("a public create_pool for a launch coin must be refused");
    } catch (e) {
      assert.match(String(e), /LaunchCoinPool/);
    }
  });

  it("opens the PolyxSwap pool with the launch's own creator as fee payee (step 2)", async function () {
    if (skip) return this.skip();
    await program.methods
      .openPool()
      .accounts({
        bondingCurve: curve,
        amm: {
          pool, mintA, mintB, lpMint, vaultA, vaultB,
          creator: me,
          payer: me,
          tokenProgramA: programOf(mintA),
          tokenProgramB: programOf(mintB),
          lpTokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        },
      })
      .rpc();

    const p = await swap.account.pool.fetch(pool);
    assert.equal(p.mintA.toBase58(), mintA.toBase58());
    assert.equal(p.mintB.toBase58(), mintB.toBase58());
    assert.equal(p.creator.toBase58(), me.toBase58(),
      "the pool's fee payee must be whoever launched the coin, not whoever cranked");
    assert.equal(p.creatorFeeBps, 0, "this launch set no creator fee");
    assert.equal(p.reserveA.toString(), "0");
    assert.equal(p.reserveB.toString(), "0");
  });

  it("seeds the pool with the reserved allocation and burns the LP (step 3)", async function () {
    if (skip) return this.skip();
    const before = await program.account.bondingCurve.fetch(curve);
    const reserved = BigInt(cfg.tokenTotalSupply.toString()) - BigInt(cfg.initialRealTokenReserves.toString());
    const raised = BigInt(before.realSolReserves.toString());

    await program.methods
      .seedPool()
      .accounts({
        bondingCurve: curve,
        mint,
        curveVault,
        wsolMint: NATIVE_MINT,
        curveWsol,
        pool, mintA, mintB, vaultA, vaultB,
        payer: me,
        tokenProgramCoin: TOKEN_2022_PROGRAM_ID,
        tokenProgramWsol: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const p = await swap.account.pool.fetch(pool);
    const poolCoin = coinIsA() ? p.reserveA : p.reserveB;
    const poolSol = coinIsA() ? p.reserveB : p.reserveA;
    assert.equal(poolCoin.toString(), reserved.toString(),
      "pool should receive the reserved allocation, not the (empty) unsold reserve");
    assert.equal(poolSol.toString(), raised.toString(),
      "pool should receive every lamport the curve raised");
    assert.isTrue(p.lpSupply.gtn(0), "LP should be minted");

    const vault = await connection.getTokenAccountBalance(curveVault);
    assert.equal(vault.value.amount, "0", "curve vault should be empty after migration");
    const wsol = await connection.getTokenAccountBalance(curveWsol);
    assert.equal(wsol.value.amount, "0", "the wrapped SOL should all be in the pool");

    const lpOnChain = await connection.getTokenSupply(lpMint);
    assert.equal(lpOnChain.value.amount, "0",
      "the migration LP is never minted, so no token exists that could redeem it");

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.realSolReserves.toString(), "0");
    assert.equal(c.realTokenReserves.toString(), "0");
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
    const myWsol = getAssociatedTokenAddressSync(NATIVE_MINT, me, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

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
  });
});

// Polyx Launchpad, regression test: a curve that SELLS OUT must still migrate.
//
// Why this exists. The lifecycle test graduates early (0.2 SOL threshold, 0.25
// SOL buy), so the curve always had unsold tokens left and migrate happened to
// work. The real configuration graduates exactly when the curve empties
// (793.1M tokens sold at 85 SOL), and on that path migrate used to read
// `real_token_reserves`, which is 0 at that point, trip
// `require!(token_amount > 0)` and revert. Since `complete` also blocks buy and
// sell, the coin was bricked and the raised SOL locked forever.
//
// migrate now seeds the pool from `curve_vault.amount`: the reserved pool
// allocation (total_supply - initial_real_token_reserves) plus anything unsold.
//
// Runs under `anchor test` (fresh localnet) and in Solana Playground. The global
// config is one per program and cannot be re-parameterised, so if it already
// exists with the production curve this test skips rather than trying to buy
// out an 85 SOL curve.

import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import { assert } from "chai";

// Works in Solana Playground (pg globals) and under `anchor test`.
const pgGlobal = (globalThis as any).pg;
const program: any = pgGlobal
  ? pgGlobal.program
  : (() => {
      anchor.setProvider(anchor.AnchorProvider.env());
      return (anchor.workspace as any).PolyxLaunchpad;
    })();
const provider: any = pgGlobal ?? program.provider;
const connection = pgGlobal ? pgGlobal.connection : program.provider.connection;
const me: PublicKey = pgGlobal ? pgGlobal.wallet.publicKey : program.provider.wallet.publicKey;

const enc = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
const ata = (mint: PublicKey, owner: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

// Production TOKEN ratios, with the virtual SOL scaled down 3000x so buying the
// curve out costs ~0.028 SOL instead of 85. The ratios are what matter: SOL to
// sell out is vSol * realTok/(vTok-realTok), so shrinking vSol alone shrinks the
// cost while keeping the pool price landing on the curve exit price (checked:
// ratio 0.9999 at both scales). Shrinking realTok instead would skew the
// reserved allocation and make the pool price assertion meaningless.
const TOTAL_SUPPLY = new anchor.BN("1000000000000000");       // 1B @ 6dp
const V_TOKEN = new anchor.BN("1073000000000000");            // 1.073B virtual
const V_SOL = new anchor.BN("10000000");                      // 0.01 SOL virtual
const REAL_TOKEN = new anchor.BN("793100000000000");          // 793.1M sellable
const GRADUATION = new anchor.BN("28000000");                 // 0.028 SOL, just under sellout

/** SOL (lamports) needed to drain `realToken` from the curve, from the AMM math. */
function solToSellOut(vSol: bigint, vTok: bigint, realTok: bigint): bigint {
  // tokens_out = vTok - k/(vSol + x)  =>  x = k/(vTok - tokens_out) - vSol
  const k = vSol * vTok;
  return k / (vTok - realTok) - vSol + 1n;
}

describe("migrate after a clean sellout", () => {
  const global = pda([enc("global")]);
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const curve = pda([enc("bonding_curve"), mint.toBuffer()]);
  const curveVault = ata(mint, curve);
  const pool = pda([enc("pool"), mint.toBuffer()]);
  const poolTokenVault = ata(mint, pool);
  const lpMintKp = Keypair.generate();
  const myAta = ata(mint, me);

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
    // Don't try to buy out a production-sized curve from a test wallet.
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

    // The whole supply is minted to the curve vault; only part of it is sellable.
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
    // Small overshoot: buy clamps tokens_out to whatever is left, so this
    // empties the curve. Kept at 2% so the pool price stays comparable to the
    // curve exit price for the assertion below.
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
    // This is the exact state the old migrate could not handle.
    assert.equal(c.realTokenReserves.toString(), "0", "curve should be sold out");
    assert.isTrue(c.complete, "curve should have graduated");
  });

  it("migrates, seeding the pool with the reserved allocation", async function () {
    if (skip) return this.skip();
    const before = await program.account.bondingCurve.fetch(curve);
    const reserved = BigInt(cfg.tokenTotalSupply.toString()) - BigInt(cfg.initialRealTokenReserves.toString());

    // Before the fix this reverted with InsufficientReserves, because it read
    // real_token_reserves (0 here) instead of what the vault actually holds.
    await program.methods
      .migrate()
      .accounts({
        bondingCurve: curve, mint, curveVault,
        pool, lpMint: lpMintKp.publicKey, poolTokenVault,
        poolLpLocked: ata(lpMintKp.publicKey, pool),
        payer: me,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([lpMintKp])
      .rpc();

    const p = await program.account.pool.fetch(pool);
    assert.equal(p.tokenReserve.toString(), reserved.toString(),
      "pool should receive the reserved allocation, not the (empty) unsold reserve");
    assert.equal(p.solReserve.toString(), before.realSolReserves.toString(),
      "pool should receive every lamport the curve raised");
    assert.isTrue(p.lpSupply.gtn(0), "LP should be minted and locked");

    // Nothing may be left behind: a stranded reserve was the second half of the bug.
    const vault = await connection.getTokenAccountBalance(curveVault);
    assert.equal(vault.value.amount, "0", "curve vault should be empty after migration");

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.realSolReserves.toString(), "0");
  });

  it("prices the pool near the curve's exit price", async function () {
    if (skip) return this.skip();
    const p = await program.account.pool.fetch(pool);
    const poolPrice = Number(p.solReserve.toString()) / Number(p.tokenReserve.toString());

    // Curve exit price: virtual SOL / virtual tokens once the curve is drained.
    const vSol = BigInt(cfg.initialVirtualSolReserves.toString());
    const vTok = BigInt(cfg.initialVirtualTokenReserves.toString());
    const realTok = BigInt(cfg.initialRealTokenReserves.toString());
    const k = vSol * vTok;
    const endVTok = vTok - realTok;
    const endVSol = k / endVTok;
    const curveExit = Number(endVSol) / Number(endVTok);

    // They are not meant to be equal (the pool holds a different token amount),
    // but an order-of-magnitude gap means instant arbitrage, which is what the
    // old behaviour produced.
    const ratio = poolPrice / curveExit;
    assert.isAbove(ratio, 0.1, `pool price ${poolPrice} far below curve exit ${curveExit}`);
    assert.isBelow(ratio, 10, `pool price ${poolPrice} far above curve exit ${curveExit}`);
  });
});

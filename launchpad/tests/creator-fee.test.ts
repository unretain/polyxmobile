import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  getMint,
  getMetadataPointerState,
  getTokenMetadata,
} from "@solana/spl-token";
import { assert } from "chai";

const pgGlobal = (globalThis as any).pg;
const program: any = pgGlobal
  ? pgGlobal.program
  : (() => {
      anchor.setProvider(anchor.AnchorProvider.env());
      return (anchor.workspace as any).PolyxLaunchpad;
    })();
const connection = pgGlobal ? pgGlobal.connection : program.provider.connection;
const me: PublicKey = pgGlobal ? pgGlobal.wallet.publicKey : program.provider.wallet.publicKey;

const enc = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
const ata = (mint: PublicKey, owner: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

const FEE_BPS = 300;
const BUY_LAMPORTS = 0.05 * LAMPORTS_PER_SOL;
const BPS = 10_000n;
const big = (x: { toString(): string }) => BigInt(x.toString());

// Mirrors of the program's curve math (lib.rs `fee_of` and `curve::*`), in exact
// bigint. Every fee rounds UP: ceil(amount * bps / 10_000).
const feeOf = (amount: bigint, bps: number) =>
  bps === 0 ? 0n : (amount * BigInt(bps) + BPS - 1n) / BPS;
// pump's buy split: the curve gets floor(sol_in * 10_000 / (10_000 + bps)), the fee
// is bps of THAT rounded up, and if the two overshoot sol_in the curve amount gives way.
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
function solOut(tokenIn: bigint, vSol: bigint, vTok: bigint): bigint {
  const k = vSol * vTok;
  const nvt = vTok + tokenIn;
  const nvs = (k + nvt - 1n) / nvt;
  return vSol - nvs;
}

describe("optional creator fee", () => {
  const global = pda([enc("global")]);

  const creatorKp = Keypair.generate();
  const creator = creatorKp.publicKey;
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const curve = pda([enc("bonding_curve"), mint.toBuffer()]);
  const curveVault = ata(mint, curve);
  const myAta = ata(mint, me);

  const freeMintKp = Keypair.generate();
  const freeMint = freeMintKp.publicKey;
  const freeCurve = pda([enc("bonding_curve"), freeMint.toBuffer()]);

  // 13 characters: the new ceiling for a symbol.
  const SYMBOL = "THIRTEENCHARS";

  // create/buy/sell are #[event_cpi]: `eventAuthority` and `program` are appended
  // and resolved by Anchor's `.accounts()`, so they are not listed here.
  const createAccounts = (m: PublicKey, c: PublicKey, cr: PublicKey) => ({
    global,
    mint: m,
    bondingCurve: c,
    curveVault: ata(m, c),
    creator: cr,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
    rent: anchor.web3.SYSVAR_RENT_PUBKEY,
  });

  const tradeAccounts = (m: PublicKey, c: PublicKey, cr: PublicKey) => ({
    global,
    bondingCurve: c,
    mint: m,
    curveVault: ata(m, c),
    userAta: ata(m, me),
    user: me,
    creator: cr,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  });

  const tokenBalance = async (account: PublicKey) => {
    if (!(await connection.getAccountInfo(account))) return 0n;
    return BigInt((await connection.getTokenAccountBalance(account)).value.amount);
  };

  before(async () => {
    if (!(await connection.getAccountInfo(global))) {
      await program.methods
        .initialize({
          mintDecimals: 6,
          tokenTotalSupply: new anchor.BN("1000000000000000"),
          initialVirtualTokenReserves: new anchor.BN("1073000000000000"),
          initialVirtualSolReserves: new anchor.BN("30000000000"),
          initialRealTokenReserves: new anchor.BN("793100000000000"),
          graduationSolLamports: new anchor.BN("85000000000"),
        })
        .accounts({ global, authority: me, systemProgram: SystemProgram.programId })
        .rpc();
    }
    const sig = await connection.requestAirdrop(creator, 2 * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, "confirmed");
  });

  it("rejects a fee above the 5% ceiling", async () => {
    const badKp = Keypair.generate();
    const bad = badKp.publicKey;
    try {
      await program.methods
        .create("Too Greedy", "GREED", "", 501)
        .accounts(createAccounts(bad, pda([enc("bonding_curve"), bad.toBuffer()]), creator))
        .signers([badKp, creatorKp])
        .rpc();
      assert.fail("create should have rejected 501 bps");
    } catch (e: any) {
      assert.match(String(e), /CreatorFeeTooHigh|0x177b|custom program error/i);
    }
  });

  it("rejects a symbol longer than 13 characters", async () => {
    const badKp = Keypair.generate();
    const bad = badKp.publicKey;
    try {
      await program.methods
        .create("Long Symbol", SYMBOL + "X", "", FEE_BPS)
        .accounts(createAccounts(bad, pda([enc("bonding_curve"), bad.toBuffer()]), creator))
        .signers([badKp, creatorKp])
        .rpc();
      assert.fail("a 14-character symbol should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /MetadataTooLong/);
    }
  });

  it("records the fee on the curve at create", async () => {
    await program.methods
      .create("Fee Coin", SYMBOL, "", FEE_BPS)
      .accounts(createAccounts(mint, curve, creator))
      .signers([mintKp, creatorKp])
      .rpc();

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.creatorFeeBps, FEE_BPS, "curve should carry the fee the launcher chose");
    assert.equal(c.creator.toBase58(), creator.toBase58());
    assert.equal(c.creatorFeeAccrued.toString(), "0");
    assert.equal(c.realSolReserves.toString(), "0");
  });

  it("locks the coin's metadata and supply for good at create", async () => {
    const meta = await getTokenMetadata(connection, mint, undefined, TOKEN_2022_PROGRAM_ID);
    assert.isNotNull(meta, "the mint should carry its own TokenMetadata");
    assert.equal(meta!.name, "Fee Coin");
    assert.equal(meta!.symbol, SYMBOL, "a 13-character symbol must be stored as given");
    assert.isUndefined(
      meta!.updateAuthority,
      "the metadata update authority must be revoked, so name/symbol/image can never change"
    );

    const m = await getMint(connection, mint, undefined, TOKEN_2022_PROGRAM_ID);
    assert.isNull(m.mintAuthority, "no more tokens can ever be minted");
    assert.isNull(m.freezeAuthority, "nobody can freeze holders");
    const pointer = getMetadataPointerState(m);
    assert.isNotNull(pointer, "the mint should have a metadata pointer");
    assert.equal(pointer!.metadataAddress!.toBase58(), mint.toBase58(), "metadata lives on the mint");
    assert.isNull(pointer!.authority, "the metadata pointer has no authority to re-point it");
  });

  it("rejects a buy with no slippage limit", async () => {
    try {
      await program.methods
        .buy(new anchor.BN(BUY_LAMPORTS), new anchor.BN(0))
        .accounts(tradeAccounts(mint, curve, creator))
        .preInstructions([
          createAssociatedTokenAccountIdempotentInstruction(
            me, myAta, me, mint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
          ),
        ])
        .rpc();
      assert.fail("a buy with min_token_out = 0 must be rejected");
    } catch (e: any) {
      assert.match(String(e), /ZeroAmount/);
    }
  });

  it("accrues the fee on the curve on a buy and never touches the creator wallet", async () => {
    const creatorBefore = BigInt(await connection.getBalance(creator));
    const curveLamportsBefore = BigInt(await connection.getBalance(curve));
    const before = await program.account.bondingCurve.fetch(curve);

    // pump's split. On 0.05 SOL at 300 bps: 48_543_689 to the curve, 1_456_311 fee.
    const [curveIn, expectedFee] = splitBuy(BigInt(BUY_LAMPORTS), FEE_BPS);
    assert.equal(curveIn.toString(), "48543689", "self-check of the split mirror");
    assert.equal(expectedFee.toString(), "1456311", "self-check of the split mirror");
    const expectedTokens = tokensOut(
      curveIn, big(before.virtualSolReserves), big(before.virtualTokenReserves), big(before.realTokenReserves)
    );
    const tokensBefore = await tokenBalance(myAta);

    await program.methods
      .buy(new anchor.BN(BUY_LAMPORTS), new anchor.BN(1))
      .accounts(tradeAccounts(mint, curve, creator))
      .preInstructions([
        createAssociatedTokenAccountIdempotentInstruction(
          me, myAta, me, mint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
      ])
      .rpc();

    const creatorAfter = BigInt(await connection.getBalance(creator));
    assert.equal(
      (creatorAfter - creatorBefore).toString(), "0",
      "a trade must never write to the creator wallet — that is the rent-freeze bug"
    );

    const after = await program.account.bondingCurve.fetch(curve);
    const booked = big(after.realSolReserves) - big(before.realSolReserves);
    assert.equal(
      booked.toString(), curveIn.toString(),
      "the curve must book only its share of the split into its reserves"
    );

    const accrued = big(after.creatorFeeAccrued) - big(before.creatorFeeAccrued);
    assert.equal(
      accrued.toString(), expectedFee.toString(),
      "the fee the trade took must be parked as accrued, claimable later"
    );

    const curveLamportsAfter = BigInt(await connection.getBalance(curve));
    assert.equal(
      (curveLamportsAfter - curveLamportsBefore).toString(), (curveIn + expectedFee).toString(),
      "the buyer pays exactly curve share + fee, all of it into the curve PDA"
    );
    assert.isTrue(
      curveLamportsAfter >= big(after.realSolReserves) + big(after.creatorFeeAccrued),
      "curve PDA must hold its booked reserves plus every parked fee lamport"
    );

    const tokensAfter = await tokenBalance(myAta);
    assert.equal(
      (tokensAfter - tokensBefore).toString(), expectedTokens.toString(),
      "the buyer gets exactly the curve's quote for the curve share"
    );
  });

  it("refuses to sell more than the seller holds", async () => {
    const held = await tokenBalance(myAta);
    try {
      await program.methods
        .sell(new anchor.BN((held + 1n).toString()), new anchor.BN(0))
        .accounts(tradeAccounts(mint, curve, creator))
        .rpc();
      assert.fail("selling more than the balance must be rejected");
    } catch (e: any) {
      assert.match(String(e), /NotEnoughTokens/);
    }
  });

  it("accrues the fee off the seller's proceeds on a sell", async () => {
    const held = await tokenBalance(myAta);
    const tokenIn = held / 2n;

    const creatorBefore = BigInt(await connection.getBalance(creator));
    const curveLamportsBefore = BigInt(await connection.getBalance(curve));
    const before = await program.account.bondingCurve.fetch(curve);
    const expectedGross = solOut(tokenIn, big(before.virtualSolReserves), big(before.virtualTokenReserves));

    await program.methods
      .sell(new anchor.BN(tokenIn.toString()), new anchor.BN(0))
      .accounts(tradeAccounts(mint, curve, creator))
      .rpc();

    const after = await program.account.bondingCurve.fetch(curve);
    const gross = big(before.realSolReserves) - big(after.realSolReserves);
    assert.isTrue(gross > 0n, "sell should have drawn SOL off the curve");
    assert.equal(gross.toString(), expectedGross.toString(), "the curve's sell quote, rounded toward the curve");

    const expectedFee = feeOf(gross, FEE_BPS);
    const creatorAfter = BigInt(await connection.getBalance(creator));
    assert.equal(
      (creatorAfter - creatorBefore).toString(), "0",
      "a sell must not write to the creator wallet either"
    );

    const accrued = big(after.creatorFeeAccrued) - big(before.creatorFeeAccrued);
    assert.equal(
      accrued.toString(), expectedFee.toString(),
      "the fee cut of the gross proceeds (rounded up) must be parked as accrued"
    );

    const curveLamportsAfter = BigInt(await connection.getBalance(curve));
    assert.equal(
      (curveLamportsBefore - curveLamportsAfter).toString(), (gross - expectedFee).toString(),
      "only the seller's net leaves the curve PDA; the fee stays parked in it"
    );
    assert.equal((await tokenBalance(myAta)).toString(), (held - tokenIn).toString());
  });

  it("lets the creator claim the accrued fees into their wallet", async () => {
    const before = await program.account.bondingCurve.fetch(curve);
    const accrued = big(before.creatorFeeAccrued);
    assert.isTrue(accrued > 0n, "there should be fees parked from the buy and sell above");

    const creatorBefore = BigInt(await connection.getBalance(creator));
    const curveBefore = BigInt(await connection.getBalance(curve));

    await program.methods
      .claimCurveFees()
      .accounts({ bondingCurve: curve, creator })
      .signers([creatorKp])
      .rpc();

    const after = await program.account.bondingCurve.fetch(curve);
    assert.equal(after.creatorFeeAccrued.toString(), "0", "claim must zero the accrued counter");

    const creatorAfter = BigInt(await connection.getBalance(creator));
    assert.equal(
      (creatorAfter - creatorBefore).toString(), accrued.toString(),
      "the creator wallet must grow by exactly the accrued amount"
    );

    const curveAfter = BigInt(await connection.getBalance(curve));
    assert.equal(
      (curveBefore - curveAfter).toString(), accrued.toString(),
      "the parked lamports must leave the curve PDA — its booked reserves stay put"
    );
    assert.equal(after.realSolReserves.toString(), before.realSolReserves.toString());
  });

  it("rejects a claim when nothing is accrued", async () => {
    try {
      await program.methods
        .claimCurveFees()
        .accounts({ bondingCurve: curve, creator })
        .signers([creatorKp])
        .rpc();
      assert.fail("claiming an empty balance should revert");
    } catch (e: any) {
      assert.match(String(e), /NoFeesToClaim|custom program error/i);
    }
  });

  it("lets only the recorded creator claim", async () => {
    // seed some fees with a buy, then try to claim as a stranger
    await program.methods
      .buy(new anchor.BN(BUY_LAMPORTS), new anchor.BN(1))
      .accounts(tradeAccounts(mint, curve, creator))
      .rpc();

    try {
      await program.methods
        .claimCurveFees()
        .accounts({ bondingCurve: curve, creator: me })
        .rpc();
      assert.fail("a non-creator must not be able to claim");
    } catch (e: any) {
      assert.match(String(e), /has_one|ConstraintHasOne|custom program error|2001/i);
    }
  });

  it("accrues nothing to the creator on a 0 bps launch", async () => {
    await program.methods
      .create("Free Coin", "FREE", "", 0)
      .accounts(createAccounts(freeMint, freeCurve, creator))
      .signers([freeMintKp, creatorKp])
      .rpc();

    const c = await program.account.bondingCurve.fetch(freeCurve);
    assert.equal(c.creatorFeeBps, 0);

    const freeAta = ata(freeMint, me);
    const creatorBefore = BigInt(await connection.getBalance(creator));

    await program.methods
      .buy(new anchor.BN(BUY_LAMPORTS), new anchor.BN(1))
      .accounts(tradeAccounts(freeMint, freeCurve, creator))
      .preInstructions([
        createAssociatedTokenAccountIdempotentInstruction(
          me, freeAta, me, freeMint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
      ])
      .rpc();

    assert.equal(
      BigInt(await connection.getBalance(creator)).toString(), creatorBefore.toString(),
      "a 0 bps launch must not move a single lamport to the creator"
    );

    const after = await program.account.bondingCurve.fetch(freeCurve);
    assert.equal(
      after.realSolReserves.toString(), String(BUY_LAMPORTS),
      "with no fee the curve books the whole buy"
    );
    assert.equal(
      after.creatorFeeAccrued.toString(), "0",
      "with no fee nothing is parked either"
    );
  });
  it("will not configure a threshold off the curve's sellout point", async () => {
    const g = await program.account.global.fetch(global);
    const params = (graduationSolLamports: anchor.BN) => ({
      mintDecimals: 6,
      tokenTotalSupply: g.tokenTotalSupply,
      initialVirtualTokenReserves: g.initialVirtualTokenReserves,
      initialVirtualSolReserves: g.initialVirtualSolReserves,
      initialRealTokenReserves: g.initialRealTokenReserves,
      graduationSolLamports,
    });

    for (const bad of ["500000000", "5000000000", "60000000000", "90000000000"]) {
      try {
        await program.methods
          .setLaunchParams(params(new anchor.BN(bad)))
          .accounts({ global, authority: me })
          .rpc();
        assert.fail(`${bad} lamports should have been rejected`);
      } catch (e: any) {
        assert.match(String(e), /GraduationOffCurve|custom program error/i);
      }
    }
  });

  it("will not let anyone but the authority change the params", async () => {
    const g = await program.account.global.fetch(global);
    try {
      await program.methods
        .setLaunchParams({
          mintDecimals: 6,
          tokenTotalSupply: g.tokenTotalSupply,
          initialVirtualTokenReserves: g.initialVirtualTokenReserves,
          initialVirtualSolReserves: g.initialVirtualSolReserves,
          initialRealTokenReserves: g.initialRealTokenReserves,
          graduationSolLamports: g.graduationSolLamports,
        })
        .accounts({ global, authority: creator })
        .signers([creatorKp])
        .rpc();
      assert.fail("a non-authority should not be able to re-point the economics");
    } catch (e: any) {
      assert.match(String(e), /ConstraintHasOne|custom program error/i);
    }
  });

  it("leaves a live curve on the terms it launched under", async () => {
    // This is the whole reason create snapshots the threshold onto the curve.
    // Re-pointing the global must only affect launches made from now on: a coin
    // already trading cannot have its finish line moved, in either direction.
    const g = await program.account.global.fetch(global);
    const beforeCurve = await program.account.bondingCurve.fetch(curve);

    // A legitimate but very different curve: a tenth of the sellable supply,
    // which moves the sellout point (and so the threshold) a long way.
    const newReal = g.initialRealTokenReserves.divn(10);
    const vSol = BigInt(g.initialVirtualSolReserves.toString());
    const vTok = BigInt(g.initialVirtualTokenReserves.toString());
    const newSellout = (vSol * vTok) / (vTok - BigInt(newReal.toString())) - vSol;

    await program.methods
      .setLaunchParams({
        mintDecimals: 6,
        tokenTotalSupply: g.tokenTotalSupply,
        initialVirtualTokenReserves: g.initialVirtualTokenReserves,
        initialVirtualSolReserves: g.initialVirtualSolReserves,
        initialRealTokenReserves: newReal,
        graduationSolLamports: new anchor.BN(newSellout.toString()),
      })
      .accounts({ global, authority: me })
      .rpc();

    const after = await program.account.global.fetch(global);
    assert.equal(after.graduationSolLamports.toString(), newSellout.toString(),
      "the global should have moved");

    const afterCurve = await program.account.bondingCurve.fetch(curve);
    assert.equal(
      afterCurve.graduationSolLamports.toString(),
      beforeCurve.graduationSolLamports.toString(),
      "an existing curve must keep the threshold it was created with"
    );
    assert.notEqual(
      afterCurve.graduationSolLamports.toString(), after.graduationSolLamports.toString(),
      "and that threshold must now differ from the global, or this proves nothing"
    );

    // Put it back, so test order cannot affect anything that runs later.
    await program.methods
      .setLaunchParams({
        mintDecimals: 6,
        tokenTotalSupply: g.tokenTotalSupply,
        initialVirtualTokenReserves: g.initialVirtualTokenReserves,
        initialVirtualSolReserves: g.initialVirtualSolReserves,
        initialRealTokenReserves: g.initialRealTokenReserves,
        graduationSolLamports: g.graduationSolLamports,
      })
      .accounts({ global, authority: me })
      .rpc();
  });
});

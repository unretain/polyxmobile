import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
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
const feeOf = (amount: bigint, bps: number) => (amount * BigInt(bps)) / 10000n;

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

  it("records the fee on the curve at create", async () => {
    await program.methods
      .create("Fee Coin", "FEE", "", FEE_BPS)
      .accounts(createAccounts(mint, curve, creator))
      .signers([mintKp, creatorKp])
      .rpc();

    const c = await program.account.bondingCurve.fetch(curve);
    assert.equal(c.creatorFeeBps, FEE_BPS, "curve should carry the fee the launcher chose");
    assert.equal(c.creator.toBase58(), creator.toBase58());
  });

  it("accrues the fee on the curve on a buy and never touches the creator wallet", async () => {
    const creatorBefore = BigInt(await connection.getBalance(creator));
    const before = await program.account.bondingCurve.fetch(curve);

    await program.methods
      .buy(new anchor.BN(BUY_LAMPORTS), new anchor.BN(0))
      .accounts(tradeAccounts(mint, curve, creator))
      .preInstructions([
        createAssociatedTokenAccountIdempotentInstruction(
          me, myAta, me, mint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
      ])
      .rpc();

    const expectedFee = feeOf(BigInt(BUY_LAMPORTS), FEE_BPS);
    const creatorAfter = BigInt(await connection.getBalance(creator));
    assert.equal(
      (creatorAfter - creatorBefore).toString(), "0",
      "a trade must never write to the creator wallet — that is the rent-freeze bug"
    );

    const after = await program.account.bondingCurve.fetch(curve);
    const booked = BigInt(after.realSolReserves.toString()) - BigInt(before.realSolReserves.toString());
    assert.equal(
      booked.toString(), (BigInt(BUY_LAMPORTS) - expectedFee).toString(),
      "the curve must book only the net into its reserves"
    );

    const accrued = BigInt(after.creatorFeeAccrued.toString()) - BigInt(before.creatorFeeAccrued.toString());
    assert.equal(
      accrued.toString(), expectedFee.toString(),
      "the fee the trade took must be parked as accrued, claimable later"
    );

    const curveLamports = BigInt(await connection.getBalance(curve));
    assert.isAtLeast(
      Number(curveLamports),
      Number(BigInt(after.realSolReserves.toString()) + BigInt(after.creatorFeeAccrued.toString())),
      "curve PDA must hold its booked reserves plus every parked fee lamport"
    );

    const bal = await connection.getTokenAccountBalance(myAta);
    assert.isAbove(Number(bal.value.amount), 0, "buyer should hold tokens");
  });

  it("accrues the fee off the seller's proceeds on a sell", async () => {
    const bal = await connection.getTokenAccountBalance(myAta);
    const tokenIn = new anchor.BN(bal.value.amount).divn(2);

    const creatorBefore = BigInt(await connection.getBalance(creator));
    const before = await program.account.bondingCurve.fetch(curve);

    await program.methods
      .sell(tokenIn, new anchor.BN(0))
      .accounts(tradeAccounts(mint, curve, creator))
      .rpc();

    const after = await program.account.bondingCurve.fetch(curve);
    const gross = BigInt(before.realSolReserves.toString()) - BigInt(after.realSolReserves.toString());
    assert.isAbove(Number(gross), 0, "sell should have drawn SOL off the curve");

    const expectedFee = feeOf(gross, FEE_BPS);
    const creatorAfter = BigInt(await connection.getBalance(creator));
    assert.equal(
      (creatorAfter - creatorBefore).toString(), "0",
      "a sell must not write to the creator wallet either"
    );

    const accrued = BigInt(after.creatorFeeAccrued.toString()) - BigInt(before.creatorFeeAccrued.toString());
    assert.equal(
      accrued.toString(), expectedFee.toString(),
      "the fee cut of the gross proceeds must be parked as accrued"
    );
  });

  it("lets the creator claim the accrued fees into their wallet", async () => {
    const before = await program.account.bondingCurve.fetch(curve);
    const accrued = BigInt(before.creatorFeeAccrued.toString());
    assert.isAbove(Number(accrued), 0, "there should be fees parked from the buy and sell above");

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
    // seed one lamport of fees with a buy, then try to claim as a stranger
    await program.methods
      .buy(new anchor.BN(BUY_LAMPORTS), new anchor.BN(0))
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
      .buy(new anchor.BN(BUY_LAMPORTS), new anchor.BN(0))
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

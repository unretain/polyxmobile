// Polyx Launchpad: the optional creator fee.
//
// The protocol takes nothing (Global::fee_basis_points is pinned to 0). The only
// fee that can exist is one the launcher sets on their own coin at `create`, up
// to MAX_CREATOR_FEE_BPS (500 = 5%), paid straight to the creator's wallet.
//
// What this pins down:
//   - create rejects anything above the 5% ceiling,
//   - a buy credits exactly sol_in * bps / 10000 to the creator, and the curve's
//     real_sol_reserves grows by only the NET, so the curve's bookkeeping never
//     claims lamports the fee has already taken away,
//   - a sell pays the seller sol_out minus the fee and the creator the fee,
//   - the fee is written once and the curve exposes it, so a client can quote it,
//   - a 0-bps launch moves no money to the creator at all.
//
// The fee payee is a separate wallet from the trader so the lamport deltas are
// unambiguous (a creator trading their own coin is the same account twice).
//
// Runs under `anchor test` (fresh localnet) and in Solana Playground.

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

const FEE_BPS = 300; // 3%
const BUY_LAMPORTS = 0.05 * LAMPORTS_PER_SOL;
const feeOf = (amount: bigint, bps: number) => (amount * BigInt(bps)) / 10000n;

describe("optional creator fee", () => {
  const global = pda([enc("global")]);

  // The launch under test. Its creator is a throwaway wallet, funded only enough
  // to pay for create; whatever it ends up holding beyond that is fee income.
  const creatorKp = Keypair.generate();
  const creator = creatorKp.publicKey;
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const curve = pda([enc("bonding_curve"), mint.toBuffer()]);
  const curveVault = ata(mint, curve);
  const myAta = ata(mint, me);

  // A second, fee-free launch, to show 0 bps really means nothing moves.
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
    // The global config is one per program and cannot be re-parameterised, so
    // seed it only if this validator has never been initialized.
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
    // Enough for the mint + curve + vault rent that create pays for.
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

  it("pays the creator on a buy and books only the net on the curve", async () => {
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
      (creatorAfter - creatorBefore).toString(), expectedFee.toString(),
      "creator should receive exactly sol_in * bps / 10000"
    );

    const after = await program.account.bondingCurve.fetch(curve);
    const booked = BigInt(after.realSolReserves.toString()) - BigInt(before.realSolReserves.toString());
    assert.equal(
      booked.toString(), (BigInt(BUY_LAMPORTS) - expectedFee).toString(),
      "the curve must book only the net, or it owes lamports the fee already took"
    );

    // The curve PDA's lamports have to cover what it says it owes, otherwise a
    // later sell would try to spend rent or fail outright.
    const curveLamports = BigInt(await connection.getBalance(curve));
    assert.isAtLeast(
      Number(curveLamports), Number(BigInt(after.realSolReserves.toString())),
      "curve PDA must hold at least its booked reserves"
    );

    const bal = await connection.getTokenAccountBalance(myAta);
    assert.isAbove(Number(bal.value.amount), 0, "buyer should hold tokens");
  });

  it("skims the fee off the seller's proceeds on a sell", async () => {
    const bal = await connection.getTokenAccountBalance(myAta);
    const tokenIn = new anchor.BN(bal.value.amount).divn(2);

    const creatorBefore = BigInt(await connection.getBalance(creator));
    const before = await program.account.bondingCurve.fetch(curve);

    await program.methods
      .sell(tokenIn, new anchor.BN(0))
      .accounts(tradeAccounts(mint, curve, creator))
      .rpc();

    const after = await program.account.bondingCurve.fetch(curve);
    // The curve pays out the gross; the split between seller and creator is
    // derived from it, so read the gross off the curve rather than re-deriving
    // the AMM math here.
    const gross = BigInt(before.realSolReserves.toString()) - BigInt(after.realSolReserves.toString());
    assert.isAbove(Number(gross), 0, "sell should have drawn SOL off the curve");

    const expectedFee = feeOf(gross, FEE_BPS);
    const creatorAfter = BigInt(await connection.getBalance(creator));
    assert.equal(
      (creatorAfter - creatorBefore).toString(), expectedFee.toString(),
      "creator should receive the fee cut of the gross proceeds"
    );
  });

  it("moves nothing to the creator on a 0 bps launch", async () => {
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
  });
});

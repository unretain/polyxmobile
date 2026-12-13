import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createMint,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  mintTo,
} from "@solana/spl-token";
import { assert } from "chai";

anchor.setProvider(anchor.AnchorProvider.env());
const swap: any = (anchor.workspace as any).PolyxSwap;
const provider = anchor.getProvider() as anchor.AnchorProvider;
const connection = provider.connection;
const me = provider.wallet.publicKey;

const enc = (s: string) => Buffer.from(s);
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, swap.programId)[0];
const ata = (mint: PublicKey, owner: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

const DECIMALS = 6;
const UNIT = 10 ** DECIMALS;
const FEE_BPS = 300;
const LP_FEE_BPS = 25;
const MIN_LIQUIDITY = 1_000;

const bn = (n: number | string | bigint) => new anchor.BN(n.toString());

describe("polyxswap", () => {
  const creatorKp = Keypair.generate();
  const creator = creatorKp.publicKey;

  let mintA: PublicKey;
  let mintB: PublicKey;
  let pool: PublicKey;
  let lpMint: PublicKey;
  let vaultA: PublicKey;
  let vaultB: PublicKey;
  let myA: PublicKey;
  let myB: PublicKey;
  let myLp: PublicKey;

  const liquidityAccounts = () => ({
    pool, mintA, mintB, lpMint, vaultA, vaultB,
    userA: myA, userB: myB, userLp: myLp,
    poolLpLocked: ata(lpMint, pool),
    user: me,
    payer: me,
    tokenProgramA: TOKEN_PROGRAM_ID,
    tokenProgramB: TOKEN_PROGRAM_ID,
    lpTokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  });

  const swapAccounts = () => ({
    pool, mintA, mintB, vaultA, vaultB,
    userA: myA, userB: myB,
    user: me,
    tokenProgramA: TOKEN_PROGRAM_ID,
    tokenProgramB: TOKEN_PROGRAM_ID,
  });

  async function assertVaultInvariant(where: string) {
    const p = await swap.account.pool.fetch(pool);
    const [a, b] = await Promise.all([
      connection.getTokenAccountBalance(vaultA),
      connection.getTokenAccountBalance(vaultB),
    ]);
    assert.equal(
      a.value.amount,
      p.reserveA.add(p.creatorFeesA).toString(),
      `${where}: vault A should hold exactly reserve + unclaimed fee`
    );
    assert.equal(
      b.value.amount,
      p.reserveB.add(p.creatorFeesB).toString(),
      `${where}: vault B should hold exactly reserve + unclaimed fee`
    );
  }

  before(async () => {
    const sig = await connection.requestAirdrop(creator, LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, "confirmed");

    const one = await createMint(connection, (provider.wallet as any).payer, me, null, DECIMALS);
    const two = await createMint(connection, (provider.wallet as any).payer, me, null, DECIMALS);
    [mintA, mintB] = Buffer.compare(one.toBuffer(), two.toBuffer()) < 0 ? [one, two] : [two, one];

    pool = pda([enc("pool"), mintA.toBuffer(), mintB.toBuffer()]);
    lpMint = pda([enc("lp"), pool.toBuffer()]);
    vaultA = ata(mintA, pool);
    vaultB = ata(mintB, pool);
    myA = ata(mintA, me);
    myB = ata(mintB, me);
    myLp = ata(lpMint, me);

    for (const [mint, account] of [[mintA, myA], [mintB, myB]] as const) {
      await provider.sendAndConfirm(
        new anchor.web3.Transaction().add(
          createAssociatedTokenAccountIdempotentInstruction(
            me, account, me, mint, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
          )
        )
      );
      await mintTo(connection, (provider.wallet as any).payer, mint, account, me, 1_000_000 * UNIT);
    }
  });

  it("refuses a pair that is not in canonical order", async () => {
    const reversed = pda([enc("pool"), mintB.toBuffer(), mintA.toBuffer()]);
    try {
      await swap.methods
        .createPool(0)
        .accounts({
          pool: reversed, mintA: mintB, mintB: mintA,
          lpMint: pda([enc("lp"), reversed.toBuffer()]),
          vaultA: ata(mintB, reversed), vaultB: ata(mintA, reversed),
          creator, payer: me,
          tokenProgramA: TOKEN_PROGRAM_ID,
          tokenProgramB: TOKEN_PROGRAM_ID,
          lpTokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      assert.fail("an unsorted pair should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /MintsNotSorted|custom program error/i);
    }
  });

  it("refuses a fee above the 5% ceiling", async () => {
    try {
      await swap.methods
        .createPool(501)
        .accounts({
          pool, mintA, mintB, lpMint, vaultA, vaultB,
          creator, payer: me,
          tokenProgramA: TOKEN_PROGRAM_ID,
          tokenProgramB: TOKEN_PROGRAM_ID,
          lpTokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      assert.fail("501 bps should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /CreatorFeeTooHigh|custom program error/i);
    }
  });

  it("opens a pool, recording a creator who never signed", async () => {
    await swap.methods
      .createPool(FEE_BPS)
      .accounts({
        pool, mintA, mintB, lpMint, vaultA, vaultB,
        creator, payer: me,
        tokenProgramA: TOKEN_PROGRAM_ID,
        tokenProgramB: TOKEN_PROGRAM_ID,
        lpTokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const p = await swap.account.pool.fetch(pool);
    assert.equal(p.mintA.toBase58(), mintA.toBase58());
    assert.equal(p.mintB.toBase58(), mintB.toBase58());
    assert.equal(p.creator.toBase58(), creator.toBase58());
    assert.equal(p.creatorFeeBps, FEE_BPS);
    assert.equal(p.reserveA.toString(), "0");
    assert.equal(p.lpSupply.toString(), "0");
  });

  it("takes the first deposit as given and burns the minimum to the pool", async () => {
    const a = 100_000 * UNIT;
    const b = 400_000 * UNIT;
    await swap.methods
      .addLiquidity(bn(a), bn(b), bn(0))
      .accounts(liquidityAccounts())
      .rpc();

    const p = await swap.account.pool.fetch(pool);
    assert.equal(p.reserveA.toString(), a.toString(), "the first deposit sets the price, unscaled");
    assert.equal(p.reserveB.toString(), b.toString());

    const expectedLp = 200_000 * UNIT;
    assert.equal(p.lpSupply.toString(), expectedLp.toString());

    const locked = await connection.getTokenAccountBalance(ata(lpMint, pool));
    assert.equal(locked.value.amount, MIN_LIQUIDITY.toString(),
      "MIN_LIQUIDITY must be held by the pool, where nothing can redeem it");
    const mine = await connection.getTokenAccountBalance(myLp);
    assert.equal(mine.value.amount, (expectedLp - MIN_LIQUIDITY).toString(),
      "the depositor gets the rest, and lp_supply covers both");
    await assertVaultInvariant("after first deposit");
  });

  it("scales a later deposit to the pool's ratio, so the price cannot move", async () => {
    const before = await swap.account.pool.fetch(pool);
    const priceBefore = Number(before.reserveB.toString()) / Number(before.reserveA.toString());

    await swap.methods
      .addLiquidity(bn(50_000 * UNIT), bn(40_000 * UNIT), bn(0))
      .accounts(liquidityAccounts())
      .rpc();

    const after = await swap.account.pool.fetch(pool);
    const priceAfter = Number(after.reserveB.toString()) / Number(after.reserveA.toString());
    assert.approximately(priceAfter, priceBefore, priceBefore * 1e-6,
      "a deposit must not move the price");
    assert.isTrue(after.reserveA.sub(before.reserveA).lten(50_000 * UNIT), "side A respected its ceiling");
    assert.isTrue(after.reserveB.sub(before.reserveB).lten(40_000 * UNIT), "side B respected its ceiling");
    await assertVaultInvariant("after second deposit");
  });

  it("swaps, taking the fee off the input and leaving it out of the reserves", async () => {
    const before = await swap.account.pool.fetch(pool);
    const amountIn = 10_000 * UNIT;
    const expectedFee = Math.floor((amountIn * FEE_BPS) / 10_000);
    const expectedLpFee = Math.floor((amountIn * LP_FEE_BPS) / 10_000);
    // The creator's cut leaves; the LPs' cut stays in the vault but is withheld
    // from what the curve prices against, which is how it becomes their income.
    const netIn = amountIn - expectedFee;
    const pricedIn = netIn - expectedLpFee;
    const expectedOut = Math.floor(
      (pricedIn * Number(before.reserveB.toString())) / (Number(before.reserveA.toString()) + pricedIn)
    );

    const myBBefore = await connection.getTokenAccountBalance(myB);
    await swap.methods
      .swap(bn(amountIn), bn(expectedOut), true)
      .accounts(swapAccounts())
      .rpc();
    const myBAfter = await connection.getTokenAccountBalance(myB);

    assert.equal(
      (Number(myBAfter.value.amount) - Number(myBBefore.value.amount)).toString(),
      expectedOut.toString(),
      "the client's own arithmetic must match the program's exactly, or every quote is a lie"
    );

    const after = await swap.account.pool.fetch(pool);
    assert.equal(
      after.reserveA.sub(before.reserveA).toString(), netIn.toString(),
      "only the net may be booked as reserve"
    );
    assert.equal(
      after.creatorFeesA.sub(before.creatorFeesA).toString(), expectedFee.toString(),
      "the fee accrues against the counter instead of moving"
    );

    const kBefore = BigInt(before.reserveA.toString()) * BigInt(before.reserveB.toString());
    const kAfter = BigInt(after.reserveA.toString()) * BigInt(after.reserveB.toString());
    assert.isTrue(kAfter > kBefore, "k must GROW, or the LP fee was not retained");

    await assertVaultInvariant("after swap");
  });

  it("pays liquidity providers by growing what each LP token can redeem", async () => {
    // An LP's only compensation for impermanent loss. lp_supply does not move on
    // a swap, so if k/supply^2 did not rise, holding LP tokens earned nothing and
    // no outsider would ever supply depth.
    const before = await swap.account.pool.fetch(pool);
    const valuePerLp = (p: any) =>
      (BigInt(p.reserveA.toString()) * BigInt(p.reserveB.toString()) * BigInt(1e18)) /
      (BigInt(p.lpSupply.toString()) * BigInt(p.lpSupply.toString()));
    const vBefore = valuePerLp(before);
    const creatorFeesBefore =
      BigInt(before.creatorFeesA.toString()) + BigInt(before.creatorFeesB.toString());

    // A round trip, so the pool ends up on roughly the same price it started.
    const out = 2_000 * UNIT;
    await swap.methods.swap(bn(out), bn(0), true).accounts(swapAccounts()).rpc();
    const mid = await swap.account.pool.fetch(pool);
    const back = Math.floor(Number(mid.reserveB.toString()) * 0.01);
    await swap.methods.swap(bn(back), bn(0), false).accounts(swapAccounts()).rpc();

    const after = await swap.account.pool.fetch(pool);
    assert.equal(
      after.lpSupply.toString(), before.lpSupply.toString(),
      "a swap must not mint or burn LP tokens"
    );
    assert.isTrue(
      valuePerLp(after) > vBefore,
      "each LP token must redeem for more after volume than before it"
    );

    // And the LPs' gain is theirs, not a slice of the creator's.
    const creatorFeesAfter =
      BigInt(after.creatorFeesA.toString()) + BigInt(after.creatorFeesB.toString());
    assert.isTrue(creatorFeesAfter > creatorFeesBefore, "the creator must still be paid too");

    await assertVaultInvariant("after the round trip");
  });

  it("rejects a swap whose output would miss the minimum", async () => {
    try {
      await swap.methods
        .swap(bn(1_000 * UNIT), bn(1_000_000 * UNIT), true)
        .accounts(swapAccounts())
        .rpc();
      assert.fail("slippage should have rejected this");
    } catch (e: any) {
      assert.match(String(e), /SlippageExceeded|custom program error/i);
    }
  });

  it("pays accrued fees to the pool's creator and nobody else", async () => {
    const p = await swap.account.pool.fetch(pool);
    assert.isTrue(p.creatorFeesA.gtn(0), "there should be fees to claim by now");
    const owed = p.creatorFeesA.toString();
    const creatorA = ata(mintA, creator);

    await swap.methods
      .claimCreatorFees()
      .accounts({
        pool, mintA, mintB, vaultA, vaultB,
        creatorA, creatorB: ata(mintB, creator),
        creator,
        payer: me,
        tokenProgramA: TOKEN_PROGRAM_ID,
        tokenProgramB: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const paid = await connection.getTokenAccountBalance(creatorA);
    assert.equal(paid.value.amount, owed, "the creator should receive exactly what accrued");

    const after = await swap.account.pool.fetch(pool);
    assert.equal(after.creatorFeesA.toString(), "0");
    assert.equal(after.creatorFeesB.toString(), "0");
    await assertVaultInvariant("after claim");
  });

  it("refuses a claim aimed at an account that is not the creator's", async () => {
    try {
      await swap.methods
        .claimCreatorFees()
        .accounts({
          pool, mintA, mintB, vaultA, vaultB,
          creatorA: myA, creatorB: myB,
          creator: me,
          payer: me,
          tokenProgramA: TOKEN_PROGRAM_ID,
          tokenProgramB: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      assert.fail("a claim naming the wrong creator should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /ConstraintAddress|NoFeesToClaim|custom program error/i);
    }
  });

  it("returns a proportional slice on withdrawal", async () => {
    const before = await swap.account.pool.fetch(pool);
    const myLpBefore = await connection.getTokenAccountBalance(myLp);
    const burn = Math.floor(Number(myLpBefore.value.amount) / 4);

    const aBefore = Number((await connection.getTokenAccountBalance(myA)).value.amount);
    const bBefore = Number((await connection.getTokenAccountBalance(myB)).value.amount);

    await swap.methods
      .removeLiquidity(bn(burn), bn(0), bn(0))
      .accounts(liquidityAccounts())
      .rpc();

    const aAfter = Number((await connection.getTokenAccountBalance(myA)).value.amount);
    const bAfter = Number((await connection.getTokenAccountBalance(myB)).value.amount);
    const share = burn / Number(before.lpSupply.toString());

    const expectA = Math.floor(share * Number(before.reserveA.toString()));
    const expectB = Math.floor(share * Number(before.reserveB.toString()));
    assert.approximately(aAfter - aBefore, expectA, 2);
    assert.approximately(bAfter - bBefore, expectB, 2);

    const after = await swap.account.pool.fetch(pool);
    assert.equal(after.lpSupply.toString(), before.lpSupply.subn(burn).toString());
    await assertVaultInvariant("after withdrawal");
  });

  it("will not let the burned minimum be withdrawn", async () => {
    const p = await swap.account.pool.fetch(pool);
    try {
      await swap.methods
        .removeLiquidity(p.lpSupply, bn(0), bn(0))
        .accounts(liquidityAccounts())
        .rpc();
      assert.fail("withdrawing the entire supply should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /InsufficientLiquidity|insufficient funds|custom program error/i);
    }
    const after = await swap.account.pool.fetch(pool);
    assert.isTrue(after.lpSupply.gtn(MIN_LIQUIDITY), "the pool must never be emptied of LP");
  });
});

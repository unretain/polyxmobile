import * as anchor from "@coral-xyz/anchor";
import { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ExtensionType,
  createMint,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMintCloseAuthorityInstruction,
  createInitializeMintInstruction,
  getAssociatedTokenAddressSync,
  getMintLen,
  mintTo,
} from "@solana/spl-token";
import { assert } from "chai";

anchor.setProvider(anchor.AnchorProvider.env());
const swap: any = (anchor.workspace as any).PolyxLaunchpad;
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
const LP_FEE_BPS = 30;
const MIN_LIQUIDITY = 1_000;

const bn = (n: number | string | bigint) => new anchor.BN(n.toString());
const big = (x: { toString(): string }) => BigInt(x.toString());

// Mirrors of amm.rs `math::*`, in exact bigint. Fees round UP.
const BPS = 10_000n;
const feeOf = (amount: bigint, bps: number) =>
  bps === 0 ? 0n : (amount * BigInt(bps) + BPS - 1n) / BPS;
const mulDivFloor = (a: bigint, b: bigint, d: bigint) => (a * b) / d;
const mulDivCeil = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;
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

describe("polyxswap", () => {
  // Someone who is NOT the pool's creator: used to prove they cannot pose as one.
  const strangerKp = Keypair.generate();
  const stranger = strangerKp.publicKey;

  let mintA: PublicKey;
  let mintB: PublicKey;
  let pool: PublicKey;
  let lpMint: PublicKey;
  let vaultA: PublicKey;
  let vaultB: PublicKey;
  let myA: PublicKey;
  let myB: PublicKey;
  let myLp: PublicKey;

  // The first deposit. sqrt(100k * 400k) = 200k LP, exactly.
  const FIRST_A = 100_000 * UNIT;
  const FIRST_B = 400_000 * UNIT;
  const FIRST_LP = isqrt(BigInt(FIRST_A) * BigInt(FIRST_B));

  // create_pool's NewPool: a nested `amm: CreatePool` block plus the depositor's
  // accounts. The creator must be the signing depositor (`user`).
  const newPoolAccounts = (o: {
    mintA: PublicKey; mintB: PublicKey; userA: PublicKey; userB: PublicKey;
    creator?: PublicKey; tokenProgramA?: PublicKey; tokenProgramB?: PublicKey;
  }) => {
    const tokenProgramA = o.tokenProgramA ?? TOKEN_PROGRAM_ID;
    const tokenProgramB = o.tokenProgramB ?? TOKEN_PROGRAM_ID;
    const p = pda([enc("pool"), o.mintA.toBuffer(), o.mintB.toBuffer()]);
    const lp = pda([enc("lp"), p.toBuffer()]);
    return (lastPool = {
      amm: {
        pool: p,
        mintA: o.mintA,
        mintB: o.mintB,
        lpMint: lp,
        vaultA: getAssociatedTokenAddressSync(o.mintA, p, true, tokenProgramA, ASSOCIATED_TOKEN_PROGRAM_ID),
        vaultB: getAssociatedTokenAddressSync(o.mintB, p, true, tokenProgramB, ASSOCIATED_TOKEN_PROGRAM_ID),
        creator: o.creator ?? me,
        payer: me,
        tokenProgramA,
        tokenProgramB,
        lpTokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        curveA: pda([enc("bonding_curve"), o.mintA.toBuffer()]),
        curveB: pda([enc("bonding_curve"), o.mintB.toBuffer()]),
      },
      userA: o.userA,
      userB: o.userB,
      lpMint: lp,
      lpTokenProgram: TOKEN_PROGRAM_ID,
      user: me,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      userLp: ata(lp, me),
    });
  };
  // The program requires a pool's vaults to exist; clients create them in the
  // same transaction. This builds those two instructions for the accounts the
  // last newPoolAccounts() call produced.
  let lastPool: any;
  const vaultIxs = () => [
    createAssociatedTokenAccountIdempotentInstruction(
      me, lastPool.amm.vaultA, lastPool.amm.pool, lastPool.amm.mintA, lastPool.amm.tokenProgramA,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      me, lastPool.amm.vaultB, lastPool.amm.pool, lastPool.amm.mintB, lastPool.amm.tokenProgramB,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
  ];

  const liquidityAccounts = () => ({
    pool, mintA, mintB, lpMint, vaultA, vaultB,
    userA: myA, userB: myB, userLp: myLp,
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

  const claimAccounts = (creator: PublicKey) => ({
    pool, mintA, mintB, vaultA, vaultB,
    creatorA: ata(mintA, creator), creatorB: ata(mintB, creator),
    creator,
    payer: me,
    tokenProgramA: TOKEN_PROGRAM_ID,
    tokenProgramB: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  });

  const balance = async (account: PublicKey) =>
    BigInt((await connection.getTokenAccountBalance(account)).value.amount);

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
    const sig = await connection.requestAirdrop(stranger, LAMPORTS_PER_SOL);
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
    try {
      await swap.methods
        .createPool(0, bn(FIRST_B), bn(FIRST_A), bn(0))
        .accounts(newPoolAccounts({ mintA: mintB, mintB: mintA, userA: myB, userB: myA }))
        .preInstructions(vaultIxs())
        .rpc();
      assert.fail("an unsorted pair should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /MintsNotSorted|custom program error/i);
    }
  });

  it("refuses a fee above the 5% ceiling", async () => {
    try {
      await swap.methods
        .createPool(501, bn(FIRST_A), bn(FIRST_B), bn(0))
        .accounts(newPoolAccounts({ mintA, mintB, userA: myA, userB: myB }))
        .preInstructions(vaultIxs())
        .rpc();
      assert.fail("501 bps should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /CreatorFeeTooHigh|custom program error/i);
    }
  });

  it("refuses to record a creator who does not sign and deposit", async () => {
    // The fee payee is whoever opens the pool with their own first deposit. Naming
    // someone else (who never signed) would let anyone squat a pair's fee stream.
    try {
      await swap.methods
        .createPool(FEE_BPS, bn(FIRST_A), bn(FIRST_B), bn(0))
        .accounts(newPoolAccounts({ mintA, mintB, userA: myA, userB: myB, creator: stranger }))
        .preInstructions(vaultIxs())
        .rpc();
      assert.fail("a creator other than the signing depositor must be rejected");
    } catch (e: any) {
      assert.match(String(e), /CreatorMustSign/);
    }
  });

  it("refuses a Token-2022 mint with an extension other than metadata", async () => {
    // MintCloseAuthority stands in for the dangerous ones (transfer fee, permanent
    // delegate, hook...): anything but MetadataPointer/TokenMetadata is refused.
    const oddKp = Keypair.generate();
    const odd = oddKp.publicKey;
    const space = getMintLen([ExtensionType.MintCloseAuthority]);
    const lamports = await connection.getMinimumBalanceForRentExemption(space);
    const myOdd = getAssociatedTokenAddressSync(odd, me, false, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        SystemProgram.createAccount({
          fromPubkey: me, newAccountPubkey: odd, space, lamports, programId: TOKEN_2022_PROGRAM_ID,
        }),
        createInitializeMintCloseAuthorityInstruction(odd, me, TOKEN_2022_PROGRAM_ID),
        createInitializeMintInstruction(odd, DECIMALS, me, null, TOKEN_2022_PROGRAM_ID),
        createAssociatedTokenAccountIdempotentInstruction(
          me, myOdd, me, odd, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        )
      ),
      [oddKp]
    );

    const oddFirst = Buffer.compare(odd.toBuffer(), mintA.toBuffer()) < 0;
    const [x, y] = oddFirst ? [odd, mintA] : [mintA, odd];
    try {
      await swap.methods
        .createPool(0, bn(UNIT), bn(UNIT), bn(0))
        .accounts(
          newPoolAccounts({
            mintA: x,
            mintB: y,
            userA: oddFirst ? myOdd : myA,
            userB: oddFirst ? myA : myOdd,
            tokenProgramA: oddFirst ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID,
            tokenProgramB: oddFirst ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID,
          })
        )
        .preInstructions(vaultIxs())
        .rpc();
      assert.fail("a mint with a non-metadata extension must be refused");
    } catch (e: any) {
      assert.match(String(e), /MintExtensionNotAllowed/);
    }
  });

  it("refuses a first deposit that would mint less than the caller's minimum", async () => {
    try {
      await swap.methods
        .createPool(FEE_BPS, bn(FIRST_A), bn(FIRST_B), bn(FIRST_LP + 1n))
        .accounts(newPoolAccounts({ mintA, mintB, userA: myA, userB: myB }))
        .preInstructions(vaultIxs())
        .rpc();
      assert.fail("min_lp above what the deposit earns should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /SlippageExceeded/);
    }
  });

  it("opens a pool and makes its first deposit in one instruction, even with its vaults pre-created", async () => {
    // Anyone can create the pool PDA's ATAs ahead of time. A plain `init` would
    // then fail forever; the program must take them as they are.
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(
          stranger, vaultA, pool, mintA, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          stranger, vaultB, pool, mintB, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
        )
      ),
      [strangerKp]
    );
    assert.isNotNull(await connection.getAccountInfo(vaultA), "vault A exists before the pool does");
    assert.isNull(await connection.getAccountInfo(pool), "the pool itself does not exist yet");

    await swap.methods
      .createPool(FEE_BPS, bn(FIRST_A), bn(FIRST_B), bn(FIRST_LP))
      .accounts(newPoolAccounts({ mintA, mintB, userA: myA, userB: myB }))
      .preInstructions(vaultIxs())
        .rpc();

    const p = await swap.account.pool.fetch(pool);
    assert.equal(p.mintA.toBase58(), mintA.toBase58());
    assert.equal(p.mintB.toBase58(), mintB.toBase58());
    assert.equal(p.creator.toBase58(), me.toBase58(), "the creator is the signing first depositor");
    assert.equal(p.creatorFeeBps, FEE_BPS);
    // No pool is ever empty, so add_liquidity's EmptyPool guard has nothing to
    // catch and nobody can seed a fresh pool with dust to set its price.
    assert.isTrue(p.reserveA.gtn(0) && p.reserveB.gtn(0), "a pool is born with liquidity");
    assert.isTrue(p.lpSupply.gtn(MIN_LIQUIDITY), "and with LP supply above the locked minimum");
  });

  it("takes the first deposit as given and never mints the minimum", async () => {
    const p = await swap.account.pool.fetch(pool);
    assert.equal(p.reserveA.toString(), FIRST_A.toString(), "the first deposit sets the price, unscaled");
    assert.equal(p.reserveB.toString(), FIRST_B.toString());

    const expectedLp = 200_000n * BigInt(UNIT);
    assert.equal(FIRST_LP.toString(), expectedLp.toString(), "self-check of the isqrt mirror");
    assert.equal(p.lpSupply.toString(), expectedLp.toString());

    const supply = await connection.getTokenSupply(lpMint);
    assert.equal(supply.value.amount, (expectedLp - BigInt(MIN_LIQUIDITY)).toString(),
      "MIN_LIQUIDITY is counted in lp_supply but never minted, so no token can redeem it");
    const mine = await connection.getTokenAccountBalance(myLp);
    assert.equal(mine.value.amount, (expectedLp - BigInt(MIN_LIQUIDITY)).toString(),
      "the depositor gets the rest, and lp_supply covers both");
    await assertVaultInvariant("after first deposit");
  });

  it("cannot be opened a second time", async () => {
    try {
      await swap.methods
        .createPool(0, bn(UNIT), bn(UNIT), bn(0))
        .accounts(newPoolAccounts({ mintA, mintB, userA: myA, userB: myB }))
        .preInstructions(vaultIxs())
        .rpc();
      assert.fail("re-creating an existing pool must fail");
    } catch (e: any) {
      assert.match(String(e), /already in use|custom program error/i);
    }
    const p = await swap.account.pool.fetch(pool);
    assert.equal(p.creatorFeeBps, FEE_BPS, "the pool's terms are untouched");
  });

  it("scales a later deposit to the pool's ratio, so the price cannot move", async () => {
    const before = await swap.account.pool.fetch(pool);
    const priceBefore = Number(before.reserveB.toString()) / Number(before.reserveA.toString());
    const maxA = 50_000n * BigInt(UNIT);
    const maxB = 40_000n * BigInt(UNIT);

    const [rA, rB, s] = [big(before.reserveA), big(before.reserveB), big(before.lpSupply)];
    const fromA = mulDivFloor(maxA, s, rA);
    const fromB = mulDivFloor(maxB, s, rB);
    const lp = fromA < fromB ? fromA : fromB;
    const inA = mulDivCeil(lp, rA, s);
    const inB = mulDivCeil(lp, rB, s);
    const myLpBefore = await balance(myLp);

    await swap.methods
      .addLiquidity(bn(maxA), bn(maxB), bn(lp))
      .accounts(liquidityAccounts())
      .rpc();

    const after = await swap.account.pool.fetch(pool);
    const priceAfter = Number(after.reserveB.toString()) / Number(after.reserveA.toString());
    assert.approximately(priceAfter, priceBefore, priceBefore * 1e-6,
      "a deposit must not move the price");
    assert.equal((big(after.reserveA) - rA).toString(), inA.toString(), "side A takes exactly its share");
    assert.equal((big(after.reserveB) - rB).toString(), inB.toString(), "side B takes exactly its share");
    assert.isTrue(inA <= maxA, "side A respected its ceiling");
    assert.isTrue(inB <= maxB, "side B respected its ceiling");
    assert.equal((big(after.lpSupply) - s).toString(), lp.toString());
    assert.equal(((await balance(myLp)) - myLpBefore).toString(), lp.toString(),
      "a later depositor is minted all of their LP");
    await assertVaultInvariant("after second deposit");
  });

  it("swaps, taking the fee off the input and leaving it out of the reserves", async () => {
    const before = await swap.account.pool.fetch(pool);
    const amountIn = 10_000n * BigInt(UNIT);
    const expectedFee = feeOf(amountIn, FEE_BPS);
    const expectedLpFee = feeOf(amountIn, LP_FEE_BPS);
    // The creator's cut leaves; the LPs' cut stays in the vault but is withheld
    // from what the curve prices against, which is how it becomes their income.
    const netIn = amountIn - expectedFee;
    const pricedIn = netIn - expectedLpFee;
    const expectedOut = (pricedIn * big(before.reserveB)) / (big(before.reserveA) + pricedIn);

    const myBBefore = await balance(myB);
    await swap.methods
      .swap(bn(amountIn), bn(expectedOut), true)
      .accounts(swapAccounts())
      .rpc();
    const myBAfter = await balance(myB);

    assert.equal(
      (myBAfter - myBBefore).toString(),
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

  it("rounds fees up, so dust still pays them", async () => {
    // 1_001 base units at 300 bps is 30.03 -> 31 creator fee; at 30 bps 3.003 -> 4 LP fee.
    const before = await swap.account.pool.fetch(pool);
    const amountIn = 1_001n;
    const fee = feeOf(amountIn, FEE_BPS);
    assert.equal(fee.toString(), "31", "self-check of the fee mirror");
    const pricedIn = amountIn - fee - feeOf(amountIn, LP_FEE_BPS);
    const expectedOut = (pricedIn * big(before.reserveB)) / (big(before.reserveA) + pricedIn);

    await swap.methods.swap(bn(amountIn), bn(expectedOut), true).accounts(swapAccounts()).rpc();

    const after = await swap.account.pool.fetch(pool);
    assert.equal(after.creatorFeesA.sub(before.creatorFeesA).toString(), fee.toString());
    assert.equal(after.reserveA.sub(before.reserveA).toString(), (amountIn - fee).toString());
    assert.equal(before.reserveB.sub(after.reserveB).toString(), expectedOut.toString());
    await assertVaultInvariant("after a dust swap");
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
    const back = big(mid.reserveB) / 100n;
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
    const owedA = big(p.creatorFeesA);
    const owedB = big(p.creatorFeesB);
    // The creator is `me`, so the payout lands in my own ATAs: measure the change.
    const aBefore = await balance(myA);
    const bBefore = await balance(myB);

    await swap.methods
      .claimCreatorFees()
      .accounts(claimAccounts(me))
      .rpc();

    assert.equal(((await balance(myA)) - aBefore).toString(), owedA.toString(),
      "the creator should receive exactly what accrued on side A");
    assert.equal(((await balance(myB)) - bBefore).toString(), owedB.toString(),
      "and exactly what accrued on side B");

    const after = await swap.account.pool.fetch(pool);
    assert.equal(after.creatorFeesA.toString(), "0");
    assert.equal(after.creatorFeesB.toString(), "0");
    await assertVaultInvariant("after claim");
  });

  it("refuses a claim aimed at an account that is not the creator's", async () => {
    // Accrue something first, so the only thing that can stop this is the address check.
    await swap.methods.swap(bn(1_000 * UNIT), bn(1), true).accounts(swapAccounts()).rpc();
    const p = await swap.account.pool.fetch(pool);
    assert.isTrue(p.creatorFeesA.gtn(0));
    try {
      await swap.methods
        .claimCreatorFees()
        .accounts(claimAccounts(stranger))
        .rpc();
      assert.fail("a claim naming the wrong creator should have been rejected");
    } catch (e: any) {
      assert.match(String(e), /ConstraintAddress/);
    }
    const after = await swap.account.pool.fetch(pool);
    assert.equal(after.creatorFeesA.toString(), p.creatorFeesA.toString(), "nothing was paid out");
  });

  it("returns a proportional slice on withdrawal", async () => {
    const before = await swap.account.pool.fetch(pool);
    const burn = (await balance(myLp)) / 4n;

    const aBefore = await balance(myA);
    const bBefore = await balance(myB);

    await swap.methods
      .removeLiquidity(bn(burn), bn(0), bn(0))
      .accounts(liquidityAccounts())
      .rpc();

    const s = big(before.lpSupply);
    const expectA = mulDivFloor(burn, big(before.reserveA), s);
    const expectB = mulDivFloor(burn, big(before.reserveB), s);
    assert.equal(((await balance(myA)) - aBefore).toString(), expectA.toString());
    assert.equal(((await balance(myB)) - bBefore).toString(), expectB.toString());

    const after = await swap.account.pool.fetch(pool);
    assert.equal(after.lpSupply.toString(), (s - burn).toString());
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

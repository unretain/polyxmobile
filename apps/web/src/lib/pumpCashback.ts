/**
 * pump.fun cashback: the share of fees pump pays back to traders of cashback coins.
 *
 * It accrues per wallet in a `user_volume_accumulator` PDA (seeds: the literal
 * "user_volume_accumulator" + the wallet), separately on each program:
 *  - pump.fun (bonding curve): as SOL, the PDA's lamports above its rent.
 *  - PumpSwap (after migration): as WSOL, in that PDA's own WSOL token account.
 * `claim_cashback` on each pays it to the wallet. Layouts and discriminators are
 * from the IDLs both programs publish on-chain (read 2026-12-22).
 */
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { deriveKeypairFromMnemonic } from "./mobileWallet";
import { getConnection } from "./mobileSwap";
import { confirmByPolling, simulateOrThrow } from "./txErrors";

const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMP_AMM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
// sha256("global:claim_cashback")[..8], the same on both programs.
const CLAIM_CASHBACK = Buffer.from([37, 58, 35, 126, 190, 53, 228, 197]);

const pda = (seeds: Buffer[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
const accumulator = (user: PublicKey, program: PublicKey) =>
  pda([Buffer.from("user_volume_accumulator"), user.toBuffer()], program);
const eventAuthority = (program: PublicKey) => pda([Buffer.from("__event_authority")], program);
const wsolAta = (owner: PublicKey) =>
  getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);

export interface PumpCashback {
  /** Claimable on pump.fun's bonding curve, in SOL. */
  curveSol: number;
  /** Claimable on PumpSwap, in SOL (paid as WSOL, unwrapped on claim). */
  ammSol: number;
  totalSol: number;
}

export async function getPumpCashback(owner: string, connection: Connection = getConnection()): Promise<PumpCashback> {
  const user = new PublicKey(owner);
  const curveAcc = accumulator(user, PUMP);
  const ammWsol = wsolAta(accumulator(user, PUMP_AMM));
  const [curveInfo, ammInfo] = await connection.getMultipleAccountsInfo([curveAcc, ammWsol]);
  let curveLamports = 0;
  if (curveInfo && curveInfo.owner.equals(PUMP)) {
    const rent = await connection.getMinimumBalanceForRentExemption(curveInfo.data.length);
    curveLamports = Math.max(0, curveInfo.lamports - rent);
  }
  // SPL token account: amount (u64) at byte 64.
  const ammLamports = ammInfo && ammInfo.data.length >= 72 ? Number(ammInfo.data.readBigUInt64LE(64)) : 0;
  const curveSol = curveLamports / 1e9;
  const ammSol = ammLamports / 1e9;
  return { curveSol, ammSol, totalSol: curveSol + ammSol };
}

/** Claim every pump.fun cashback this wallet has, in one transaction, as SOL. */
export async function claimPumpCashback(mnemonic: string): Promise<{ signature: string; amountSol: number }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = getConnection();
    const user = wallet.publicKey;
    const owed = await getPumpCashback(user.toBase58(), connection);
    if (owed.totalSol <= 0) throw new Error("No cashback to claim.");

    const tx = new Transaction();
    if (owed.curveSol > 0) {
      tx.add(new TransactionInstruction({
        programId: PUMP,
        keys: [
          { pubkey: user, isSigner: false, isWritable: true },
          { pubkey: accumulator(user, PUMP), isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: eventAuthority(PUMP), isSigner: false, isWritable: false },
          { pubkey: PUMP, isSigner: false, isWritable: false },
        ],
        data: CLAIM_CASHBACK,
      }));
    }
    if (owed.ammSol > 0) {
      const userWsol = wsolAta(user);
      const acc = accumulator(user, PUMP_AMM);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(user, userWsol, user, NATIVE_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID));
      tx.add(new TransactionInstruction({
        programId: PUMP_AMM,
        keys: [
          { pubkey: user, isSigner: false, isWritable: true },
          { pubkey: acc, isSigner: false, isWritable: true },
          { pubkey: NATIVE_MINT, isSigner: false, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: wsolAta(acc), isSigner: false, isWritable: true },
          { pubkey: userWsol, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: eventAuthority(PUMP_AMM), isSigner: false, isWritable: false },
          { pubkey: PUMP_AMM, isSigner: false, isWritable: false },
        ],
        data: CLAIM_CASHBACK,
      }));
      // Unwrap, so the claim lands as plain SOL. This also unwraps any WSOL the
      // wallet already had, which in this app is only ever swap leftovers.
      tx.add(createCloseAccountInstruction(userWsol, user, user, [], TOKEN_PROGRAM_ID));
    }

    tx.feePayer = user;
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.sign(wallet);
    await simulateOrThrow(connection, tx);
    const signature = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
    await confirmByPolling(connection, signature, lastValidBlockHeight);
    return { signature, amountSol: owed.totalSol };
  } finally {
    secretKey.fill(0);
  }
}

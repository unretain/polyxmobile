/**
 * Token-account rent recovery.
 *
 * Every SPL token you've ever held keeps a token account alive at ~0.00204 SOL
 * of rent. Selling to zero doesn't close the account, the rent just sits
 * there. These helpers find empty token accounts and close them (client-signed,
 * rent returns to the wallet):
 *  - the Portfolio banner batches all of them behind a Claim button
 *  - sells auto-close the account they just emptied (see mobileSwap)
 */
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import {
  createCloseAccountInstruction, getAssociatedTokenAddressSync,
  ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { deriveKeypairFromMnemonic } from "./mobileWallet";
import { confirmByPolling, simulateOrThrow } from "./txErrors";

const RPC_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://solana-rpc.publicnode.com";

export const RENT_PER_ACCOUNT_SOL = 0.00203928;
const MAX_CLOSES_PER_TX = 16;

function conn(): Connection {
  return new Connection(RPC_URL, "confirmed");
}

export interface ReclaimableRent {
  /** Empty token-account addresses (base58). */
  accounts: string[];
  /** The token program that owns each account, same order. */
  programs: string[];
  /** Total SOL locked in them. */
  sol: number;
}

/**
 * Find this wallet's closable token accounts, under BOTH token programs. Read-only.
 * The scan runs on our server (/api/trading/rent): listing a wallet's token
 * accounts is an indexed call the free client RPCs refuse. pump.fun and Polyx mint
 * every coin under Token-2022, which the old original-program-only scan missed.
 */
export async function getReclaimableRent(owner: string): Promise<ReclaimableRent> {
  const res = await fetch(`/api/trading/rent?address=${owner}`, { cache: "no-store" });
  const j = await res.json();
  if (!res.ok) throw new Error(j?.error || "Could not read token accounts");
  return { accounts: j.accounts || [], programs: j.programs || [], sol: Number(j.sol) || 0 };
}

/** Close every empty token account; rent lands back in the wallet. */
export async function claimRent(mnemonic: string): Promise<{ closed: number; sol: number; signature: string | null }> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const keypair = Keypair.fromSecretKey(secretKey);
  const owner = keypair.publicKey;
  try {
    const { accounts, programs, sol } = await getReclaimableRent(owner.toBase58());
    if (accounts.length === 0) return { closed: 0, sol: 0, signature: null };

    const connection = conn();
    let lastSig: string | null = null;
    let closed = 0;
    for (let i = 0; i < accounts.length; i += MAX_CLOSES_PER_TX) {
      const tx = new Transaction();
      for (let j = i; j < Math.min(i + MAX_CLOSES_PER_TX, accounts.length); j++) {
        // The close must go to the program that owns the account.
        tx.add(createCloseAccountInstruction(new PublicKey(accounts[j]), owner, owner, [], new PublicKey(programs[j])));
      }
      tx.feePayer = owner;
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.sign(keypair);
      await simulateOrThrow(connection, tx);
      lastSig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
      await confirmByPolling(connection, lastSig, lastValidBlockHeight);
      closed += tx.instructions.length;
    }
    return { closed, sol, signature: lastSig };
  } finally {
    secretKey.fill(0);
  }
}

/**
 * Best-effort: after a sell, close that mint's token account if it's now empty.
 * Never throws, the sell already succeeded; this is housekeeping.
 */
export async function closeTokenAccountIfEmpty(mnemonic: string, mint: string): Promise<boolean> {
  try {
    const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
    const keypair = Keypair.fromSecretKey(secretKey);
    const owner = keypair.publicKey;
    const connection = conn();
    // The swap used the wallet's associated token account, whose address is derived,
    // so a plain account read finds it; listing token accounts by owner is an
    // indexed call the free RPCs refuse. Checked under both programs, and the close
    // goes to the one that owns it: every pump.fun coin is Token-2022, and a close
    // sent to the original program used to fail (silently) on all of them.
    const mintPk = new PublicKey(mint);
    const candidates = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((p) =>
      getAssociatedTokenAddressSync(mintPk, owner, false, p, ASSOCIATED_TOKEN_PROGRAM_ID));
    const infos = await connection.getMultipleAccountsInfo(candidates);
    const tx = new Transaction();
    infos.forEach((info, i) => {
      if (!info || info.data.length < 109) return;
      if (!info.owner.equals(TOKEN_PROGRAM_ID) && !info.owner.equals(TOKEN_2022_PROGRAM_ID)) return;
      const amount = info.data.readBigUInt64LE(64);
      const frozen = info.data[108] === 2; // AccountState::Frozen
      if (amount === BigInt(0) && !frozen) tx.add(createCloseAccountInstruction(candidates[i], owner, owner, [], info.owner));
    });
    if (tx.instructions.length === 0) { secretKey.fill(0); return false; }
    tx.feePayer = owner;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    tx.sign(keypair);
    await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 2 });
    secretKey.fill(0);
    return true;
  } catch {
    return false;
  }
}

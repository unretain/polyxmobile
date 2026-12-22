import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
  getExtensionData,
  unpackMint,
} from "@solana/spl-token";
import { deriveKeypairFromMnemonic } from "./mobileWallet";
import { LAUNCHPAD_PROGRAM_ID, LAUNCHPAD_RPC, curvePda } from "./polyxLaunchpad";
import { POLYX_SWAP_PROGRAM_ID, WSOL_MINT, decodePool, poolPda, type PoolState } from "./polyxSwap";
import { confirmByPolling, simulateOrThrow } from "./txErrors";

// Anchor discriminators, sha256("global:<ix>")[..8]. Kept local so this file never
// has to touch polyxLaunchpad.ts / polyxSwap.ts, which do not export their tables.
const DISC_CLAIM_CURVE_FEES = Buffer.from([67, 48, 233, 11, 25, 119, 172, 15]);
const DISC_CLAIM_CREATOR_FEES = Buffer.from([0, 23, 125, 234, 156, 118, 134, 89]);

const CURVE_LEN = 133;
const CREATOR_OFFSET = 40;
const MAX_TX_BYTES = 1232;

export interface LaunchedCoin {
  mint: string;
  name: string | null;
  symbol: string | null;
  image: string | null;
  graduated: boolean;
  /** Lamports sitting on the bonding curve for the creator. */
  curveFees: bigint;
  /** Lamports (wSOL side) owed to the creator by the coin's AMM pool. */
  poolSolFees: bigint;
  /** Coin-side units owed to the creator by the AMM pool. */
  poolTokenFees: bigint;
  decimals: number;
  pool: PoolState | null;
  /** Token program that owns the coin's mint. */
  tokenProgram: string;
}

export const claimableSol = (c: LaunchedCoin) => Number(c.curveFees + c.poolSolFees) / 1e9;
export const hasClaimable = (c: LaunchedCoin) =>
  c.curveFees > BigInt(0) || c.poolSolFees > BigInt(0) || c.poolTokenFees > BigInt(0);

function conn(): Connection {
  return new Connection(LAUNCHPAD_RPC, "confirmed");
}

const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const sg = (pubkey: PublicKey) => ({ pubkey, isSigner: true, isWritable: true });

// ---- token metadata (Token-2022 metadata extension on the mint) ----

interface MintMeta { name: string; symbol: string; uri: string }

function decodeTokenMetadata(data: Buffer): MintMeta | null {
  try {
    let o = 64; // update_authority(32) + mint(32)
    const str = () => {
      const len = data.readUInt32LE(o); o += 4;
      const s = data.subarray(o, o + len).toString("utf8"); o += len;
      return s;
    };
    const name = str();
    const symbol = str();
    const uri = str();
    return { name, symbol, uri };
  } catch {
    return null;
  }
}

const imageCache = new Map<string, Promise<string | null>>();

function imageFromUri(uri: string): Promise<string | null> {
  if (!uri) return Promise.resolve(null);
  let p = imageCache.get(uri);
  if (!p) {
    p = (async () => {
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 6000);
        const r = await fetch(uri, { signal: ctl.signal });
        clearTimeout(t);
        if (!r.ok) return null;
        const j = await r.json();
        return typeof j?.image === "string" && j.image ? j.image : null;
      } catch {
        return null;
      }
    })();
    imageCache.set(uri, p);
    // A failed fetch should be retried on the next refresh rather than cached forever.
    p.then((v) => { if (!v) imageCache.delete(uri); });
  }
  return p;
}

async function getMany(connection: Connection, keys: PublicKey[]) {
  const out: (Awaited<ReturnType<Connection["getAccountInfo"]>>)[] = [];
  // 10 per call: public RPCs such as publicnode refuse larger batches.
  for (let i = 0; i < keys.length; i += 10) {
    out.push(...(await connection.getMultipleAccountsInfo(keys.slice(i, i + 10))));
  }
  return out;
}

// ---- discovery ----

/**
 * This wallet's bonding curves. The API feed lists the mints it saw this wallet
 * launch, and each curve is then read directly and its creator checked on chain.
 * Finding them by scanning the program (getProgramAccounts) is the fallback only:
 * the free RPCs refuse that call, which left this tab always empty.
 */
async function findCurves(connection: Connection, owner: string): Promise<readonly { account: { data: Buffer } }[]> {
  try {
    const r = await fetch(`/api/pulse/polyx-launches/${owner}`, { cache: "no-store" });
    if (r.ok) {
      const mints: string[] = (await r.json())?.data || [];
      if (!mints.length) return [];
      const ownerPk = new PublicKey(owner);
      const infos = await getMany(connection, mints.map((m) => curvePda(new PublicKey(m))));
      return infos
        .filter((i): i is NonNullable<typeof i> =>
          !!i && i.owner.equals(LAUNCHPAD_PROGRAM_ID) && i.data.length === CURVE_LEN &&
          new PublicKey(i.data.subarray(CREATOR_OFFSET, CREATOR_OFFSET + 32)).equals(ownerPk))
        .map((i) => ({ account: { data: i.data } }));
    }
  } catch {
    /* fall through to the program scan */
  }
  return connection.getProgramAccounts(LAUNCHPAD_PROGRAM_ID, {
    filters: [
      { dataSize: CURVE_LEN },
      { memcmp: { offset: CREATOR_OFFSET, bytes: new PublicKey(owner).toBase58() } },
    ],
  });
}

export async function getLaunchedCoins(owner: string): Promise<LaunchedCoin[]> {
  const connection = conn();
  const curves = await findCurves(connection, owner);

  const decoded = curves.map(({ account }) => {
    const d = account.data;
    return {
      mint: new PublicKey(d.subarray(8, 40)),
      complete: d[112] === 1,
      accrued: d.readBigUInt64LE(125),
    };
  });
  if (!decoded.length) return [];

  const mintInfos = await getMany(connection, decoded.map((c) => c.mint));
  const graduated = decoded.filter((c) => c.complete);
  const poolKeys = graduated.map((c) => poolPda(c.mint, WSOL_MINT));
  const poolInfos = poolKeys.length ? await getMany(connection, poolKeys) : [];
  const pools = new Map<string, PoolState>();
  graduated.forEach((c, i) => {
    const info = poolInfos[i];
    const p = info && decodePool(poolKeys[i], info.data);
    if (p) pools.set(c.mint.toBase58(), p);
  });

  const coins = await Promise.all(
    decoded.map(async (c, i): Promise<LaunchedCoin> => {
      const mint = c.mint.toBase58();
      const info = mintInfos[i];
      let meta: MintMeta | null = null;
      let decimals = 6;
      const tokenProgram = info?.owner ?? TOKEN_2022_PROGRAM_ID;
      if (info) {
        try {
          const m = unpackMint(c.mint, info, info.owner);
          decimals = m.decimals;
          const ext = getExtensionData(ExtensionType.TokenMetadata, m.tlvData);
          if (ext) meta = decodeTokenMetadata(Buffer.from(ext));
        } catch {
          /* show the mint address instead */
        }
      }
      const pool = pools.get(mint) ?? null;
      const coinIsA = pool ? pool.mintA === mint : true;
      return {
        mint,
        name: meta?.name || null,
        symbol: meta?.symbol || null,
        image: meta ? await imageFromUri(meta.uri) : null,
        graduated: c.complete,
        curveFees: c.accrued,
        poolSolFees: pool ? (coinIsA ? pool.creatorFeesB : pool.creatorFeesA) : BigInt(0),
        poolTokenFees: pool ? (coinIsA ? pool.creatorFeesA : pool.creatorFeesB) : BigInt(0),
        decimals,
        pool,
        tokenProgram: tokenProgram.toBase58(),
      };
    })
  );

  // Most to claim first, then graduated, then by mint for a stable order.
  return coins.sort((a, b) => {
    const d = claimableSol(b) - claimableSol(a);
    if (d !== 0) return d;
    if (a.graduated !== b.graduated) return a.graduated ? -1 : 1;
    return a.mint.localeCompare(b.mint);
  });
}

// ---- claim all ----

function curveClaimIx(mint: PublicKey, creator: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: LAUNCHPAD_PROGRAM_ID,
    keys: [rw(curvePda(mint)), sg(creator)],
    data: DISC_CLAIM_CURVE_FEES,
  });
}

/** claim_creator_fees, account order per `ClaimFees` in the program. */
function poolClaimIx(coin: LaunchedCoin, creator: PublicKey): TransactionInstruction {
  const pool = coin.pool!;
  const mintA = new PublicKey(pool.mintA);
  const mintB = new PublicKey(pool.mintB);
  const coinProgram = new PublicKey(coin.tokenProgram);
  const programOf = (m: PublicKey) => (m.equals(WSOL_MINT) ? TOKEN_PROGRAM_ID : coinProgram);
  const programA = programOf(mintA);
  const programB = programOf(mintB);
  const ata = (m: PublicKey, p: PublicKey) =>
    getAssociatedTokenAddressSync(m, creator, false, p, ASSOCIATED_TOKEN_PROGRAM_ID);
  return new TransactionInstruction({
    programId: POLYX_SWAP_PROGRAM_ID,
    keys: [
      rw(new PublicKey(pool.address)),
      ro(mintA),
      ro(mintB),
      rw(new PublicKey(pool.vaultA)),
      rw(new PublicKey(pool.vaultB)),
      rw(ata(mintA, programA)),
      rw(ata(mintB, programB)),
      ro(creator),
      sg(creator),
      ro(programA),
      ro(programB),
      ro(ASSOCIATED_TOKEN_PROGRAM_ID),
      ro(SystemProgram.programId),
    ],
    data: DISC_CLAIM_CREATOR_FEES,
  });
}

function txSize(ixs: TransactionInstruction[], payer: PublicKey): number {
  const tx = new Transaction();
  tx.feePayer = payer;
  tx.recentBlockhash = PublicKey.default.toBase58();
  tx.add(...ixs);
  try {
    // One signer (the creator): 1-byte count + 64-byte signature.
    return tx.serializeMessage().length + 1 + 64;
  } catch {
    return Infinity;
  }
}

/**
 * Pack every pending claim into as few transactions as fit. Pool claims are placed
 * first (they are the bulky ones), curve claims fill the space left over. Any
 * transaction holding a pool claim ends by closing the creator's wSOL account to
 * unwrap the SOL side, unless that account already held wSOL before the claim.
 */
export function packClaims(
  coins: LaunchedCoin[], creator: PublicKey, closeWsol: boolean
): TransactionInstruction[][] {
  const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT, creator, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
  const closeIx = createCloseAccountInstruction(wsolAta, creator, creator, [], TOKEN_PROGRAM_ID);

  const items: { ix: TransactionInstruction; pool: boolean }[] = [];
  for (const c of coins) {
    if (c.pool && (c.poolSolFees > BigInt(0) || c.poolTokenFees > BigInt(0))) {
      items.push({ ix: poolClaimIx(c, creator), pool: true });
    }
  }
  for (const c of coins) {
    if (c.curveFees > BigInt(0)) items.push({ ix: curveClaimIx(new PublicKey(c.mint), creator), pool: false });
  }

  const finish = (ixs: TransactionInstruction[], hasPool: boolean) =>
    hasPool && closeWsol ? [...ixs, closeIx] : ixs;

  // First-fit, biggest items first: each claim goes into the first transaction it fits.
  const bins: { ixs: TransactionInstruction[]; pool: boolean }[] = [];
  for (const it of items) {
    const bin = bins.find(
      (b) => txSize(finish([...b.ixs, it.ix], b.pool || it.pool), creator) <= MAX_TX_BYTES
    );
    if (bin) {
      bin.ixs.push(it.ix);
      bin.pool = bin.pool || it.pool;
    } else {
      bins.push({ ixs: [it.ix], pool: it.pool });
    }
  }
  return bins.map((b) => finish(b.ixs, b.pool));
}

export interface ClaimAllResult {
  signatures: string[];
  claimedSol: number;
}

export async function claimAll(mnemonic: string, coins: LaunchedCoin[]): Promise<ClaimAllResult> {
  const { secretKey } = deriveKeypairFromMnemonic(mnemonic);
  const wallet = Keypair.fromSecretKey(secretKey);
  try {
    const connection = conn();
    const creator = wallet.publicKey;
    const pending = coins.filter(hasClaimable);
    if (!pending.length) throw new Error("Nothing to claim");

    // Leave a wSOL balance the user already had alone; only unwrap what the claim created.
    let closeWsol = true;
    if (pending.some((c) => c.pool && (c.poolSolFees > BigInt(0) || c.poolTokenFees > BigInt(0)))) {
      const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT, creator, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
      const info = await connection.getAccountInfo(wsolAta);
      if (info && info.data.length >= 72 && info.data.readBigUInt64LE(64) > BigInt(0)) closeWsol = false;
    }

    const batches = packClaims(pending, creator, closeWsol);
    const signatures: string[] = [];
    for (const ixs of batches) {
      const tx = new Transaction().add(...ixs);
      tx.feePayer = creator;
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.sign(wallet);
      await simulateOrThrow(connection, tx);
      const sig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
      await confirmByPolling(connection, sig, lastValidBlockHeight);
      signatures.push(sig);
    }
    return { signatures, claimedSol: pending.reduce((s, c) => s + claimableSol(c), 0) };
  } finally {
    secretKey.fill(0);
  }
}

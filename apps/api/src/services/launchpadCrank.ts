import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";

const LAUNCHPAD_PROGRAM_ID = new PublicKey(
  process.env.POLYX_LAUNCHPAD_PROGRAM || "CCkwT5o6ieiyxuJvMJNtmrVe1tBwKU7sK47QLCnfTgL4"
);
const SWAP_PROGRAM_ID = new PublicKey(
  process.env.POLYX_SWAP_PROGRAM || "95FPuPeiECjEgNNPpix3gf6Q6FyBesidGm9yos7szFA"
);
const RPC_URL = process.env.POLYX_LAUNCHPAD_RPC || "https://api.devnet.solana.com";

const INTERVAL_MS = Number(process.env.POLYX_CRANK_INTERVAL_MS || 60_000);

const DISC = {
  prepareMigration: Buffer.from([59, 118, 102, 18, 9, 133, 23, 172]),
  openPool: Buffer.from([96, 215, 110, 61, 1, 246, 205, 228]),
  seedPool: Buffer.from([111, 214, 148, 46, 108, 2, 217, 18]),
};

const CURVE_LEN = 125;
const OFF_MINT = 8;
const OFF_CREATOR = 40;
const OFF_REAL_SOL = 96;
const OFF_COMPLETE = 112;
const OFF_PREPARED = 115;

const POOL_RESERVE_A = 168;
const POOL_RESERVE_B = 176;
const POOL_LEN = 245;

interface Curve {
  address: PublicKey;
  mint: PublicKey;
  creator: PublicKey;
  realSolReserves: bigint;
  prepared: boolean;
}

function decodeCurve(address: PublicKey, data: Buffer): Curve | null {
  if (data.length < CURVE_LEN) return null;
  return {
    address,
    mint: new PublicKey(data.subarray(OFF_MINT, OFF_MINT + 32)),
    creator: new PublicKey(data.subarray(OFF_CREATOR, OFF_CREATOR + 32)),
    realSolReserves: data.readBigUInt64LE(OFF_REAL_SOL),
    prepared: data[OFF_PREPARED] === 1,
  };
}

function loadSigner(): Keypair | null {
  const raw = (process.env.POLYX_CRANK_SECRET_KEY || "").trim();
  if (!raw) return null;
  try {
    const bytes = raw.startsWith("[")
      ? Uint8Array.from(JSON.parse(raw))
      : bs58.decode(raw);
    return Keypair.fromSecretKey(bytes);
  } catch (e) {
    console.error("[crank] POLYX_CRANK_SECRET_KEY is not a valid keypair:", (e as Error).message);
    return null;
  }
}

const sortMints = (x: PublicKey, y: PublicKey): [PublicKey, PublicKey] =>
  Buffer.compare(x.toBuffer(), y.toBuffer()) < 0 ? [x, y] : [y, x];

const ata = (mint: PublicKey, owner: PublicKey, program: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner, true, program, ASSOCIATED_TOKEN_PROGRAM_ID);

const swapPda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, SWAP_PROGRAM_ID)[0];

function pairKeys(coin: PublicKey) {
  const [mintA, mintB] = sortMints(coin, NATIVE_MINT);
  const programOf = (m: PublicKey) => (m.equals(NATIVE_MINT) ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID);
  const pool = swapPda([Buffer.from("pool"), mintA.toBuffer(), mintB.toBuffer()]);
  const lpMint = swapPda([Buffer.from("lp"), pool.toBuffer()]);
  return {
    mintA,
    mintB,
    coinIsA: mintA.equals(coin),
    programA: programOf(mintA),
    programB: programOf(mintB),
    pool,
    lpMint,
    vaultA: ata(mintA, pool, programOf(mintA)),
    vaultB: ata(mintB, pool, programOf(mintB)),
    poolLpLocked: ata(lpMint, pool, TOKEN_PROGRAM_ID),
  };
}

type Keys = ReturnType<typeof pairKeys>;

const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const signer = (pubkey: PublicKey) => ({ pubkey, isSigner: true, isWritable: true });

// These two mirror the SwapPool and SwapTokenPrograms composites in the program:
// keep them in step with those structs, not with the instruction handlers.
const poolMetas = (k: Keys) => [rw(k.pool), ro(k.mintA), ro(k.mintB), rw(k.lpMint), rw(k.vaultA), rw(k.vaultB)];
const tpMetas = (k: Keys) => [ro(k.programA), ro(k.programB), ro(TOKEN_PROGRAM_ID)];
const tailMetas = [ro(ASSOCIATED_TOKEN_PROGRAM_ID), ro(SystemProgram.programId), ro(SWAP_PROGRAM_ID)];

function prepareMigrationIx(curve: Curve, payer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: LAUNCHPAD_PROGRAM_ID,
    keys: [
      rw(curve.address),
      ro(NATIVE_MINT),
      rw(ata(NATIVE_MINT, curve.address, TOKEN_PROGRAM_ID)),
      signer(payer),
      ro(TOKEN_PROGRAM_ID),
      ro(ASSOCIATED_TOKEN_PROGRAM_ID),
      ro(SystemProgram.programId),
    ],
    data: DISC.prepareMigration,
  });
}

function openPoolIx(curve: Curve, payer: PublicKey, k: Keys): TransactionInstruction {
  return new TransactionInstruction({
    programId: LAUNCHPAD_PROGRAM_ID,
    keys: [
      ro(curve.address),
      ...poolMetas(k),
      ro(curve.creator),
      signer(payer),
      ...tpMetas(k),
      ...tailMetas,
    ],
    data: DISC.openPool,
  });
}

function seedPoolIx(curve: Curve, payer: PublicKey, k: Keys): TransactionInstruction {
  const curveVault = ata(curve.mint, curve.address, TOKEN_2022_PROGRAM_ID);
  const curveWsol = ata(NATIVE_MINT, curve.address, TOKEN_PROGRAM_ID);
  return new TransactionInstruction({
    programId: LAUNCHPAD_PROGRAM_ID,
    keys: [
      rw(curve.address),
      ro(curve.mint),
      rw(curveVault),
      ro(NATIVE_MINT),
      rw(curveWsol),
      ...poolMetas(k),
      rw(k.coinIsA ? curveVault : curveWsol),
      rw(k.coinIsA ? curveWsol : curveVault),
      rw(ata(k.lpMint, curve.address, TOKEN_PROGRAM_ID)),
      rw(k.poolLpLocked),
      signer(payer),
      ro(TOKEN_2022_PROGRAM_ID),
      ro(TOKEN_PROGRAM_ID),
      ...tpMetas(k),
      ...tailMetas,
    ],
    data: DISC.seedPool,
  });
}

async function findGraduated(connection: Connection): Promise<Curve[]> {
  const accounts = await connection.getProgramAccounts(LAUNCHPAD_PROGRAM_ID, {
    filters: [
      { dataSize: CURVE_LEN },
      { memcmp: { offset: OFF_COMPLETE, bytes: bs58.encode(Buffer.from([1])) } },
    ],
  });
  return accounts
    .map(({ pubkey, account }) => decodeCurve(pubkey, account.data as Buffer))
    .filter((c): c is Curve => c !== null);
}

async function send(connection: Connection, payer: Keypair, ...ixs: TransactionInstruction[]) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(payer);
  const sig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  await connection.confirmTransaction(sig, "confirmed");
  return sig;
}

/**
 * Graduate in a single transaction so a coin is never left `complete` with no
 * pool to trade on. The three instructions are permissionless, so this is also
 * what a third party would send; if it will not fit or will not land, advance()
 * still walks the same steps one at a time and picks up wherever it stopped.
 */
async function graduate(connection: Connection, payer: Keypair, curve: Curve): Promise<string | null> {
  const mint = curve.mint.toBase58();
  const k = pairKeys(curve.mint);

  const fresh = !curve.prepared && curve.realSolReserves > BigInt(0);
  if (fresh && !(await connection.getAccountInfo(k.pool))) {
    try {
      const sig = await send(
        connection,
        payer,
        // Creating a pool, three ATAs, an LP mint and seeding both sides does not
        // fit the 200k default.
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        prepareMigrationIx(curve, payer.publicKey),
        openPoolIx(curve, payer.publicKey, k),
        seedPoolIx(curve, payer.publicKey, k)
      );
      return `graduated ${mint} atomically, ${Number(curve.realSolReserves) / 1e9} SOL (${sig})`;
    } catch (e) {
      console.warn(`[crank] ${mint} did not graduate in one transaction, stepping instead:`, (e as Error).message);
    }
  }
  return advance(connection, payer, curve);
}

async function advance(connection: Connection, payer: Keypair, curve: Curve): Promise<string | null> {
  const mint = curve.mint.toBase58();

  if (!curve.prepared) {
    if (curve.realSolReserves === BigInt(0)) {
      return null;
    }
    const sig = await send(connection, payer, prepareMigrationIx(curve, payer.publicKey));
    return `wrapped ${Number(curve.realSolReserves) / 1e9} SOL for ${mint} (${sig})`;
  }

  const k = pairKeys(curve.mint);
  const poolInfo = await connection.getAccountInfo(k.pool);

  if (!poolInfo) {
    const sig = await send(connection, payer, openPoolIx(curve, payer.publicKey, k));
    return `opened pool ${k.pool.toBase58()} for ${mint} (${sig})`;
  }

  const data = poolInfo.data as Buffer;
  if (data.length < POOL_LEN) {
    console.error(`[crank] pool ${k.pool.toBase58()} is ${data.length} bytes, expected ${POOL_LEN}`);
    return null;
  }
  const seeded = data.readBigUInt64LE(POOL_RESERVE_A) > BigInt(0) &&
    data.readBigUInt64LE(POOL_RESERVE_B) > BigInt(0);
  if (!seeded) {
    const sig = await send(connection, payer, seedPoolIx(curve, payer.publicKey, k));
    return `seeded pool for ${mint} (${sig})`;
  }

  return null;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    const payer = loadSigner();
    if (!payer) return;
    const connection = new Connection(RPC_URL, "confirmed");
    const curves = await findGraduated(connection);
    for (const curve of curves) {
      try {
        const did = await graduate(connection, payer, curve);
        if (did) console.log(`[crank] ${did}`);
      } catch (e) {
        console.error(`[crank] ${curve.mint.toBase58()} failed:`, (e as Error).message);
      }
    }
  } catch (e) {
    console.error("[crank] pass failed:", (e as Error).message);
  } finally {
    running = false;
  }
}

export function startLaunchpadCrank() {
  if (process.env.POLYX_CRANK_ENABLED !== "true") return;
  if (!loadSigner()) {
    console.warn("[crank] POLYX_CRANK_ENABLED is set but POLYX_CRANK_SECRET_KEY is missing; not starting");
    return;
  }
  if (timer) return;
  console.log(`⚙️  Launchpad graduation crank every ${INTERVAL_MS / 1000}s on ${RPC_URL}`);
  void tick();
  timer = setInterval(tick, INTERVAL_MS);
}

export function stopLaunchpadCrank() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/**
 * A wallet's realized PnL rebuilt from its own on-chain transactions, through the
 * RPC pool.
 *
 * A KOL wallet is referenced by thousands of transactions a month and ~90% are
 * other people's (dust spam, airdrops), so a cold 30-day build means reading every
 * one. That runs in the background, newest first, and the route serves whatever
 * is ready: the chart fills in backwards while it loads instead of waiting.
 * Once built, a refresh only reads signatures newer than the last one seen.
 *
 * Each transaction is read as the WALLET'S balance changes: SOL (+wSOL) and the
 * token amounts it owns. A fill is one token one way and SOL the other: in = buy,
 * out = sell. The SOL change includes the network fee, so PnL is net of it.
 * Realized profit uses an average-cost book; a sell of a position bought before
 * the window has no known cost and is skipped.
 */
import { rpcCall } from "@/lib/rpcPool";

const WSOL = "So11111111111111111111111111111111111111112";
const STABLES = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);
const DAYS = 30;
const REFRESH_MS = 2 * 60_000;
const MAX_WALLETS = 300;
const MAX_BUILDS = 2; // cold builds at once, so one busy sheet can't starve the pool

type Fill = { t: number; mint: string; buy: boolean; sol: number; tok: number };
type Day = { day: string; pnlSol: number; buys: number; sells: number; volumeSol: number };
export type WalletPnl = { since: number | null; trades: number; points: { t: number; pnl: number }[]; days: Day[]; partial: boolean };

type State = {
  seen: Set<string>;
  fills: Fill[];
  newest: string | null; // newest signature processed
  complete: boolean;
  running: boolean;
  lastSync: number;
  touched: number;
};

const wallets = new Map<string, State>();
let builds = 0;
const queue: (() => void)[] = [];

async function slot(): Promise<() => void> {
  if (builds >= MAX_BUILDS) await new Promise<void>((r) => queue.push(r));
  builds++;
  return () => { builds--; queue.shift()?.(); };
}

type Sig = { signature: string; blockTime: number | null; err: unknown };

/** Signatures newer than `until` (exclusive), back to the window's start. */
async function signatures(wallet: string, until: string | null, cutoff: number): Promise<Sig[]> {
  const out: Sig[] = [];
  let before: string | undefined;
  for (let page = 0; page < 60; page++) {
    const opts: Record<string, unknown> = { limit: 1000 };
    if (before) opts.before = before;
    if (until) opts.until = until;
    const rows = await rpcCall<Sig[]>("getSignaturesForAddress", [wallet, opts]);
    if (!rows?.length) break;
    out.push(...rows);
    const last = rows[rows.length - 1];
    before = last.signature;
    if ((last.blockTime ?? 0) < cutoff || rows.length < 1000) break;
  }
  return out;
}

function readFill(tx: any, wallet: string): Fill | null {
  if (!tx?.meta || tx.meta.err) return null;
  const keys: string[] = (tx.transaction?.message?.accountKeys || []).map((k: any) => (typeof k === "string" ? k : k?.pubkey));
  const i = keys.indexOf(wallet);
  let sol = i >= 0 ? ((tx.meta.postBalances?.[i] ?? 0) - (tx.meta.preBalances?.[i] ?? 0)) / 1e9 : 0;
  const toks: Record<string, number> = {};
  const add = (rows: any[] | undefined, sign: number) => {
    for (const b of rows || []) {
      if (b.owner !== wallet) continue;
      const v = Number(b.uiTokenAmount?.amount) / 10 ** Number(b.uiTokenAmount?.decimals || 0);
      if (!Number.isFinite(v)) continue;
      if (b.mint === WSOL) sol += sign * v;
      else if (!STABLES.has(b.mint)) toks[b.mint] = (toks[b.mint] || 0) + sign * v;
    }
  };
  add(tx.meta.postTokenBalances, 1);
  add(tx.meta.preTokenBalances, -1);
  const moved = Object.entries(toks).filter(([, v]) => Math.abs(v) > 0);
  if (moved.length !== 1) return null;
  const [mint, tok] = moved[0];
  const t = (tx.blockTime ?? 0) * 1000;
  if (tok > 0 && sol < 0) return { t, mint, buy: true, sol: -sol, tok };
  if (tok < 0 && sol > 0) return { t, mint, buy: false, sol, tok: -tok };
  return null;
}

async function readAll(st: State, wallet: string, sigs: string[]) {
  // The pool rate-limits per endpoint; this only bounds how much is queued.
  const CONC = 24;
  let idx = 0;
  const worker = async () => {
    while (idx < sigs.length) {
      const sig = sigs[idx++];
      if (st.seen.has(sig)) continue;
      try {
        const tx = await rpcCall("getTransaction", [sig, { maxSupportedTransactionVersion: 1, encoding: "json", commitment: "confirmed" }], 30_000);
        st.seen.add(sig);
        const f = readFill(tx, wallet);
        if (f) st.fills.push(f);
      } catch { /* left unseen: retried on the next sync */ }
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
}

async function sync(wallet: string, st: State) {
  if (st.running) return;
  st.running = true;
  const done = await slot();
  try {
    const cutoff = Date.now() / 1000 - DAYS * 86_400;
    const rows = await signatures(wallet, st.complete ? st.newest : null, cutoff);
    const fresh = rows.filter((r) => !r.err && (r.blockTime ?? 0) >= cutoff).map((r) => r.signature);
    // Newest first, in chunks, so the recent days are ready soonest.
    for (let i = 0; i < fresh.length; i += 200) await readAll(st, wallet, fresh.slice(i, i + 200));
    if (rows.length) st.newest = rows[0].signature;
    st.complete = true;
    st.lastSync = Date.now();
  } catch {
    st.lastSync = Date.now() - REFRESH_MS / 2; // retry soon
  } finally {
    st.running = false;
    done();
  }
}

function summarize(st: State): WalletPnl {
  const cutoff = Date.now() - DAYS * 86_400_000;
  const fills = st.fills.filter((f) => f.t >= cutoff).sort((a, b) => a.t - b.t);
  const book = new Map<string, { tok: number; cost: number }>();
  const byDay = new Map<string, Day>();
  const points: { t: number; pnl: number }[] = fills.length ? [{ t: fills[0].t, pnl: 0 }] : [];
  let running = 0;
  for (const f of fills) {
    const day = new Date(f.t).toISOString().slice(0, 10);
    const d = byDay.get(day) || { day, pnlSol: 0, buys: 0, sells: 0, volumeSol: 0 };
    const pos = book.get(f.mint) || { tok: 0, cost: 0 };
    d.volumeSol += f.sol;
    if (f.buy) {
      d.buys++;
      pos.tok += f.tok;
      pos.cost += f.sol;
    } else {
      d.sells++;
      const known = Math.min(f.tok, pos.tok);
      if (known > 0) {
        const avg = pos.cost / pos.tok;
        const realized = f.sol * (known / f.tok) - avg * known;
        d.pnlSol += realized;
        running += realized;
        points.push({ t: f.t, pnl: running });
        pos.cost -= avg * known;
        pos.tok -= known;
      }
    }
    book.set(f.mint, pos);
    byDay.set(day, d);
  }
  return {
    since: fills.length ? fills[0].t : null,
    trades: fills.length,
    points,
    days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    partial: !st.complete,
  };
}

/** What's known now for this wallet; starts or refreshes the background build. */
export function walletPnl(wallet: string): WalletPnl {
  let st = wallets.get(wallet);
  if (!st) {
    st = { seen: new Set(), fills: [], newest: null, complete: false, running: false, lastSync: 0, touched: 0 };
    wallets.set(wallet, st);
    if (wallets.size > MAX_WALLETS) {
      // Drop the least recently viewed idle wallet.
      let oldest: string | null = null;
      for (const [k, v] of wallets) if (!v.running && (!oldest || v.touched < wallets.get(oldest)!.touched)) oldest = k;
      if (oldest) wallets.delete(oldest);
    }
  }
  st.touched = Date.now();
  if (!st.running && Date.now() - st.lastSync > REFRESH_MS) void sync(wallet, st);
  return summarize(st);
}

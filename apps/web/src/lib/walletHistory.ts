/**
 * A wallet's realized PnL rebuilt from its own on-chain transactions, through the
 * RPC pool.
 *
 * A KOL wallet is referenced by thousands of transactions a month and ~90% are
 * other people's (dust spam, airdrops), so a cold build means reading every one.
 * That is done once per wallet, ever: fills and the read cursor are kept in
 * ClickHouse (walletStore), so after a deploy a wallet loads in one query and only
 * signatures newer than the stored range, or older than it if the build hadn't
 * finished, are read from chain. Without ClickHouse it all lives in memory.
 *
 * The read range is one contiguous run of signatures, top (newest) to bottom
 * (oldest). A sync first reads what's newer than top, then walks down from bottom,
 * newest first in chunks, saving after each chunk, until it covers the wanted
 * depth or the wallet's first transaction. The route serves whatever is ready, so
 * the chart fills in backwards while it loads.
 *
 * KOL wallets from the kolscan board are warmed in the background, one at a time
 * and at lower concurrency; a wallet someone is looking at jumps ahead of them.
 *
 * Each transaction is read as the WALLET'S balance changes: SOL (+wSOL) and the
 * token amounts it owns. A fill is one token one way and SOL the other: in = buy,
 * out = sell. The SOL change includes the network fee, so PnL is net of it.
 * Realized profit uses an average-cost book; a sell of a position bought before
 * the window has no known cost and is skipped.
 */
import { rpcCall } from "@/lib/rpcPool";
import { kolDirectory } from "@/lib/kolscan";
import { loadWallet, saveWallet, type StoredFill } from "@/lib/walletStore";

const WSOL = "So11111111111111111111111111111111111111112";
const STABLES = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);
const DAY = 86_400_000;
const MAX_DAYS = 90;
const DEFAULT_DAYS = 30;
const REFRESH_MS = 2 * 60_000;
const WARM_EVERY_MS = 10 * 60_000;
const USER_HOT_MS = 10 * 60_000; // a wallet viewed this recently builds ahead of warm-up
const MAX_WALLETS = 300;
const MAX_BUILDS = 2; // builds at once, so one busy sheet can't starve the pool
const CHUNK = 200;
const PAGE = 1000;

type Fill = StoredFill;
type Day = { day: string; pnlSol: number; buys: number; sells: number; volumeSol: number };
export type WalletPnl = { since: number | null; trades: number; points: { t: number; pnl: number }[]; days: Day[]; partial: boolean };

type State = {
  fills: Map<string, Fill>; // by signature
  unsaved: Fill[]; // found but not yet written to the store
  retry: string[]; // signatures that could not be read, tried again next sync (memory only)
  top: string | null; // newest signature read
  bottom: string | null; // oldest signature read; top..bottom has no holes
  coveredTs: number | null; // every transaction since this time has been read
  complete: boolean; // reached the wallet's first transaction
  seen: number;
  depth: number; // days back the build aims for
  persist: boolean; // loaded from the store, so writing back can't clobber a better cursor
  loading: Promise<void> | null;
  fresh: boolean; // newer-than-stored signatures have been checked since load
  running: boolean;
  lastSync: number;
  touched: number;
  userAt: number;
};

type Waiter = { st: State; go: () => void };
// On globalThis so a re-imported module (dev reloads, separate route bundles)
// still shares one set of builds and one warm-up loop.
type Shared = { wallets: Map<string, State>; builds: number; queue: Waiter[]; warm: boolean };
const G = globalThis as unknown as { __walletHistory?: Shared };
const H: Shared = (G.__walletHistory ??= { wallets: new Map(), builds: 0, queue: [], warm: false });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isHigh = (st: State) => Date.now() - st.userAt < USER_HOT_MS;
const highWaiting = () => H.queue.some((w) => isHigh(w.st));

/** A build slot. Viewed wallets are let in before warm-up ones. */
async function slot(st: State): Promise<() => void> {
  if (H.builds < MAX_BUILDS) H.builds++;
  else await new Promise<void>((go) => H.queue.push({ st, go })); // handed a slot directly
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (!H.queue.length) { H.builds--; return; }
    let i = H.queue.findIndex((w) => isHigh(w.st));
    if (i < 0) i = 0;
    H.queue.splice(i, 1)[0].go();
  };
}

type Sig = { signature: string; blockTime: number | null; err: unknown };

async function sigPage(wallet: string, before?: string, until?: string): Promise<Sig[]> {
  const opts: Record<string, unknown> = { limit: PAGE };
  if (before) opts.before = before;
  if (until) opts.until = until;
  return (await rpcCall<Sig[]>("getSignaturesForAddress", [wallet, opts], 30_000)) || [];
}

const msOf = (r: Sig) => (r.blockTime == null ? null : r.blockTime * 1000);

function readFill(tx: any, wallet: string, sig: string): Fill | null {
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
  if (tok > 0 && sol < 0) return { sig, t, mint, buy: true, sol: -sol, tok };
  if (tok < 0 && sol > 0) return { sig, t, mint, buy: false, sol, tok: -tok };
  return null;
}

/** Read these signatures' transactions; returns the ones that failed. */
async function readAll(st: State, wallet: string, sigs: string[]): Promise<string[]> {
  // The pool rate-limits per endpoint; this only bounds how much is queued.
  // Warm-up asks for less so a viewer's build gets most of the pool.
  const conc = isHigh(st) ? 24 : 8;
  const failed: string[] = [];
  let idx = 0;
  const worker = async () => {
    while (idx < sigs.length) {
      const sig = sigs[idx++];
      if (st.fills.has(sig)) continue;
      try {
        const tx = await rpcCall("getTransaction", [sig, { maxSupportedTransactionVersion: 1, encoding: "json", commitment: "confirmed" }], 30_000);
        st.seen++;
        const f = readFill(tx, wallet, sig);
        if (f) {
          st.fills.set(sig, f);
          if (st.persist) st.unsaved.push(f);
        }
      } catch {
        failed.push(sig);
      }
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  return failed;
}

/** One chunk, with a couple of retries for reads the pool couldn't serve. */
async function readChunk(st: State, wallet: string, rows: Sig[]) {
  let sigs = rows.filter((r) => !r.err).map((r) => r.signature);
  const total = sigs.length;
  for (let round = 0; sigs.length && round < 3; round++) {
    if (round) await sleep(1500 * round);
    sigs = await readAll(st, wallet, sigs);
  }
  // More than a few left means the pool is down: stop so the cursor doesn't move
  // past a hole. A few stragglers are set aside and retried on the next sync.
  if (sigs.length > Math.max(3, total * 0.05)) throw new Error("rpc pool unavailable");
  if (st.retry.length < 2000) st.retry.push(...sigs);
}

/** Write found fills, then the cursor; a failed write is retried with the next one. */
async function flush(wallet: string, st: State) {
  if (!st.persist) return;
  const batch = st.unsaved.splice(0);
  const cursor = st.top && st.coveredTs != null
    ? { newest: st.top, oldest: st.bottom || "", coveredTs: st.coveredTs, seen: st.seen, complete: st.complete }
    : null;
  if (!batch.length && !cursor) return;
  const ok = await saveWallet(wallet, batch, cursor).catch(() => false);
  if (ok) return;
  if (batch.length + st.unsaved.length > 50_000) {
    // The store has been down a long while: stop buffering, keep building in memory.
    st.persist = false;
    st.unsaved = [];
  } else {
    st.unsaved.unshift(...batch);
  }
}

function ensureLoaded(wallet: string, st: State): Promise<void> {
  if (!st.loading) {
    st.loading = (async () => {
      const got = await loadWallet(wallet, Date.now() - MAX_DAYS * DAY).catch(() => null);
      if (!got) return; // no store: this wallet builds in memory
      for (const f of got.fills) if (!st.fills.has(f.sig)) st.fills.set(f.sig, f);
      if (got.sync && st.top == null) {
        st.top = got.sync.newest;
        st.bottom = got.sync.oldest || null;
        st.coveredTs = got.sync.coveredTs;
        st.complete = got.sync.complete;
        st.seen = got.sync.seen;
        st.fresh = false;
      }
      st.persist = true;
    })();
  }
  return st.loading;
}

type Step = () => Promise<void>;

/** Everything newer than `top`. */
async function syncNewer(wallet: string, st: State, cutoff: number, step: Step) {
  const rows: Sig[] = [];
  let before: string | undefined;
  let reached = false;
  for (let page = 0; page < 60; page++) {
    const got = await sigPage(wallet, before, st.top!);
    rows.push(...got);
    if (got.length < PAGE) { reached = true; break; }
    before = got[got.length - 1].signature;
    if ((msOf(got[got.length - 1]) ?? Infinity) < cutoff) break;
  }
  if (!rows.length) return;
  // Unsynced for so long the gap runs past the window: start a new range here.
  const keep = reached ? rows : rows.filter((r) => (msOf(r) ?? Infinity) >= cutoff);
  for (let i = 0; i < keep.length; i += CHUNK) {
    await readChunk(st, wallet, keep.slice(i, i + CHUNK));
    await flush(wallet, st);
    await step();
  }
  st.top = rows[0].signature;
  if (!reached) {
    const below = rows.find((r) => (msOf(r) ?? Infinity) < cutoff);
    const last = keep[keep.length - 1];
    st.bottom = last?.signature ?? null;
    st.coveredTs = msOf(below ?? last) ?? Date.now();
    st.complete = false;
  }
  await flush(wallet, st);
}

/** Walk down from `bottom` until the window is covered or history ends. */
async function syncOlder(wallet: string, st: State, cutoff: number, step: Step) {
  while (!st.complete && (st.coveredTs == null || st.coveredTs > cutoff)) {
    const rows = await sigPage(wallet, st.bottom ?? undefined);
    if (st.top == null) {
      if (!rows.length) { st.complete = true; break; }
      st.top = rows[0].signature;
    }
    let stop = false;
    for (let i = 0; i < rows.length && !stop; i += CHUNK) {
      let part = rows.slice(i, i + CHUNK);
      const cut = part.findIndex((r) => (msOf(r) ?? Infinity) < cutoff);
      const below = cut >= 0 ? part[cut] : null;
      if (below) {
        stop = true;
        part = part.slice(0, cut);
      }
      // Cursor and coverage move only after the chunk is read, so a summary never
      // calls a range done while it's still being read.
      if (part.length) {
        await readChunk(st, wallet, part);
        st.bottom = part[part.length - 1].signature;
      }
      st.coveredTs = below ? msOf(below)! : msOf(part[part.length - 1]) ?? st.coveredTs ?? Date.now();
      await flush(wallet, st);
      await step();
    }
    if (stop) break;
    if (rows.length < PAGE) {
      st.complete = true;
      await flush(wallet, st);
    }
  }
}

async function sync(wallet: string, st: State) {
  if (st.running) return;
  st.running = true;
  const lease = { release: () => {} };
  try {
    if (!st.persist && st.top == null) st.loading = null; // retry a failed load before building
    await ensureLoaded(wallet, st);
    lease.release = await slot(st);
    // Between chunks, a warm-up build steps aside for a waiting viewer.
    const step = async () => {
      if (!isHigh(st) && highWaiting()) {
        lease.release();
        lease.release = await slot(st);
      }
    };
    if (st.retry.length) st.retry = await readAll(st, wallet, st.retry.splice(0));
    const cutoff = Date.now() - st.depth * DAY;
    if (st.top == null) st.fresh = true; // a cold walk starts at the newest signature
    else {
      try { await syncNewer(wallet, st, cutoff, step); } finally { st.fresh = true; }
    }
    await syncOlder(wallet, st, cutoff, step);
    st.lastSync = Date.now();
  } catch {
    st.lastSync = Date.now() - REFRESH_MS / 2; // retry soon
  } finally {
    await flush(wallet, st).catch(() => {});
    // Stored forever; memory only needs the longest window.
    const old = Date.now() - MAX_DAYS * DAY;
    for (const [k, f] of st.fills) if (f.t < old) st.fills.delete(k);
    lease.release();
    st.running = false;
  }
}

function covered(st: State, days: number): boolean {
  // Slack so the window's edge sliding forward between syncs doesn't flip it back to partial.
  return st.complete || (st.coveredTs != null && st.coveredTs <= Date.now() - days * DAY + 6 * 3_600_000);
}

function summarize(st: State, days: number): WalletPnl {
  const cutoff = Date.now() - days * DAY;
  const fills = [...st.fills.values()].filter((f) => f.t >= cutoff).sort((a, b) => a.t - b.t);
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
    partial: !st.fresh || !covered(st, days),
  };
}

function stateFor(wallet: string): State {
  let st = H.wallets.get(wallet);
  if (!st) {
    st = {
      fills: new Map(), unsaved: [], retry: [], top: null, bottom: null, coveredTs: null, complete: false, seen: 0,
      depth: DEFAULT_DAYS, persist: false, loading: null, fresh: false, running: false, lastSync: 0, touched: 0, userAt: 0,
    };
    H.wallets.set(wallet, st);
    if (H.wallets.size > MAX_WALLETS) {
      // Drop the least recently viewed idle wallet with nothing left to save; it reloads from the store.
      let oldest: string | null = null;
      for (const [k, v] of H.wallets) {
        if (k === wallet || v.running || v.unsaved.length) continue;
        if (!oldest || v.touched < H.wallets.get(oldest)!.touched) oldest = k;
      }
      if (oldest) H.wallets.delete(oldest);
    }
  }
  return st;
}

/** Background: keep every kolscan KOL wallet built and synced, one at a time. */
function startWarm() {
  // Production only: a dev server would otherwise spend the RPC keys on it all day.
  if (H.warm || process.env.NODE_ENV !== "production") return;
  H.warm = true;
  void (async () => {
    for (;;) {
      const t0 = Date.now();
      try {
        const kols = [...(await kolDirectory()).keys()];
        for (const w of kols) {
          const st = stateFor(w);
          if (st.running || Date.now() - st.lastSync < WARM_EVERY_MS / 2) continue;
          // Only with the store up: a warm build kept in memory alone would be
          // evicted and rebuilt from chain every round.
          if (!st.persist && st.top == null) st.loading = null;
          await ensureLoaded(w, st);
          if (!st.persist) continue;
          await sync(w, st);
        }
      } catch { /* kolscan down: try again next round */ }
      await sleep(Math.max(60_000, WARM_EVERY_MS - (Date.now() - t0)));
    }
  })();
}

/** What's known now for this wallet over `days`; starts or refreshes the background build. */
export async function walletPnl(wallet: string, days = DEFAULT_DAYS): Promise<WalletPnl> {
  const d = Math.min(Math.max(Math.floor(days) || DEFAULT_DAYS, 1), MAX_DAYS);
  try {
    startWarm();
    const st = stateFor(wallet);
    st.touched = st.userAt = Date.now();
    const deeper = d > st.depth;
    if (deeper) st.depth = d;
    // Not yet covering what's asked (a build cut short, or a deeper window asked for
    // while a shallower one ran): pick it back up soon rather than at the next refresh.
    const wait = covered(st, st.depth) ? REFRESH_MS : 15_000;
    if (!st.running && (deeper || Date.now() - st.lastSync > wait)) void sync(wallet, st);
    // The stored copy is one query away: wait for it (briefly) rather than serve empty.
    await Promise.race([ensureLoaded(wallet, st), sleep(4000)]);
    return summarize(st, d);
  } catch {
    return { since: null, trades: 0, points: [], days: [], partial: false };
  }
}

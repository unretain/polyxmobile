/**
 * A wallet's realized PnL rebuilt from its own on-chain transactions.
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
 * newest first in chunks, saving after each chunk, until it covers the asked-for
 * window or the wallet's first transaction. The route serves whatever is ready, so
 * a 1D view is there in seconds and longer windows fill in backwards.
 *
 * Reading: Helius's parsed history gives 100 transactions a call when its key
 * works; otherwise signatures come from the RPC pool and each transaction is read
 * on its own (recent ones can use the non-archive endpoints too). A wallet flooded
 * with spam (thousands of transactions an hour) can't be read back for weeks, so
 * the walk back stops after WALK_CAP signatures and serves the stretch it has.
 *
 * Builds share MAX_BUILDS slots. A wallet someone is looking at goes ahead of
 * background warm-up, and builds that hold a slot long hand it to a waiting viewer
 * between chunks, so one deep build can't make another wallet wait.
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
export const MAX_DAYS = 365;
const DEFAULT_DAYS = 7;
const REFRESH_MS = 2 * 60_000;
const WARM_EVERY_MS = 10 * 60_000;
const USER_HOT_MS = 10 * 60_000; // a wallet viewed this recently builds ahead of warm-up
const MAX_WALLETS = 300;
const MAX_BUILDS = 2; // builds at once, so one busy sheet can't starve the pool
const SLICE_MS = 5_000; // a build holding a slot this long gives it to a waiting viewer (about a chunk)
const CHUNK = 100;
const PAGE = 1000;
const WALK_CAP = 20_000; // signatures read walking back, per wallet
const NEWER_CAP = 5_000; // newer-than-top signatures per sync; past this, start a fresh range
const RECENT_MS = 36 * 3_600_000; // younger than this, non-archive endpoints have it
const DEBUG = process.env.WALLET_PNL_LOG !== "0";

type Fill = StoredFill;
type Day = { day: string; pnlSol: number; buys: number; sells: number; volumeSol: number };
export type WalletPnl = { since: number | null; trades: number; points: { t: number; pnl: number }[]; days: Day[]; partial: boolean };
type Sig = { signature: string; blockTime: number | null; err: unknown };

type State = {
  fills: Map<string, Fill>; // by signature
  unsaved: Fill[]; // found but not yet written to the store
  retry: Sig[]; // couldn't be read; tried again next sync (memory only)
  top: string | null; // newest signature read
  bottom: string | null; // oldest signature read; top..bottom has no holes
  coveredTs: number | null; // every transaction since this time has been read
  complete: boolean; // reached the wallet's first transaction
  walked: number; // signatures read walking back (stored as seen_count)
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
// A viewer waiting on a shallower window than this build's: a 1D look is a few
// seconds of reads, so it goes before a deep walk instead of after it.
const shallowerWaiting = (st: State) => H.queue.some((w) => isHigh(w.st) && w.st.depth < st.depth);
const msOf = (r: Sig) => (r.blockTime == null ? null : r.blockTime * 1000);
const tag = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
const ago = (ms: number | null) => (ms == null ? "-" : `${((Date.now() - ms) / 3_600_000).toFixed(1)}h`);
const log = (msg: string) => { if (DEBUG) console.log(`[wallet-pnl] ${msg}`); };

/** A build slot. Viewed wallets are let in before warm-up ones. */
async function slot(st: State): Promise<() => void> {
  if (H.builds < MAX_BUILDS) H.builds++;
  else await new Promise<void>((go) => H.queue.push({ st, go })); // handed a slot directly
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (!H.queue.length) { H.builds--; return; }
    // Viewers first, the shallowest window first, else in arrival order.
    let i = -1;
    H.queue.forEach((w, k) => { if (isHigh(w.st) && (i < 0 || w.st.depth < H.queue[i].st.depth)) i = k; });
    if (i < 0) i = 0;
    H.queue.splice(i, 1)[0].go();
  };
}

// ── Reading ──────────────────────────────────────────────────────────────────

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
  return toFill(sig, (tx.blockTime ?? 0) * 1000, sol, toks);
}

/** The same reading from Helius's parsed form (its balance changes are already deltas). */
function readHeliusFill(a: any, wallet: string): Fill | null {
  if (a?.transactionError) return null;
  const me = (a.accountData || []).find((x: any) => x.account === wallet);
  let sol = (Number(me?.nativeBalanceChange) || 0) / 1e9;
  const toks: Record<string, number> = {};
  for (const x of a.accountData || []) {
    for (const t of x.tokenBalanceChanges || []) {
      if (t.userAccount !== wallet) continue;
      const v = Number(t.rawTokenAmount?.tokenAmount) / 10 ** Number(t.rawTokenAmount?.decimals || 0);
      if (!Number.isFinite(v)) continue;
      if (t.mint === WSOL) sol += v;
      else if (!STABLES.has(t.mint)) toks[t.mint] = (toks[t.mint] || 0) + v;
    }
  }
  return toFill(String(a.signature), (Number(a.timestamp) || 0) * 1000, sol, toks);
}

function toFill(sig: string, t: number, sol: number, toks: Record<string, number>): Fill | null {
  const moved = Object.entries(toks).filter(([, v]) => Math.abs(v) > 0);
  if (moved.length !== 1) return null;
  const [mint, tok] = moved[0];
  if (tok > 0 && sol < 0) return { sig, t, mint, buy: true, sol: -sol, tok };
  if (tok < 0 && sol > 0) return { sig, t, mint, buy: false, sol, tok: -tok };
  return null;
}

let heliusDownUntil = 0;

/** 100 parsed transactions, newest first; null when Helius isn't usable right now. */
async function heliusPage(wallet: string, before?: string, until?: string): Promise<{ rows: Sig[]; parsed: Map<string, Fill | null> } | null> {
  const key = process.env.HELIUS_API_KEY;
  if (!key || Date.now() < heliusDownUntil) return null;
  const qs = new URLSearchParams({ "api-key": key, limit: "100" });
  if (before) qs.set("before", before);
  if (until) qs.set("until", until);
  try {
    const r = await fetch(`https://api.helius.xyz/v0/addresses/${wallet}/transactions?${qs}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) {
      const off = r.status === 401 || r.status === 402 || r.status === 403 ? 30 * 60_000 : r.status === 429 ? 15_000 : 60_000;
      heliusDownUntil = Date.now() + off;
      log(`helius parsed history unavailable (${r.status}), using the RPC pool for ${Math.round(off / 1000)}s`);
      return null;
    }
    const txs = await r.json();
    if (!Array.isArray(txs)) { heliusDownUntil = Date.now() + 60_000; return null; }
    const rows: Sig[] = [];
    const parsed = new Map<string, Fill | null>();
    for (const a of txs) {
      if (typeof a?.signature !== "string") continue;
      rows.push({ signature: a.signature, blockTime: Number(a.timestamp) || null, err: a.transactionError ?? null });
      parsed.set(a.signature, readHeliusFill(a, wallet));
    }
    return { rows, parsed };
  } catch {
    heliusDownUntil = Date.now() + 30_000;
    return null;
  }
}

async function sigPage(wallet: string, low: boolean, before?: string, until?: string): Promise<Sig[]> {
  const opts: Record<string, unknown> = { limit: PAGE };
  if (before) opts.before = before;
  if (until) opts.until = until;
  return (await rpcCall<Sig[]>("getSignaturesForAddress", [wallet, opts], 30_000, { low })) || [];
}

type Batch = { rows: Sig[]; parsed: Map<string, Fill | null> | null; end: boolean };

/** The next signatures below `before` (and above `until`): Helius if it's up, else the pool. */
async function batch(st: State, wallet: string, before?: string, until?: string): Promise<Batch> {
  const low = !isHigh(st);
  const h = await heliusPage(wallet, before, until);
  // An empty Helius page proves nothing about the end; let the RPC answer that.
  if (h && h.rows.length) return { rows: h.rows, parsed: h.parsed, end: false };
  // Only an empty page is the end: providers return short pages mid-history (at
  // their storage boundaries), and taking one for the end marked wallets complete.
  // Some endpoints listed as archive keep only hours of signatures, so an empty
  // page walking back is asked again (the pool rotates endpoints) before it counts.
  let rows = await sigPage(wallet, low, before, until);
  for (let i = 0; !rows.length && before && !until && i < 2; i++) rows = await sigPage(wallet, low, before, until);
  return { rows, parsed: null, end: rows.length === 0 };
}

/** getTransaction for each; returns the ones that failed. */
async function readAll(st: State, wallet: string, rows: Sig[], count: { fills: number }): Promise<Sig[]> {
  // The pool rate-limits per endpoint; this only bounds how much is queued.
  // Warm-up asks for less so a viewer's build gets most of the pool.
  const conc = Math.min(rows.length, isHigh(st) ? 24 : 8);
  const low = !isHigh(st);
  const failed: Sig[] = [];
  let idx = 0;
  const opts = { maxSupportedTransactionVersion: 1, encoding: "json", commitment: "confirmed" };
  const worker = async () => {
    while (idx < rows.length) {
      const r = rows[idx++];
      try {
        const recent = (msOf(r) ?? Date.now()) > Date.now() - RECENT_MS;
        let tx = await rpcCall<any>("getTransaction", [r.signature, opts], 30_000, { recent, low });
        // The signature list says it exists, so null means that endpoint doesn't hold
        // it (non-archive, or a shallow "archive"): ask others before giving up on it.
        for (let k = 0; tx == null && k < 2; k++) tx = await rpcCall<any>("getTransaction", [r.signature, opts], 30_000, { low });
        if (tx == null) throw new Error("not found");
        const f = readFill(tx, wallet, r.signature);
        if (f && !st.fills.has(f.sig)) {
          st.fills.set(f.sig, f);
          if (st.persist) st.unsaved.push(f);
          count.fills++;
        }
      } catch {
        failed.push(r);
      }
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  return failed;
}

/**
 * Read one chunk. Reads the pool couldn't serve get a few retries with backoff
 * (each call already tries other endpoints); what's still left is set aside for
 * the next sync and the walk moves on. Only a chunk where nothing at all could be
 * read stops the sync, so the cursor never runs ahead of a dead pool.
 */
async function readChunk(st: State, wallet: string, rows: Sig[], parsed: Map<string, Fill | null> | null, dir: string) {
  const t0 = Date.now();
  const count = { fills: 0 };
  let todo: Sig[] = [];
  for (const r of rows) {
    if (r.err || st.fills.has(r.signature)) continue;
    if (parsed?.has(r.signature)) {
      const f = parsed.get(r.signature);
      if (f) {
        st.fills.set(f.sig, f);
        if (st.persist) st.unsaved.push(f);
        count.fills++;
      }
    } else todo.push(r);
  }
  const reads = todo.length;
  for (let round = 0; todo.length && round < 4; round++) {
    if (round) await sleep(1000 * 2 ** (round - 1));
    todo = await readAll(st, wallet, todo, count);
  }
  log(`${tag(wallet)} ${dir} ${parsed ? "helius" : "rpc"} n=${rows.length} reads=${reads} ok=${reads - todo.length} fail=${todo.length} fills=${count.fills} ${Date.now() - t0}ms`);
  if (reads && todo.length === reads) throw new Error("rpc pool unavailable");
  if (todo.length && st.retry.length < 2000) st.retry.push(...todo);
}

// ── Store ────────────────────────────────────────────────────────────────────

/** Write found fills, then the cursor; a failed write is retried with the next one. */
async function flush(wallet: string, st: State) {
  if (!st.persist) return;
  const batchFills = st.unsaved.splice(0);
  const cursor = st.top && st.coveredTs != null
    ? { newest: st.top, oldest: st.bottom || "", coveredTs: st.coveredTs, seen: st.walked, complete: st.complete }
    : null;
  if (!batchFills.length && !cursor) return;
  const ok = await saveWallet(wallet, batchFills, cursor).catch(() => false);
  if (ok) return;
  if (batchFills.length + st.unsaved.length > 50_000) {
    // The store has been down a long while: stop buffering, keep building in memory.
    st.persist = false;
    st.unsaved = [];
  } else {
    st.unsaved.unshift(...batchFills);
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
        st.walked = got.sync.seen;
        st.fresh = false;
      }
      st.persist = true;
    })();
  }
  return st.loading;
}

// ── Sync ─────────────────────────────────────────────────────────────────────

type Step = () => Promise<void>;

/** Everything newer than `top`. */
async function syncNewer(wallet: string, st: State, cutoff: number, step: Step) {
  const rows: Sig[] = [];
  const parsed = new Map<string, Fill | null>();
  let before: string | undefined;
  let reached = false;
  for (;;) {
    const b = await batch(st, wallet, before, st.top!);
    // Stop at `top` even if a source returns past it.
    const at = b.rows.findIndex((r) => r.signature === st.top);
    if (at >= 0) b.rows = b.rows.slice(0, at);
    rows.push(...b.rows);
    if (b.parsed) for (const [k, v] of b.parsed) parsed.set(k, v);
    if (b.end || at >= 0) { reached = true; break; }
    if (!b.rows.length) break;
    before = b.rows[b.rows.length - 1].signature;
    if ((msOf(b.rows[b.rows.length - 1]) ?? Infinity) < cutoff || rows.length >= NEWER_CAP) break;
  }
  if (!rows.length) return;
  // Unsynced for so long (or so flooded) the gap is too big: start a new range here.
  const keep = reached ? rows : rows.filter((r) => (msOf(r) ?? Infinity) >= cutoff);
  for (let i = 0; i < keep.length; i += CHUNK) {
    await readChunk(st, wallet, keep.slice(i, i + CHUNK), parsed, "newer");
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
    st.walked = 0;
  }
  await flush(wallet, st);
}

/** Walk down from `bottom` until the window is covered, history ends, or the cap. */
async function syncOlder(wallet: string, st: State, cutoff: () => number, step: Step) {
  while (!st.complete && st.walked < WALK_CAP && (st.coveredTs == null || st.coveredTs > cutoff())) {
    const b = await batch(st, wallet, st.bottom ?? undefined);
    if (st.top == null) {
      if (!b.rows.length) { st.complete = true; break; }
      st.top = b.rows[0].signature;
    }
    let stop = false;
    for (let i = 0; i < b.rows.length && !stop; i += CHUNK) {
      let part = b.rows.slice(i, i + CHUNK);
      const edge = cutoff();
      const cut = part.findIndex((r) => (msOf(r) ?? Infinity) < edge);
      const below = cut >= 0 ? part[cut] : null;
      if (below) {
        stop = true;
        part = part.slice(0, cut);
      }
      // Cursor and coverage move only after the chunk is read, so a summary never
      // calls a range done while it's still being read.
      if (part.length) {
        await readChunk(st, wallet, part, b.parsed, `older back=${ago(msOf(part[part.length - 1]))}`);
        st.bottom = part[part.length - 1].signature;
        st.walked += part.length;
      }
      st.coveredTs = below ? msOf(below)! : msOf(part[part.length - 1]) ?? st.coveredTs ?? Date.now();
      await flush(wallet, st);
      await step();
      if (st.walked >= WALK_CAP) { stop = true; log(`${tag(wallet)} walk cap reached, covering ${ago(st.coveredTs)}`); }
    }
    if (stop) break;
    if (b.end) {
      st.complete = true;
      await flush(wallet, st);
    }
  }
}

async function sync(wallet: string, st: State) {
  if (st.running) return;
  st.running = true;
  const t0 = Date.now();
  const lease = { release: () => {}, at: 0 };
  try {
    if (!st.persist && st.top == null) st.loading = null; // retry a failed load before building
    await ensureLoaded(wallet, st);
    lease.release = await slot(st);
    lease.at = Date.now();
    // Between chunks: warm-up steps aside for any waiting viewer, and a viewer's
    // build that has held the slot a while lets the next viewer's wallet in.
    const step = async () => {
      if (shallowerWaiting(st) || (highWaiting() && (!isHigh(st) || Date.now() - lease.at > SLICE_MS))) {
        lease.release();
        lease.release = await slot(st);
        lease.at = Date.now();
      }
    };
    if (st.retry.length) {
      const again = st.retry.splice(0);
      await readChunk(st, wallet, again, null, "retry").catch(() => { st.retry.push(...again); });
    }
    // Read live, so a deeper window asked for mid-build extends this walk.
    const cutoff = () => Date.now() - st.depth * DAY;
    if (st.top == null) st.fresh = true; // a cold walk starts at the newest signature
    else {
      try { await syncNewer(wallet, st, cutoff(), step); } finally { st.fresh = true; }
    }
    await syncOlder(wallet, st, cutoff, step);
    st.lastSync = Date.now();
  } catch (e) {
    log(`${tag(wallet)} sync stopped: ${e instanceof Error ? e.message : "error"}`);
    st.lastSync = Date.now() - REFRESH_MS / 2; // retry soon
  } finally {
    await flush(wallet, st).catch(() => {});
    // Stored forever; memory only needs the longest window.
    const old = Date.now() - MAX_DAYS * DAY;
    for (const [k, f] of st.fills) if (f.t < old) st.fills.delete(k);
    lease.release();
    st.running = false;
    log(`${tag(wallet)} sync ${Date.now() - t0}ms covered=${ago(st.coveredTs)} complete=${st.complete} walked=${st.walked} fills=${st.fills.size}`);
  }
}

function covered(st: State, days: number): boolean {
  if (st.complete || st.walked >= WALK_CAP) return true;
  // Slack so the window's edge sliding forward between syncs doesn't flip it back to partial.
  const slack = Math.min(6 * 3_600_000, days * DAY * 0.02);
  return st.coveredTs != null && st.coveredTs <= Date.now() - days * DAY + slack;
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
      fills: new Map(), unsaved: [], retry: [], top: null, bottom: null, coveredTs: null, complete: false, walked: 0,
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

/** Background: keep every kolscan KOL wallet built (DEFAULT_DAYS deep) and synced, one at a time. */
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
    // after the last one ended): pick it back up soon rather than at the next refresh.
    const wait = covered(st, st.depth) ? REFRESH_MS : 10_000;
    if (!st.running && (deeper || Date.now() - st.lastSync > wait)) void sync(wallet, st);
    // The stored copy is one query away: wait for it (briefly) rather than serve empty.
    await Promise.race([ensureLoaded(wallet, st), sleep(4000)]);
    return summarize(st, d);
  } catch {
    return { since: null, trades: 0, points: [], days: [], partial: false };
  }
}

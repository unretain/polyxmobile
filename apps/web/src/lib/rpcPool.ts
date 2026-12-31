/**
 * Server-side Solana RPC pool: every configured provider stitched into one.
 *
 * Each free tier on its own refuses a burst. The pool gives each endpoint a
 * per-second budget, spreads calls round-robin over the ones with budget left, and
 * when one answers 429 / 5xx / times out it sits out briefly (doubling, up to 30s)
 * while the call retries on another.
 *
 * Budgets are in units per rolling second. For most providers a unit is a request
 * (a batch of N counts N). Alchemy bills compute units, 300 CU/s on the free plan
 * shared with the rest of the team, so its budget is 250 CU/s with each method
 * weighted by its cost (~30 CU a call measured; history reads more).
 *
 * The budget is one per process (kept on globalThis, so every route bundle that
 * imports this shares it): the /api/rpc proxy, wallet history builds and warm-up
 * all draw from the same numbers. Background work passes `low` and only runs while
 * an endpoint is under half its budget, leaving the rest for people.
 *
 * Keys only come from env, never the client:
 *   HELIUS_API_KEY, ALCHEMY_RPC_URL, QUICKNODE_RPC_URL, CHAINSTACK_RPC_URL, ONFINALITY_API_KEY, TATUM_API_KEY,
 *   SOLANA_RPC_POOL (extra comma-separated URLs), plus keyless publicnode.
 * publicnode keeps only ~2 days of history, so it's skipped for history methods
 * unless the caller says the data is recent.
 */

type Endpoint = {
  name: string;
  url: string;
  headers: Record<string, string>;
  max: number; // units per second
  cost: (method: string) => number; // units for one call of this method
  archive: boolean;
  inFlight: number;
  stamps: { t: number; w: number }[]; // starts in the last second, with their units
  coolUntil: number;
  strikes: number;
};

export type RpcOpts = {
  /** The answer is at most a day or two old, which non-archive endpoints still hold. */
  recent?: boolean;
  /** Background work: only use an endpoint while it's under half its budget. */
  low?: boolean;
};

const HISTORY = new Set(["getSignaturesForAddress", "getTransaction", "getBlock", "getConfirmedSignaturesForAddress2"]);

// Alchemy's Solana compute-unit costs. Unlisted methods assume 30 (the measured
// average); history reads are heavier, so they are charged more to stay safe.
const ALCHEMY_CU: Record<string, number> = {
  getTransaction: 40,
  getSignaturesForAddress: 40,
  getBlock: 40,
  getConfirmedSignaturesForAddress2: 40,
  getProgramAccounts: 40,
};
const perCall = () => 1;
const alchemyCost = (m: string) => ALCHEMY_CU[m] ?? 30;

const G = globalThis as unknown as { __rpcPool?: { pool: Endpoint[] | null; rr: number; waiters: (() => void)[] } };
const S = (G.__rpcPool ??= { pool: null, rr: 0, waiters: [] });

function build(): Endpoint[] {
  const e: Omit<Endpoint, "inFlight" | "coolUntil" | "strikes" | "stamps">[] = [];
  const env = process.env;
  if (env.HELIUS_API_KEY) e.push({ name: "helius", url: `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`, headers: {}, max: 8, cost: perCall, archive: true });
  if (env.ALCHEMY_RPC_URL) e.push({ name: "alchemy", url: env.ALCHEMY_RPC_URL, headers: {}, max: 250, cost: alchemyCost, archive: true });
  if (env.QUICKNODE_RPC_URL) e.push({ name: "quicknode", url: env.QUICKNODE_RPC_URL, headers: {}, max: 10, cost: perCall, archive: true });
  if (env.ONFINALITY_API_KEY) e.push({ name: "onfinality", url: `https://solana.api.onfinality.io/rpc?apikey=${env.ONFINALITY_API_KEY}`, headers: {}, max: 4, cost: perCall, archive: true });
  if (env.TATUM_API_KEY) e.push({ name: "tatum", url: "https://solana-mainnet.gateway.tatum.io", headers: { "x-api-key": env.TATUM_API_KEY }, max: 2, cost: perCall, archive: true });
  // The server's main RPC, unless it's the rate-limited default or an IP-whitelisted one.
  const main = env.SOLANA_RPC_URL || "";
  if (main.startsWith("https://") && !/mainnet-beta\.solana\.com|corvus-labs|helius-rpc|quiknode|onfinality|alchemy|chainstack/.test(main) && !(main.includes("tatum") && env.TATUM_API_KEY)) {
    e.push({ name: "main", url: main, headers: env.SOLANA_RPC_KEY ? { "x-api-key": env.SOLANA_RPC_KEY } : {}, max: 4, cost: perCall, archive: true });
  }
  for (const [i, u] of (env.SOLANA_RPC_POOL || "").split(",").map((s) => s.trim()).filter(Boolean).entries()) {
    e.push({ name: `extra${i}`, url: u, headers: {}, max: 6, cost: perCall, archive: true });
  }
  // Chainstack's free plan has no archive: live reads only.
  if (env.CHAINSTACK_RPC_URL) e.push({ name: "chainstack", url: env.CHAINSTACK_RPC_URL, headers: {}, max: 15, cost: perCall, archive: false });
  e.push({ name: "publicnode", url: "https://solana-rpc.publicnode.com", headers: {}, max: 5, cost: perCall, archive: false });
  return e.map((x) => ({ ...x, inFlight: 0, coolUntil: 0, strikes: 0, stamps: [] }));
}

function endpoints(): Endpoint[] {
  if (!S.pool) S.pool = build();
  return S.pool;
}

function used(ep: Endpoint, now: number): number {
  while (ep.stamps.length && now - ep.stamps[0].t >= 1000) ep.stamps.shift();
  let u = 0;
  for (const s of ep.stamps) u += s.w;
  return u;
}

const weight = (ep: Endpoint, methods: string[]) => methods.reduce((n, m) => n + ep.cost(m), 0) || ep.cost("");

function pick(archive: boolean, avoid: string | null, methods: string[], low: boolean): { ep: Endpoint; w: number } | null {
  const list = endpoints();
  const now = Date.now();
  let fallback: { ep: Endpoint; w: number } | null = null;
  for (let k = 0; k < list.length; k++) {
    const ep = list[(S.rr + k) % list.length];
    if ((archive && !ep.archive) || ep.coolUntil > now) continue;
    const w = weight(ep, methods);
    const u = used(ep, now);
    const cap = low ? ep.max / 2 : ep.max;
    // A call bigger than the whole budget still goes, alone, on an idle endpoint.
    if (u + w > cap && !(u === 0 && !low)) continue;
    // Prefer a different endpoint than the one that just failed this call.
    if (ep.name === avoid) { fallback = fallback || { ep, w }; continue; }
    S.rr = (S.rr + k + 1) % list.length;
    return { ep, w };
  }
  return fallback;
}

function release(ep: Endpoint) {
  ep.inFlight--;
  const w = S.waiters.shift();
  if (w) w();
}

async function acquire(archive: boolean, avoid: string | null, deadline: number, methods: string[], low: boolean): Promise<Endpoint | null> {
  for (;;) {
    const got = pick(archive, avoid, methods, low);
    if (got) { got.ep.inFlight++; got.ep.stamps.push({ t: Date.now(), w: got.w }); return got.ep; }
    if (Date.now() > deadline) return null;
    // Wait for budget to free up, or a cooldown to end.
    await new Promise<void>((res) => {
      const t = setTimeout(res, 60);
      S.waiters.push(() => { clearTimeout(t); res(); });
    });
  }
}

function strike(ep: Endpoint) {
  ep.strikes = Math.min(ep.strikes + 1, 6);
  ep.coolUntil = Date.now() + Math.min(30_000, 500 * 2 ** (ep.strikes - 1));
}

function methodsOf(body: string, method?: string): string[] {
  try {
    const j = JSON.parse(body);
    const list = (Array.isArray(j) ? j : [j]).map((x) => String(x?.method || ""));
    return list.length ? list : [method || ""];
  } catch {
    return [method || ""];
  }
}

/**
 * Send a raw JSON-RPC body (single or batch) through the pool. Returns the
 * provider's response text and status. Retries on another endpoint on 429/5xx.
 */
export async function rpcRaw(body: string, method?: string, timeoutMs = 20_000, opts: RpcOpts = {}): Promise<{ status: number; text: string }> {
  const methods = methodsOf(body, method);
  const archive = methods.some((m) => HISTORY.has(m)) && !opts.recent;
  const low = !!opts.low;
  let avoid: string | null = null;
  const deadline = Date.now() + timeoutMs;
  let last = { status: 503, text: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "No RPC available" } }) };
  for (let attempt = 0; attempt < 8; attempt++) {
    const ep = await acquire(archive, avoid, deadline, methods, low);
    if (!ep) break;
    try {
      const r = await fetch(ep.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...ep.headers },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(Math.max(1000, Math.min(10_000, deadline - Date.now()))),
      });
      const text = await r.text();
      // A rejected key or spent quota (401/402/403), or a body that isn't JSON-RPC at
      // all ("Unauthorized", an HTML error page), is the endpoint's fault, not the
      // call's: it used to be handed back as the answer, so every call that landed
      // there failed. Bench it for minutes and retry the call elsewhere.
      const auth = r.status === 401 || r.status === 402 || r.status === 403;
      const notRpc = !/^\s*[[{]/.test(text);
      if (auth || notRpc || r.status === 429 || r.status >= 500 || /"code":\s*-32(029|005|429)/.test(text.slice(0, 300))) {
        strike(ep);
        if (auth) ep.coolUntil = Date.now() + 5 * 60_000;
        avoid = ep.name;
        last = { status: r.status >= 400 ? r.status : 502, text: auth || notRpc ? last.text : text };
        continue;
      }
      ep.strikes = 0;
      return { status: r.status, text };
    } catch {
      strike(ep);
      avoid = ep.name;
    } finally {
      release(ep);
    }
  }
  return last;
}

/** One JSON-RPC call through the pool; resolves to `result`, throws on an RPC error. */
export async function rpcCall<T = unknown>(method: string, params: unknown[] = [], timeoutMs?: number, opts?: RpcOpts): Promise<T> {
  const { text } = await rpcRaw(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), method, timeoutMs, opts);
  const j = JSON.parse(text);
  if (j?.error) throw new Error(j.error.message || "RPC error");
  return j.result as T;
}

/** Endpoint names and live state, for a health check (no URLs or keys). */
export function rpcPoolStatus() {
  const now = Date.now();
  return endpoints().map((e) => ({ name: e.name, inFlight: e.inFlight, max: e.max, used: used(e, now), cooling: Math.max(0, e.coolUntil - now), archive: e.archive }));
}

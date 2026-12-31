/**
 * ClickHouse persistence for walletHistory: each wallet's fills and how far its
 * on-chain history has been read, so a wallet is read from chain once and then
 * only incrementally, across deploys. Server-only.
 *
 * Talks to ClickHouse over its HTTP interface (no client library in the web app).
 * Env: CLICKHOUSE_URL (a URL or a bare host / IP, default port 8123),
 * CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, CLICKHOUSE_DB. CH_READONLY=true reads but
 * never writes (local dev against the prod database).
 *
 * Every call fails soft: null / false when ClickHouse is unset, unreachable or
 * erroring, and a failure benches it for a minute so callers fall back to memory.
 */

export type StoredFill = { sig: string; t: number; mint: string; buy: boolean; sol: number; tok: number };
export type SyncRow = { newest: string; oldest: string; coveredTs: number; seen: number; complete: boolean };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS wallet_fills (
    wallet     String,
    signature  String,
    ts         DateTime64(3, 'UTC'),
    mint       String,
    is_buy     UInt8,
    sol        Float64,
    tok        Float64
  ) ENGINE = ReplacingMergeTree
  ORDER BY (wallet, signature)`,
  // newest_sig..oldest_sig is the contiguous signature range already read;
  // oldest_ts is how far back that range is known to cover.
  `CREATE TABLE IF NOT EXISTS wallet_sync (
    wallet      String,
    newest_sig  String,
    oldest_sig  String,
    oldest_ts   DateTime64(3, 'UTC'),
    seen_count  UInt64,
    complete    UInt8,
    updated_at  DateTime64(3, 'UTC')
  ) ENGINE = ReplacingMergeTree(updated_at)
  ORDER BY wallet`,
];

const READONLY = String(process.env.CH_READONLY || "").toLowerCase() === "true";
let downUntil = 0;
let schema: Promise<boolean> | null = null;
let lastStamp = 0;

function base(): string | null {
  const raw = (process.env.CLICKHOUSE_URL || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (!u.port && u.protocol === "http:") u.port = "8123";
    u.pathname = "/";
    u.search = "";
    return u.toString();
  } catch {
    return null;
  }
}

async function ch(query: string, body: string | null, params: Record<string, string> = {}): Promise<string | null> {
  const url = base();
  if (!url || Date.now() < downUntil) return null;
  const qs = new URLSearchParams({ date_time_input_format: "best_effort" });
  for (const [k, v] of Object.entries(params)) qs.set(`param_${k}`, v);
  if (body != null) qs.set("query", query);
  try {
    const r = await fetch(`${url}?${qs}`, {
      method: "POST",
      headers: {
        "X-ClickHouse-User": process.env.CLICKHOUSE_USER || "default",
        "X-ClickHouse-Key": process.env.CLICKHOUSE_PASSWORD || "",
        "X-ClickHouse-Database": process.env.CLICKHOUSE_DB || "default",
      },
      body: body ?? query,
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`clickhouse ${r.status}`);
    return text;
  } catch {
    downUntil = Date.now() + 60_000;
    return null;
  }
}

function ready(): Promise<boolean> {
  if (!base()) return Promise.resolve(false);
  if (!schema) {
    schema = (async () => {
      // Read-only: the tables either exist already or every read fails soft.
      if (READONLY) return true;
      for (const s of SCHEMA) if ((await ch(s, null)) == null) return false;
      return true;
    })();
    // A failed attempt (database briefly down) is retried on a later call.
    schema.then((ok) => { if (!ok) setTimeout(() => { schema = null; }, 60_000); });
  }
  return schema;
}

function rows(text: string): any[] {
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Fills since `sinceMs` and the sync cursor, or null when the store can't be read. */
export async function loadWallet(wallet: string, sinceMs: number): Promise<{ fills: StoredFill[]; sync: SyncRow | null } | null> {
  if (!(await ready())) return null;
  const p = { w: wallet, since: String(Math.floor(sinceMs)) };
  const [f, s] = await Promise.all([
    ch(
      `SELECT signature, toUnixTimestamp64Milli(ts) AS t, mint, is_buy, sol, tok FROM wallet_fills
       WHERE wallet = {w:String} AND ts >= fromUnixTimestamp64Milli({since:Int64}, 'UTC') FORMAT JSONEachRow`,
      null,
      p
    ),
    ch(
      `SELECT newest_sig, oldest_sig, toUnixTimestamp64Milli(oldest_ts) AS covered, seen_count, complete FROM wallet_sync
       WHERE wallet = {w:String} ORDER BY updated_at DESC LIMIT 1 FORMAT JSONEachRow`,
      null,
      p
    ),
  ]);
  if (f == null || s == null) return null;
  try {
    const fills: StoredFill[] = rows(f).map((r) => ({
      sig: String(r.signature),
      t: Number(r.t),
      mint: String(r.mint),
      buy: Number(r.is_buy) === 1,
      sol: Number(r.sol),
      tok: Number(r.tok),
    }));
    const [r] = rows(s);
    const sync: SyncRow | null = r?.newest_sig
      ? { newest: String(r.newest_sig), oldest: String(r.oldest_sig), coveredTs: Number(r.covered), seen: Number(r.seen_count) || 0, complete: Number(r.complete) === 1 }
      : null;
    return { fills, sync };
  } catch {
    return null;
  }
}

/** Write fills, then the cursor that covers them. False if anything wasn't written. */
export async function saveWallet(wallet: string, fills: StoredFill[], sync: SyncRow | null): Promise<boolean> {
  if (READONLY || !(await ready())) return false;
  if (fills.length) {
    const body = fills
      .map((x) => JSON.stringify({ wallet, signature: x.sig, ts: new Date(x.t).toISOString(), mint: x.mint, is_buy: x.buy ? 1 : 0, sol: x.sol, tok: x.tok }))
      .join("\n");
    if ((await ch("INSERT INTO wallet_fills (wallet, signature, ts, mint, is_buy, sol, tok) FORMAT JSONEachRow", body)) == null) return false;
  }
  if (sync) {
    // ReplacingMergeTree keeps the highest updated_at: keep it strictly increasing.
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    const body = JSON.stringify({
      wallet,
      newest_sig: sync.newest,
      oldest_sig: sync.oldest,
      oldest_ts: new Date(sync.coveredTs).toISOString(),
      seen_count: sync.seen,
      complete: sync.complete ? 1 : 0,
      updated_at: new Date(lastStamp).toISOString(),
    });
    if ((await ch("INSERT INTO wallet_sync (wallet, newest_sig, oldest_sig, oldest_ts, seen_count, complete, updated_at) FORMAT JSONEachRow", body)) == null) return false;
  }
  return true;
}

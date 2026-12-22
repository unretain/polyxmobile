/**
 * ClickHouse schema for the pump.fun / DEX feed.
 *
 * Design:
 *  - `tokens`      one row per launch (ReplacingMergeTree dedups by mint).
 *  - `trades`      the append-only firehose; ORDER BY (mint, ts) for fast
 *                  per-token time queries, partitioned by day, TTL 14d.
 *  - `graduations` one row per CompleteEvent (bonding curve filled).
 *  - `candles_1m`  AggregatingMergeTree of 1-minute OHLCV, filled by a
 *                  materialized view off `trades`. Higher timeframes are rolled
 *                  up from this at query time (argMin/argMaxMerge carry open/close).
 *
 * All statements are idempotent (IF NOT EXISTS) so they can run on every boot.
 */
export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS tokens (
    mint          String,
    name          String,
    symbol        String,
    uri           String,
    image         String DEFAULT '',
    creator       String DEFAULT '',
    twitter       String DEFAULT '',
    telegram      String DEFAULT '',
    website       String DEFAULT '',
    created_at    DateTime64(3),
    created_slot  UInt64 DEFAULT 0,
    ingested_at   DateTime64(3) DEFAULT now64(3)
  ) ENGINE = ReplacingMergeTree(ingested_at)
  ORDER BY mint`,

  // SOL-denominated (price_sol / mcap_sol come straight from on-chain bonding-curve
  // reserves — NO external SOL-price dependency, so they're always correct). USD is
  // computed at read time. This avoids storing $0 when a SOL-price fetch hiccups.
  `CREATE TABLE IF NOT EXISTS trades (
    mint                  String,
    signature             String DEFAULT '',
    slot                  UInt64 DEFAULT 0,
    ts                    DateTime64(3),
    is_buy                UInt8,
    sol_amount            Float64,
    token_amount          Float64,
    price_sol             Float64,
    mcap_sol              Float64,
    real_token_reserves   Float64,
    -- SOL side of the bonding curve. Liquidity is real_sol * 2 (both sides), which we
    -- could not compute from ClickHouse before because only the token side was stored.
    real_sol              Float64 DEFAULT 0,
    -- Fees ACTUALLY paid, from the trade event. Not volume * a rate: pump.fun's
    -- protocol bps come from a market-cap tier table and some trades pay zero.
    fee_sol               Float64 DEFAULT 0,
    creator_fee_sol       Float64 DEFAULT 0,
    -- Block time (ts) is SECOND-precise, so it can never produce a sub-second bar.
    -- This is our receive time in ms: the only way to chart finer than 1s over
    -- history. Ordering within a second still comes from seq.
    recv_ts               DateTime64(3) DEFAULT now64(3),
    trader                String DEFAULT '',
    -- Monotonic write order. Block time is only SECOND-precise, so dozens of trades
    -- in one second share an identical ts and argMin/argMax(price, ts) tie — they
    -- returned the same row for open AND close, which rendered every candle flat
    -- (a wick with no body). One decoder writes in stream order, so seq is the true
    -- intra-second ordering. ingested_at can't do this: now64() is evaluated once
    -- per insert block, so a whole batch shares one value.
    seq                   UInt64 DEFAULT 0,
    ingested_at           DateTime64(3) DEFAULT now64(3)
  ) ENGINE = MergeTree
  PARTITION BY toYYYYMMDD(ts)
  ORDER BY (mint, ts)
  TTL toDateTime(ts) + INTERVAL 14 DAY`,

  // Coins launched through Polyx (its own launchpad, or the app's pump.fun flow).
  // Was a JSON file on the API's disk, which Railway wipes on every deploy.
  `CREATE TABLE IF NOT EXISTS polyx_launches (
    mint         String,
    ingested_at  DateTime64(3) DEFAULT now64(3)
  ) ENGINE = ReplacingMergeTree(ingested_at)
  ORDER BY mint`,

  `CREATE TABLE IF NOT EXISTS graduations (
    mint         String,
    ts           DateTime64(3),
    ingested_at  DateTime64(3) DEFAULT now64(3)
  ) ENGINE = ReplacingMergeTree(ingested_at)
  ORDER BY mint`,

  // Existing deployments predate `seq` — add it in place (no-op once present).
  `ALTER TABLE trades ADD COLUMN IF NOT EXISTS seq UInt64 DEFAULT 0`,
  `ALTER TABLE trades ADD COLUMN IF NOT EXISTS real_sol Float64 DEFAULT 0`,
  `ALTER TABLE trades ADD COLUMN IF NOT EXISTS fee_sol Float64 DEFAULT 0`,
  `ALTER TABLE trades ADD COLUMN IF NOT EXISTS creator_fee_sol Float64 DEFAULT 0`,
  `ALTER TABLE trades ADD COLUMN IF NOT EXISTS recv_ts DateTime64(3) DEFAULT now64(3)`,
  `ALTER TABLE trades ADD COLUMN IF NOT EXISTS gas_fee_sol Float64 DEFAULT 0`,
  // Trading-terminal fees (Axiom/Photon/GMGN...) paid in the swap tx.
  `ALTER TABLE trades ADD COLUMN IF NOT EXISTS platform_fee_sol Float64 DEFAULT 0`,

  // Socials from the token metadata JSON. Empty-string default (not now64-style
  // computed) so backfilling one on an existing row is just a re-insert — the
  // tokens table is a ReplacingMergeTree keyed on mint.
  `ALTER TABLE tokens ADD COLUMN IF NOT EXISTS twitter String DEFAULT ''`,
  `ALTER TABLE tokens ADD COLUMN IF NOT EXISTS telegram String DEFAULT ''`,
  `ALTER TABLE tokens ADD COLUMN IF NOT EXISTS website String DEFAULT ''`,

  // Candles in SOL (converted to USD at read). open/close via argMin/argMax on ts.
  `CREATE TABLE IF NOT EXISTS candles_1m (
    mint        String,
    bucket      DateTime,
    open        AggregateFunction(argMin, Float64, DateTime64(3)),
    high        SimpleAggregateFunction(max, Float64),
    low         SimpleAggregateFunction(min, Float64),
    close       AggregateFunction(argMax, Float64, DateTime64(3)),
    volume_sol  SimpleAggregateFunction(sum, Float64),
    trades      SimpleAggregateFunction(sum, UInt64)
  ) ENGINE = AggregatingMergeTree
  ORDER BY (mint, bucket)`,

  `CREATE MATERIALIZED VIEW IF NOT EXISTS candles_1m_mv TO candles_1m AS
    SELECT
      mint,
      toStartOfMinute(ts)          AS bucket,
      argMinState(price_sol, ts)   AS open,
      max(price_sol)               AS high,
      min(price_sol)               AS low,
      argMaxState(price_sol, ts)   AS close,
      sum(sol_amount)              AS volume_sol,
      count()                      AS trades
    FROM trades
    WHERE price_sol > 0
    GROUP BY mint, bucket`,
];

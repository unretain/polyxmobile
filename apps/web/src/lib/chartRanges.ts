// Chart chips, shared by the token page and /api/chart.
//
// Line mode shows RANGES: the line covers that real span, ending now.
// Candle mode shows INTERVALS: the size of one candle, with older history paged in.

export const LINE_RANGES = [
  { value: "1H", label: "1H" },
  { value: "1D", label: "1D" },
  { value: "1W", label: "1W" },
  { value: "1M", label: "1M" },
  { value: "1Y", label: "1Y" },
  { value: "ALL", label: "All" },
] as const;
/** Coins on our live feed live fast: the line starts at the last two minutes. */
export const PULSE_LINE_RANGES = [
  { value: "LIVE", label: "Live" },
  { value: "5M", label: "5m" },
  { value: "15M", label: "15m" },
  { value: "1H", label: "1H" },
  { value: "1D", label: "1D" },
  { value: "1W", label: "1W" },
  { value: "ALL", label: "All" },
] as const;
export type LineRange = (typeof LINE_RANGES)[number]["value"] | (typeof PULSE_LINE_RANGES)[number]["value"];
/** Short ranges come only from our feed's sub-minute bars. */
export const SHORT_RANGE_TF = { LIVE: "1s", "5M": "5s", "15M": "15s" } as const;
export type ShortRange = keyof typeof SHORT_RANGE_TF;
export const isShortRange = (v: unknown): v is ShortRange => v === "LIVE" || v === "5M" || v === "15M";

export const CANDLE_TFS = ["1s", "5s", "15s", "1m", "5m", "15m", "1h", "4h", "1d", "1w"] as const;
export type CandleTf = (typeof CANDLE_TFS)[number];

const label = (v: CandleTf) => (v === "1d" ? "1D" : v === "1w" ? "1W" : v);
/** Coins on our live feed get the sub-minute tiers. */
export const PULSE_CANDLE_TFS = (["1s", "5s", "15s", "1m", "5m", "15m", "1h", "4h", "1d"] as const).map((v) => ({ value: v as CandleTf, label: label(v) }));
/** Everything else, majors included. */
export const OTHER_CANDLE_TFS = (["1m", "5m", "15m", "1h", "4h", "1d", "1w"] as const).map((v) => ({ value: v as CandleTf, label: label(v) }));

export const isLineRange = (v: unknown): v is LineRange =>
  LINE_RANGES.some((r) => r.value === v) || PULSE_LINE_RANGES.some((r) => r.value === v);
export const isCandleTf = (v: unknown): v is CandleTf => (CANDLE_TFS as readonly unknown[]).includes(v);

/** Real span of each fixed range, seconds. */
export const RANGE_SECONDS: Record<Exclude<LineRange, "ALL">, number> = {
  LIVE: 120,
  "5M": 300,
  "15M": 900,
  "1H": 3600,
  "1D": 86_400,
  "1W": 7 * 86_400,
  "1M": 30 * 86_400,
  "1Y": 365 * 86_400,
};

/** Live candle bucket per interval, ms ("1s" is the feed's 250ms fine tier). */
export const CANDLE_TF_MS: Record<CandleTf, number> = {
  "1s": 250, "5s": 5000, "15s": 15_000,
  "1m": 60_000, "5m": 300_000, "15m": 900_000,
  "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000, "1w": 604_800_000,
};

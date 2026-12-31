"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  init,
  dispose,
  registerOverlay,
  registerYAxis,
  type Chart,
  type KLineData,
  type Period,
  type DeepPartial,
  type Styles,
} from "klinecharts";
import {
  Activity,
  Brush,
  ChevronDown,
  Circle as CircleIcon,
  Magnet,
  Minus,
  MousePointer2,
  MoveVertical,
  Ruler,
  Slash,
  Spline,
  Square,
  Trash2,
  TrendingUp,
  Type as TypeIcon,
} from "lucide-react";
import { useThemeStore } from "@/stores/themeStore";
import type { OHLCV } from "@/stores/pulseStore";
import { haptic } from "@/lib/feel";

export type Timeframe = "1s" | "5s" | "15s" | "30s" | "1m" | "5m" | "15m" | "1h" | "4h" | "1d" | "1w" | "1M";
type ChartType = "candle" | "line";

// pump.fun tokens have a fixed 1B supply, so market cap = price * 1e9.
const DEFAULT_SUPPLY = 1_000_000_000;

const ACCENT = "#D4785A";
const UP = "#7FD39B";
const DOWN = "#EF8A80";

// Compact USD (market cap) label for the price scale, crosshair and tooltip.
function formatCompactUsd(v: number): string {
  const n = Math.abs(v);
  if (n >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(v / 1e3).toFixed(2)}K`;
  if (n >= 1) return `${v.toFixed(2)}`;
  if (n === 0) return "$0";
  return `${v.toPrecision(3)}`;
}

/** Market cap under the scrubber: always a dollar figure, compact past $1K. */
function scrubUsd(v: number): string {
  const n = Math.abs(v);
  if (n >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(v / 1e3).toFixed(2)}K`;
  return `$${v.toFixed(2)}`;
}

/** Time under the scrubber; with the date once the chart spans more than a day. */
function scrubTime(ts: number, data?: OHLCV[] | null): string {
  const d = new Date(ts);
  const span = data && data.length > 1 ? data[data.length - 1].timestamp - data[0].timestamp : 0;
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (span > 180 * 86_400_000) return d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  return span > 86_400_000 ? `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}` : time;
}

/**
 * KLineChart keys bars by their raw millisecond `timestamp`, so the 250ms bars the
 * feed produces survive as distinct candles. (The previous lightweight-charts
 * implementation keyed on integer UNIX *seconds*, which collapsed four sub-second
 * bars into one and dropped three of every four, hence the ms-as-seconds hack it
 * carried. None of that is needed here; we hand over real millisecond timestamps.)
 *
 * The y-axis is registered once, globally, so market-cap values render as $3.7K
 * rather than a per-token price that rounds to $0.00.
 */
const Y_AXIS_NAME = "polyx_mcap";
let yAxisRegistered = false;
function ensureYAxis() {
  if (yAxisRegistered) return;
  registerYAxis({
    name: Y_AXIS_NAME,
    displayValueToText: (value: number) => formatCompactUsd(value),
  });
  yAxisRegistered = true;
}

/**
 * v10 ships only these overlay templates: fibonacciLine, horizontal/vertical
 * straight-ray-segment lines, parallelStraightLine, priceChannelLine, priceLine,
 * rayLine, segment, straightLine, simpleAnnotation, simpleTag and brush.
 *
 * Rect, circle and text are *figure primitives*, not overlays, asking
 * createOverlay for them silently returns null and draws nothing (v9 had them as
 * overlays; v10 dropped them). So we register our own on top of those figures,
 * plus a measure tool, which the library has no equivalent of at all.
 */
const OVERLAY_RECT = "polyxRect";
const OVERLAY_CIRCLE = "polyxCircle";
const OVERLAY_TEXT = "polyxText";
const OVERLAY_MEASURE = "polyxMeasure";
const OVERLAY_LEVEL = "polyxLevel";

let overlaysRegistered = false;
function ensureOverlays() {
  if (overlaysRegistered) return;
  overlaysRegistered = true;

  const shape = {
    totalStep: 3,
    needDefaultPointFigure: true,
    needDefaultXAxisFigure: true,
    needDefaultYAxisFigure: true,
  };

  // A horizontal level with a text tag on it. The built-in horizontalStraightLine
  // draws an unlabelled dashed line, which is indistinguishable from the last-price
  // marker (also dashed, also accent/red), so "why is there a red line before I
  // sell?" was a fair question. These say what they are.
  registerOverlay({
    name: OVERLAY_LEVEL,
    totalStep: 2,
    needDefaultPointFigure: false,
    needDefaultXAxisFigure: false,
    needDefaultYAxisFigure: true,
    createPointFigures: ({ coordinates, bounding, overlay }) => {
      if (coordinates.length < 1) return [];
      const y = coordinates[0].y;
      const ext = (overlay.extendData as any) || {};
      const color = ext.color || ACCENT;
      const label = ext.label || "";
      // getTextRect honours attrs.align/baseline, so the label is anchored to the
      // RIGHT edge of the pane, beside the price axis, where you read the level off,
      // and out of the way of the candles on the left.
      //
      // Entry sits above its line, exit below its own, so the two can never land on
      // top of each other when the levels are close. Clamped into the pane as well:
      // a level near the top drew its label off-canvas and vanished.
      const raw = ext.below ? y + 3 : y - 13;
      const ty = Math.max(2, Math.min(bounding.height - 12, raw));
      return [
        {
          type: "line",
          attrs: { coordinates: [{ x: 0, y }, { x: bounding.width, y }] },
          styles: { style: "dashed", color, size: 1 },
        },
        {
          type: "text",
          attrs: { x: bounding.width - 6, y: ty, text: label, align: "right", baseline: "top" },
          // The library's default overlay text is a SOLID BLUE TAG (backgroundColor
          // #1677FF, blue border, 4px padding). Overriding only color/size/family left
          // that box wrapped around the label. Strip it back to bare text in the
          // family the library uses for its own axis labels.
          styles: {
            color,
            size: 10,
            family: "Inter, system-ui, sans-serif",
            weight: "bold",
            backgroundColor: "transparent",
            borderSize: 0,
            borderColor: "transparent",
            paddingLeft: 0,
            paddingRight: 0,
            paddingTop: 0,
            paddingBottom: 0,
          },
        },
      ];
    },
  });

  registerOverlay({
    ...shape,
    name: OVERLAY_RECT,
    createPointFigures: ({ coordinates }) => {
      if (coordinates.length < 2) return [];
      const [a, b] = coordinates;
      return [
        {
          type: "rect",
          attrs: {
            x: Math.min(a.x, b.x),
            y: Math.min(a.y, b.y),
            width: Math.abs(b.x - a.x),
            height: Math.abs(b.y - a.y),
          },
          styles: {
            style: "stroke_fill",
            color: "rgba(212, 120, 90, 0.15)",
            borderColor: ACCENT,
            borderSize: 1,
          },
        },
      ];
    },
  });

  registerOverlay({
    ...shape,
    name: OVERLAY_CIRCLE,
    // First point is the centre, second sets the radius.
    createPointFigures: ({ coordinates }) => {
      if (coordinates.length < 2) return [];
      const [c, edge] = coordinates;
      const r = Math.hypot(edge.x - c.x, edge.y - c.y);
      return [
        {
          type: "circle",
          attrs: { x: c.x, y: c.y, r },
          styles: {
            style: "stroke_fill",
            color: "rgba(212, 120, 90, 0.12)",
            borderColor: ACCENT,
            borderSize: 1,
          },
        },
      ];
    },
  });

  // One point; the label rides in extendData, set when the overlay is created.
  registerOverlay<string>({
    name: OVERLAY_TEXT,
    totalStep: 2,
    needDefaultPointFigure: true,
    needDefaultXAxisFigure: true,
    needDefaultYAxisFigure: true,
    createPointFigures: ({ coordinates, overlay }) => {
      if (coordinates.length < 1) return [];
      return [
        {
          type: "text",
          attrs: {
            x: coordinates[0].x,
            y: coordinates[0].y - 6,
            text: overlay.extendData || "Text",
            align: "left",
            baseline: "bottom",
          },
          styles: {
            color: ACCENT,
            size: 12,
            family: "Inter, system-ui, sans-serif",
            weight: "bold",
          },
        },
      ];
    },
  });

  // Measure: drag between two points, read back the move in market cap, percent
  // and bar count. Values come from overlay.points (real data), not pixels.
  registerOverlay({
    ...shape,
    name: OVERLAY_MEASURE,
    createPointFigures: ({ coordinates, overlay }) => {
      if (coordinates.length < 2) return [];
      const [a, b] = coordinates;
      const p0 = overlay.points[0];
      const p1 = overlay.points[1];
      const from = p0?.value ?? 0;
      const to = p1?.value ?? 0;
      const diff = to - from;
      const pct = from !== 0 ? (diff / from) * 100 : 0;
      const bars = Math.abs((p1?.dataIndex ?? 0) - (p0?.dataIndex ?? 0));
      const up = diff >= 0;
      const tone = up ? UP : DOWN;

      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.abs(b.x - a.x);
      const h = Math.abs(b.y - a.y);
      const label = `${up ? "+" : ""}${pct.toFixed(2)}%  ${up ? "+" : "-"}${formatCompactUsd(
        Math.abs(diff)
      )}  ·  ${bars} bar${bars === 1 ? "" : "s"}`;

      return [
        {
          type: "rect",
          attrs: { x, y, width: w, height: h },
          styles: {
            style: "stroke_fill",
            color: up ? "rgba(127, 211, 155, 0.14)" : "rgba(239, 138, 128, 0.14)",
            borderColor: tone,
            borderSize: 1,
          },
        },
        {
          type: "line",
          attrs: { coordinates: [a, b] },
          styles: { style: "dashed", color: tone, size: 1 },
        },
        {
          type: "text",
          attrs: {
            x: x + w / 2,
            y: y - 4,
            text: label,
            align: "center",
            baseline: "bottom",
          },
          styles: {
            color: "#ffffff",
            size: 11,
            family: "Inter, system-ui, sans-serif",
            weight: "bold",
            backgroundColor: tone,
            paddingLeft: 6,
            paddingRight: 6,
            paddingTop: 3,
            paddingBottom: 3,
            borderRadius: 3,
          },
        },
      ];
    },
  });
}

const fmtClock = (ms: number, tf?: string) => {
  const d = new Date(ms);
  // Daily+ views want a date, intraday wants a clock, sub-minute wants seconds.
  if (tf === "1d" || tf === "1w" || tf === "1M")
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  const seconds = tf === "1s" || tf === "5s" || tf === "15s" || tf === "30s";
  return d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" as const } : {}),
  });
};

const PERIODS: Record<Timeframe, Period> = {
  "1s": { type: "second", span: 1 },
  "5s": { type: "second", span: 5 },
  "15s": { type: "second", span: 15 },
  "30s": { type: "second", span: 30 },
  "1m": { type: "minute", span: 1 },
  "5m": { type: "minute", span: 5 },
  "15m": { type: "minute", span: 15 },
  "1h": { type: "hour", span: 1 },
  "4h": { type: "hour", span: 4 },
  "1d": { type: "day", span: 1 },
  "1w": { type: "week", span: 1 },
  "1M": { type: "month", span: 1 },
};

// The library defaults every canvas label to "Helvetica Neue", which Windows does not
// have, so they fell back to the browser's serif. Every label names Inter explicitly.
const FONT = "Inter, system-ui, sans-serif";

function buildStyles(isDark: boolean, chartType: ChartType, lastLine = false): DeepPartial<Styles> {
  const grid = isDark ? "rgba(255, 255, 255, 0.04)" : "rgba(0, 0, 0, 0.05)";
  const text = isDark ? "rgba(255, 255, 255, 0.38)" : "rgba(0, 0, 0, 0.45)";
  const cross = isDark ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.2)";
  const tag = isDark ? "#262626" : "#e5e5e5";
  const tagText = isDark ? "#ffffff" : "#111111";

  return {
    grid: {
      show: true,
      horizontal: { show: true, color: grid, style: "solid" },
      vertical: { show: false },
    },
    candle: {
      type: chartType === "line" ? "area" : "candle_solid",
      bar: {
        upColor: UP,
        downColor: DOWN,
        noChangeColor: "#888888",
        upBorderColor: UP,
        downBorderColor: DOWN,
        noChangeBorderColor: "#888888",
        upWickColor: UP,
        downWickColor: DOWN,
        noChangeWickColor: "#888888",
      },
      area: {
        lineSize: 2,
        lineColor: ACCENT,
        smooth: true,
        // Flat, barely-there fill: no gradients.
        backgroundColor: [
          { offset: 0, color: "rgba(212, 120, 90, 0.07)" },
          { offset: 1, color: "rgba(212, 120, 90, 0.07)" },
        ],
        point: { show: true, color: ACCENT, radius: 3, rippleColor: "rgba(212, 120, 90, 0.25)", rippleRadius: 7 },
      },
      priceMark: {
        show: true,
        high: { show: false },
        low: { show: false },
        last: {
          show: true,
          upColor: UP,
          downColor: DOWN,
          noChangeColor: "#888888",
          line: { show: lastLine, style: "dashed", size: 1 },
          text: { color: "#0a0a0a", family: FONT },
        },
      },
      tooltip: { showRule: "none" },
    },
    xAxis: {
      show: true,
      axisLine: { show: false },
      tickLine: { show: false },
      tickText: { show: true, color: text, family: FONT },
    },
    yAxis: {
      show: true,
      axisLine: { show: false },
      tickLine: { show: false },
      tickText: { show: true, color: text, family: FONT },
    },
    crosshair: {
      // Line mode has its own press-and-hold scrubber (dot + tooltip), so the
      // built-in crosshair would only draw a second, competing cursor.
      show: chartType !== "line",
      horizontal: {
        show: true,
        line: { show: true, style: "dashed", color: cross },
        text: { color: tagText, backgroundColor: tag, family: FONT },
      },
      vertical: {
        show: true,
        line: { show: true, style: "dashed", color: cross },
        text: { color: tagText, backgroundColor: tag, family: FONT },
      },
    },
  };
}

interface KLineChartProps {
  data: OHLCV[];
  isLoading?: boolean;
  timeframe?: Timeframe;
  onTimeframeChange?: (tf: Timeframe) => void;
  showTimeframeSelector?: boolean;
  /** Total token supply used to render market cap instead of raw price. */
  supply?: number;
  /** Controlled Line/Candle mode, when set, overrides the internal toggle. */
  chartType?: ChartType;
  /** The user's own buys/sells on this coin, rendered as B/S bubbles on the chart. */
  userTrades?: { time: number; type: "buy" | "sell"; dev?: boolean; wallet?: string }[];
  /** KOL buys on this coin (seconds), drawn as their avatars above the candle. */
  /** Avatar bubbles: KOL buys, and tracked wallets' trades (with their emoji / photo). */
  kolTrades?: { time: number; name: string; avatar: string | null; sol: number; emoji?: string; type?: "buy" | "sell"; tracked?: boolean; wallet?: string }[];
  /** Tap on a trade bubble that knows its wallet (dev, KOL, tracked): open that wallet. */
  onWalletClick?: (wallet: string) => void;
  /** Volume-weighted average entry, in the same units as the y-axis (market cap USD). */
  avgEntry?: number | null;
  /** Volume-weighted average exit, same units. */
  avgExit?: number | null;
  /** Drawing toolbar + Indicators menu. Off: just the chart. */
  tools?: boolean;
  /** Stretch each new series to the full width, no scrolling (line ranges). */
  fit?: boolean;
  /** Line range shown (1H … ALL). A change morphs the line like a timeframe change. */
  range?: string;
  /** Candle mode: bars older than `beforeMs`, fetched when the user pans to the left edge. */
  loadOlder?: (beforeMs: number) => Promise<OHLCV[]>;
  /** The dashed line across the chart at the last price (off: the price tag on the axis is enough). */
  lastLine?: boolean;
}

const TIMEFRAMES: { value: Timeframe; label: string }[] = [
  { value: "1m", label: "1m" },
  { value: "5m", label: "5m" },
  { value: "15m", label: "15m" },
  { value: "1h", label: "1h" },
  { value: "4h", label: "4h" },
  { value: "1d", label: "1d" },
];

/**
 * Drawing tools. Every `overlay` here is a built-in KLineChart v10 template, so
 * nothing needs registering, `createOverlay(name)` puts the chart straight into
 * drawing mode and the overlay finishes itself on the last click.
 */
// `mobile` keeps a tool visible on phones; the rest are md+ only, so the toolbar
// doesn't eat a third of a phone-width chart.
const DRAWING_TOOLS: { overlay: string; label: string; Icon: typeof Minus; mobile?: boolean }[] = [
  { overlay: "segment", label: "Trend line", Icon: Slash, mobile: true },
  { overlay: "rayLine", label: "Ray", Icon: TrendingUp },
  { overlay: "horizontalStraightLine", label: "Horizontal line", Icon: Minus, mobile: true },
  { overlay: "verticalStraightLine", label: "Vertical line", Icon: MoveVertical },
  { overlay: "priceLine", label: "Price line", Icon: Spline },
  { overlay: OVERLAY_RECT, label: "Rectangle", Icon: Square },
  { overlay: OVERLAY_CIRCLE, label: "Circle", Icon: CircleIcon },
  { overlay: "fibonacciLine", label: "Fibonacci retracement", Icon: Activity },
  { overlay: "brush", label: "Freehand", Icon: Brush },
  { overlay: OVERLAY_MEASURE, label: "Measure", Icon: Ruler, mobile: true },
  { overlay: OVERLAY_TEXT, label: "Text", Icon: TypeIcon },
];

// Indicators drawn over the candles themselves vs. those needing their own pane
// below. `paneId` is what decides: an id the chart doesn't know yet makes a pane.
const MAIN_INDICATORS = ["MA", "EMA", "BOLL", "SAR"] as const;
const SUB_INDICATORS = ["VOL", "MACD", "RSI", "KDJ"] as const;
const CANDLE_PANE = "candle_pane";
type Pt = { x: number; y: number };
const MORPH_N = 96;
/** n points evenly spaced along x, y linearly interpolated, so two lines of any length can tween. */
function resample(pts: Pt[], n: number): Pt[] {
  if (pts.length === 0) return [];
  if (pts.length === 1) return Array.from({ length: n }, () => ({ ...pts[0] }));
  const x0 = pts[0].x, x1 = pts[pts.length - 1].x;
  const out: Pt[] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const x = x0 + ((x1 - x0) * i) / (n - 1);
    while (j < pts.length - 2 && pts[j + 1].x < x) j++;
    const a = pts[j], b = pts[j + 1];
    const t = b.x === a.x ? 0 : Math.min(1, Math.max(0, (x - a.x) / (b.x - a.x)));
    out.push({ x, y: a.y + (b.y - a.y) * t });
  }
  return out;
}
const pathD = (pts: Pt[]) => pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("");
const subPaneId = (name: string) => `pane_${name}`;

export function KLineChart({
  data,
  isLoading,
  timeframe = "1m",
  onTimeframeChange,
  showTimeframeSelector = false,
  supply = DEFAULT_SUPPLY,
  chartType: chartTypeProp,
  userTrades,
  kolTrades,
  onWalletClick,
  avgEntry,
  avgExit,
  tools = false,
  fit = false,
  range,
  loadOlder,
  lastLine = false,
}: KLineChartProps) {
  const { isDark } = useThemeStore();
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<Chart | null>(null);
  const axisDrag = useRef<{ x: number; space: number; step: number } | null>(null);
  const [bubbles, setBubbles] = useState<{ x: number; y: number; type: "buy" | "sell"; dev?: boolean; wallet?: string; kol?: { name: string; avatar: string | null; sol: number; emoji?: string; tracked?: boolean } }[]>([]);
  // Line-mode scrubber: where the dot sits, what it reads, and the chart width for
  // keeping the tooltip on screen.
  const [scrub, setScrub] = useState<{ x: number; y: number; value: number; ts: number; w: number } | null>(null);
  const [internalChartType, setInternalChartType] = useState<ChartType>("candle");
  const chartType = chartTypeProp ?? internalChartType;
  const [chartReady, setChartReady] = useState(false);
  // Toolbar state
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [magnet, setMagnet] = useState(false);
  const [activeIndicators, setActiveIndicators] = useState<string[]>([]);
  const [indicatorMenuOpen, setIndicatorMenuOpen] = useState(false);
  const [textPromptOpen, setTextPromptOpen] = useState(false);
  const [textDraft, setTextDraft] = useState("");

  // Latest converted bars, read by the data loader (which is registered once and
  // must not close over a stale `data`).
  const barsRef = useRef<KLineData[]>([]);
  // The bar-push callback KLineChart hands us via subscribeBar. Live updates go
  // through this instead of a full reload, so the user's zoom/pan is preserved.
  const pushBarRef = useRef<((d: KLineData) => void) | null>(null);
  // Bars as of the previous render, to decide append-vs-reload.
  const prevBarsRef = useRef<KLineData[]>([]);
  // Decimal places the chart rounds prices to; follows the series (see the data effect).
  const precisionRef = useRef(2);
  const tfRef = useRef(timeframe);
  // How much time the loaded series covers: a range over two days labels its axis
  // with dates even when its candles are intraday (a week of 2h bars).
  const spanRef = useRef(0);
  // Line timeframe switch: the old line, frozen as an svg path, tweens into the new one.
  const ghostSvgRef = useRef<SVGSVGElement>(null);
  const ghostPathRef = useRef<SVGPathElement>(null);
  const morphFromRef = useRef<Pt[] | null>(null);
  const morphTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchingRef = useRef(false);
  const [morphing, setMorphing] = useState(false);
  useEffect(() => {
    tfRef.current = timeframe;
  }, [timeframe]);
  // Supply the bars on screen were scaled by: a new supply rescales every bar.
  const prevSupplyRef = useRef(supply);
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const wasFitRef = useRef(false);
  // Older history paged in on a pan to the left edge, held here (oldest first) in
  // front of `data`. It belongs to the series whose first bar is `olderAnchorRef`;
  // a different series (timeframe, coin) drops it. `pageGenRef` voids a page that
  // lands after the series it was asked for has gone.
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  const canPageRef = useRef(false);
  canPageRef.current = !!loadOlder && !fit && chartTypeProp !== "line";
  const olderRef = useRef<OHLCV[]>([]);
  const olderAnchorRef = useRef<number | null>(null);
  const pageGenRef = useRef(0);
  // Off from a timeframe switch until its new series is on screen.
  const pageReadyRef = useRef(false);

  // Convert OHLCV -> KLineData, scaling price into market cap (price * supply) so
  // the chart reads in dollars people recognise ($3.7K) instead of $0.00.
  const toBar = (d: OHLCV): KLineData => ({
    timestamp: d.timestamp,
    open: d.open * supply,
    high: d.high * supply,
    low: d.low * supply,
    close: d.close * supply,
    volume: d.volume,
  });
  const own: KLineData[] = (data || [])
    .filter((d) => d && typeof d.timestamp === "number")
    .map(toBar)
    .sort((a, b) => a.timestamp - b.timestamp);
  const anchor = own.length ? own[0].timestamp : null;
  if (anchor !== olderAnchorRef.current) {
    olderAnchorRef.current = anchor;
    olderRef.current = [];
    pageGenRef.current++;
  }
  const bars: KLineData[] = olderRef.current.length ? [...olderRef.current.map(toBar), ...own] : own;
  barsRef.current = bars;
  spanRef.current = bars.length > 1 ? bars[bars.length - 1].timestamp - bars[0].timestamp : 0;

  // ---- init (once) --------------------------------------------------------
  // Unlike the old implementation, theme and timeframe changes never tear the
  // chart down, setStyles / setPeriod handle them in place.
  useEffect(() => {
    if (!containerRef.current) return;
    ensureYAxis();
    ensureOverlays();

    const chart = init(containerRef.current, {
      formatter: {
        formatDate: ({ timestamp, type }) => {
          // Crosshair wants full precision; the axis follows the timeframe. Spans over
          // two days read as dates, and multi-year spans as month and year.
          if (type === "xAxis" && spanRef.current > 400 * 86_400_000)
            return new Date(timestamp).toLocaleDateString([], { month: "short", year: "numeric" });
          if (type === "xAxis" && spanRef.current > 2 * 86_400_000)
            return new Date(timestamp).toLocaleDateString([], { month: "short", day: "numeric" });
          // Two days or less reads as a clock whatever the bar size: a young coin on
          // "All" (weekly axis) printed "Dec 31" under every tick. Seconds under 15 min.
          if (type === "xAxis" && spanRef.current > 0)
            return new Date(timestamp).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
              ...(spanRef.current < 15 * 60_000 ? { second: "2-digit" as const } : {}),
            });
          return fmtClock(timestamp, type === "xAxis" ? tfRef.current : "1s");
        },
        formatBigNumber: (value) => formatCompactUsd(Number(value)),
      },
      styles: buildStyles(isDark, chartType, lastLine),
      // Plain digits: no "0.0{5}205" zero folding on sub-cent prices.
      decimalFold: { threshold: 30 },
      // A fitted line packs up to 1000 points into a phone's width: under a pixel each.
      layout: { barSpaceLimit: { min: 0.2, max: 50 } },
    });
    if (!chart) return;
    chartRef.current = chart;

    chart.setDataLoader({
      getBars: ({ type, timestamp, callback }) => {
        if (type === "init") {
          callback(barsRef.current.slice(), { forward: canPageRef.current && pageReadyRef.current, backward: false });
          return;
        }
        // Panned to the left edge: page in the bars before the oldest one shown.
        const load = loadOlderRef.current;
        if (type !== "forward" || !load || !canPageRef.current || !pageReadyRef.current || timestamp == null) {
          callback([], false);
          return;
        }
        const gen = pageGenRef.current;
        load(timestamp)
          .then((rows) => {
            // The series changed while this page was loading: it belongs to no one.
            if (gen !== pageGenRef.current) return;
            const seen = new Set<number>();
            const older = (rows || [])
              .filter((r) => r && r.timestamp < timestamp && !seen.has(r.timestamp) && seen.add(r.timestamp))
              .sort((a, b) => a.timestamp - b.timestamp);
            if (!older.length) {
              callback([], { forward: false });
              return;
            }
            olderRef.current = [...older, ...olderRef.current];
            const s = prevSupplyRef.current;
            const conv = older.map((d) => ({ timestamp: d.timestamp, open: d.open * s, high: d.high * s, low: d.low * s, close: d.close * s, volume: d.volume }));
            // The data effect compares against these, so they must carry the page too.
            barsRef.current = [...conv, ...barsRef.current];
            prevBarsRef.current = [...conv, ...prevBarsRef.current];
            spanRef.current = barsRef.current.length > 1 ? barsRef.current[barsRef.current.length - 1].timestamp - barsRef.current[0].timestamp : 0;
            callback(conv, { forward: true });
          })
          .catch(() => {
            if (gen === pageGenRef.current) callback([], { forward: false });
          });
      },
      subscribeBar: ({ callback }) => {
        pushBarRef.current = callback;
      },
      unsubscribeBar: () => {
        pushBarRef.current = null;
      },
    });

    chart.overrideYAxis({ name: Y_AXIS_NAME, paneId: "candle_pane" });
    chart.setSymbol({ ticker: "POLYX", pricePrecision: 2, volumePrecision: 0 });
    chart.setPeriod(PERIODS[tfRef.current]);
    prevBarsRef.current = [];
    setChartReady(true);

    const onResize = () => {
      chart.resize();
      if (fitRef.current) refit();
    };
    window.addEventListener("resize", onResize);
    const ro = new ResizeObserver(onResize);
    ro.observe(containerRef.current);

    return () => {
      window.removeEventListener("resize", onResize);
      ro.disconnect();
      dispose(chart);
      chartRef.current = null;
      pushBarRef.current = null;
      prevBarsRef.current = [];
      setChartReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- theme / chart type -------------------------------------------------
  useEffect(() => {
    if (!chartReady || !chartRef.current) return;
    chartRef.current.setStyles(buildStyles(isDark, chartType, lastLine));
  }, [isDark, chartType, chartReady, lastLine]);

  // ---- timeframe ----------------------------------------------------------
  // setPeriod re-runs the loader, which is what we want: a timeframe switch is a
  // different series and should refit rather than append.
  // A line range switch is the same kind of change, even when two ranges share an
  // axis timeframe, so it morphs too.
  useEffect(() => {
    if (!chartReady || !chartRef.current) return;
    switchingRef.current = prevBarsRef.current.length > 0;
    if (chartType === "line" && switchingRef.current) startMorph();
    prevBarsRef.current = [];
    pageGenRef.current++;
    pageReadyRef.current = false;
    chartRef.current.setPeriod(PERIODS[timeframe]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeframe, range, chartReady]);

  // A fitted range is the whole picture: nothing to scroll to or zoom into.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chartReady || !chart) return;
    chart.setScrollEnabled(!fit);
    chart.setZoomEnabled(!fit);
  }, [fit, chartReady]);

  /** Spread the loaded series across the full plot width. */
  function refit() {
    const chart = chartRef.current;
    const n = barsRef.current.length;
    if (!chart || n < 2) return;
    const w = chart.getSize(CANDLE_PANE, "main")?.width;
    if (!w) return;
    const pad = 12;
    chart.setBarSpace(Math.max(0.2, (w - pad) / n));
    chart.setOffsetRightDistance(pad);
  }

  /** The line as drawn now, in container pixels, visible bars only. */
  function captureLine(): Pt[] {
    const chart = chartRef.current;
    if (!chart) return [];
    const list = chart.getDataList();
    if (!list.length) return [];
    const r = chart.getVisibleRange() as { from?: number; to?: number } | undefined;
    const from = Math.max(0, Math.floor(r?.from ?? 0));
    const to = Math.min(list.length, Math.ceil(r?.to ?? list.length));
    const pts: Pt[] = [];
    for (let i = from; i < to; i++) {
      const px = chart.convertToPixel({ dataIndex: i, value: list[i].close }, { paneId: CANDLE_PANE }) as { x?: number; y?: number };
      if (Number.isFinite(px?.x) && Number.isFinite(px?.y)) pts.push({ x: px.x!, y: px.y! });
    }
    return pts;
  }

  function endMorph() {
    if (morphTimerRef.current) clearTimeout(morphTimerRef.current);
    morphTimerRef.current = null;
    morphFromRef.current = null;
    const el = containerRef.current, svg = ghostSvgRef.current;
    if (el) { el.style.transition = "opacity 180ms ease-out"; el.style.opacity = ""; }
    if (svg) { svg.style.transition = "opacity 180ms ease-out"; svg.style.opacity = "0"; }
    setMorphing(false);
  }

  function startMorph() {
    const from = captureLine();
    const svg = ghostSvgRef.current, path = ghostPathRef.current, el = containerRef.current;
    if (from.length < 2 || !svg || !path || !el) return;
    morphFromRef.current = resample(from, MORPH_N);
    path.setAttribute("d", pathD(morphFromRef.current));
    svg.style.transition = "none";
    svg.style.filter = "";
    svg.style.opacity = "0.55";
    el.style.transition = "none";
    el.style.opacity = "0";
    setMorphing(true);
    // A series that never arrives must not leave the chart hidden.
    if (morphTimerRef.current) clearTimeout(morphTimerRef.current);
    morphTimerRef.current = setTimeout(endMorph, 8000);
  }

  /** New series loaded under the hidden chart: tween the ghost onto it, then reveal. */
  function runMorph(tries = 0) {
    const from = morphFromRef.current;
    const svg = ghostSvgRef.current, path = ghostPathRef.current;
    if (!from || !svg || !path) return;
    const to = captureLine();
    if (to.length < 2) {
      if (tries < 20) requestAnimationFrame(() => runMorph(tries + 1));
      else endMorph();
      return;
    }
    const target = resample(to, MORPH_N);
    svg.style.transition = "none";
    svg.style.opacity = "1";
    const t0 = performance.now(), dur = 520;
    const step = (now: number) => {
      if (morphFromRef.current !== from) return;
      const k = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - k, 3);
      path.setAttribute("d", pathD(from.map((p, i) => ({ x: p.x + (target[i].x - p.x) * e, y: p.y + (target[i].y - p.y) * e }))));
      svg.style.filter = `blur(${(2.5 * (1 - e)).toFixed(2)}px)`;
      if (k < 1) requestAnimationFrame(step);
      else endMorph();
    };
    requestAnimationFrame(step);
  }

  // ---- data ---------------------------------------------------------------
  useEffect(() => {
    const chart = chartRef.current;
    if (!chartReady || !chart) return;

    const next = barsRef.current;
    const prev = prevBarsRef.current;

    if (next.length === 0) {
      prevBarsRef.current = [];
      return;
    }

    // A genuinely different series (coin switch, history reload, pruned window)
    // needs a full reload; a longer array with the same anchor is the live feed
    // appending, which must not reset the viewport.
    const isSameSeries =
      prev.length > 0 &&
      next.length >= prev.length &&
      next[0].timestamp === prev[0].timestamp &&
      supply === prevSupplyRef.current;
    prevSupplyRef.current = supply;

    if (!isSameSeries) {
      // Enough decimals for the smallest price in the series: 2 for market caps and
      // BTC, up to 12 for coins like BONK, which otherwise round to a flat line.
      let min = Infinity;
      for (const b of next) if (b.low > 0 && b.low < min) min = b.low;
      const precision = !isFinite(min) || min >= 1 ? 2 : Math.min(12, Math.ceil(-Math.log10(min)) + 3);
      if (precision !== precisionRef.current) {
        precisionRef.current = precision;
        chart.setSymbol({ ticker: "POLYX", pricePrecision: precision, volumePrecision: 0 });
      }
      // resetData drops the cache so the loader is asked for the new series.
      pageReadyRef.current = true;
      chart.resetData();
      if (fit) {
        // Spread the whole range across the plot: without this a 1W range sat in the
        // left two thirds with empty space after it.
        wasFitRef.current = true;
        refit();
        requestAnimationFrame(refit);
      } else if (wasFitRef.current) {
        // Back to candles from a fitted line: candle-sized bars again, room on the right.
        wasFitRef.current = false;
        chart.setBarSpace(10);
        chart.setOffsetRightDistance(80);
      }
      // Switching series (timeframe, coin): blur in from a small slide instead of a
      // hard cut, so the line reads as moving to its new shape.
      const el = containerRef.current;
      const switched = prev.length > 0 || switchingRef.current;
      switchingRef.current = false;
      if (morphFromRef.current) {
        requestAnimationFrame(() => requestAnimationFrame(() => runMorph()));
      } else if (el && switched) {
        el.style.transition = "none";
        el.style.filter = "blur(6px)";
        el.style.opacity = "0.35";
        el.style.transform = "translateX(10px) scaleY(0.96)";
        void el.offsetWidth;
        el.style.transition = "filter 380ms ease-out, opacity 380ms ease-out, transform 420ms cubic-bezier(0.22, 1, 0.36, 1)";
        el.style.filter = "";
        el.style.opacity = "";
        el.style.transform = "";
      }
      prevBarsRef.current = next.slice();
      return;
    }

    // Push the tail: the last bar we already showed may have been revised in
    // place (still-open candle), and anything past it is new.
    const push = pushBarRef.current;
    if (!push) return;
    for (let i = prev.length - 1; i < next.length; i++) {
      const bar = next[i];
      const old = prev[i];
      // `open` belongs in this comparison: continuity rewrites a bar's open when the
      // one before it closes, and leaving it out meant that correction never reached
      // the chart, the bar kept the disconnected open it was first pushed with.
      if (
        old &&
        old.timestamp === bar.timestamp &&
        old.open === bar.open &&
        old.close === bar.close &&
        old.high === bar.high &&
        old.low === bar.low
      )
        continue;
      push(bar);
    }
    // A live point added to a fitted range: squeeze it back into the width.
    if (fit && next.length > prev.length) refit();
    prevBarsRef.current = next.slice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, chartReady, supply]);

  // ---- average entry / exit lines -----------------------------------------
  // Two levels from the user's own fills: where they bought on average, where they
  // sold. Each uses a FIXED overlay id, so a redraw replaces the line in place.
  // Tracking ids returned from createOverlay was not enough, any redraw that failed
  // to capture the id left the old line on the chart, and they stacked up.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chartReady || !chart) return;

    const draw = (
      id: string,
      value: number | null | undefined,
      color: string,
      label: string,
      below: boolean
    ) => {
      // Remove by id first, unconditionally: this is what guarantees one line.
      chart.removeOverlay({ id });
      if (!value || !isFinite(value) || value <= 0) return;
      chart.createOverlay({
        id,
        name: OVERLAY_LEVEL,
        // The y-axis is market cap, so the caller passes price * supply.
        points: [{ value }],
        lock: true, // derived from real fills, not draggable
        extendData: { color, label, below },
      });
    };

    // Only drawn when the side actually has fills: no sells means no exit line.
    // Value in the label: a line you can't read a number off is impossible to sanity
    // check against your own fills.
    draw("avg-entry", avgEntry, UP, `AVG COST BASIS  ${avgEntry ? formatCompactUsd(avgEntry) : ""}`, false);
    draw("avg-exit", avgExit, DOWN, `AVG EXIT  ${avgExit ? formatCompactUsd(avgExit) : ""}`, true);
  }, [avgEntry, avgExit, chartReady]);

  // ---- toolbar actions ----------------------------------------------------
  const armOverlay = useCallback(
    (overlay: string, extendData?: string) => {
      const chart = chartRef.current;
      if (!chart) return;
      setActiveTool(overlay);
      chart.createOverlay({
        name: overlay,
        mode: magnet ? "weak_magnet" : "normal",
        extendData,
        // Drop back to the cursor once the shape is finished, rather than
        // leaving the chart armed to draw another one on the next click.
        onDrawEnd: () => {
          setActiveTool(null);
          return false;
        },
      });
    },
    [magnet]
  );

  const selectTool = useCallback(
    (overlay: string) => {
      if (!chartRef.current) return;
      // Clicking the active tool again returns to the cursor.
      if (activeTool === overlay) {
        setActiveTool(null);
        setTextPromptOpen(false);
        return;
      }
      // Text needs its label before it can be placed, so the tool opens an input
      // first and only arms the overlay once there's something to draw.
      if (overlay === OVERLAY_TEXT) {
        setTextPromptOpen(true);
        setActiveTool(null);
        return;
      }
      setTextPromptOpen(false);
      armOverlay(overlay);
    },
    [activeTool, armOverlay]
  );

  const commitText = useCallback(() => {
    const label = textDraft.trim();
    if (!label) return;
    setTextPromptOpen(false);
    setTextDraft("");
    armOverlay(OVERLAY_TEXT, label);
  }, [textDraft, armOverlay]);

  const toggleMagnet = useCallback(() => {
    setMagnet((m) => {
      const next = !m;
      // Apply to shapes already on the chart too, not just the next one drawn.
      chartRef.current?.overrideOverlay({ mode: next ? "weak_magnet" : "normal" });
      return next;
    });
  }, []);

  const clearDrawings = useCallback(() => {
    // removeOverlay with no filter clears them all.
    chartRef.current?.removeOverlay();
    setActiveTool(null);
  }, []);

  const toggleIndicator = useCallback((name: string, main: boolean) => {
    const chart = chartRef.current;
    if (!chart) return;
    const paneId = main ? CANDLE_PANE : subPaneId(name);
    setActiveIndicators((prev) => {
      if (prev.includes(name)) {
        chart.removeIndicator({ paneId, name });
        return prev.filter((n) => n !== name);
      }
      // isStack keeps multiple main-pane indicators (MA + BOLL) on one axis
      // instead of the later one replacing the earlier.
      chart.createIndicator({ name, paneId }, main);
      return [...prev, name];
    });
  }, []);

  // ---- B/S trade bubbles --------------------------------------------------
  // Positioned as an HTML overlay at the exact buy/sell time+price, recomputed on
  // pan / zoom / resize / data so each bubble stays pinned to its real transaction.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chartReady || !chart) return;

    const compute = () => {
      const cands = barsRef.current;
      const out: { x: number; y: number; type: "buy" | "sell"; dev?: boolean; wallet?: string; kol?: { name: string; avatar: string | null; sol: number; emoji?: string; tracked?: boolean } }[] = [];
      const marks: { time: number; type: "buy" | "sell"; dev?: boolean; wallet?: string; kol?: { name: string; avatar: string | null; sol: number; emoji?: string; tracked?: boolean } }[] = [
        ...(userTrades || []),
        ...(kolTrades || []).map((k) => ({ time: k.time, type: k.type ?? ("buy" as const), wallet: k.wallet, kol: { name: k.name, avatar: k.avatar, sol: k.sol, emoji: k.emoji, tracked: k.tracked } })),
      ];
      if (cands.length) {
        const first = cands[0].timestamp / 1000;
        for (const t of marks) {
          // A KOL buy from before the loaded candles has no bar to sit on.
          if (t.kol && t.time < first - 60) continue;
          // Snap to the nearest candle by time, a trade's timestamp often runs a
          // few seconds ahead of the last candle (pipeline lag), and the nearest
          // candle IS the trade's candle.
          let nearest = cands[0];
          let best = Infinity;
          for (const c of cands) {
            const d = Math.abs(c.timestamp / 1000 - t.time); // userTrades are in seconds
            if (d < best) {
              best = d;
              nearest = c;
            }
          }
          const px = chart.convertToPixel(
            { timestamp: nearest.timestamp, value: nearest.high },
            { paneId: "candle_pane" }
          ) as { x?: number; y?: number };
          if (px?.x == null || px?.y == null) continue;
          // Both buy and sell bubbles sit ABOVE the candle (anchored to the high).
          out.push({ x: px.x, y: px.y - 16, type: t.type, dev: t.dev, wallet: t.wallet, kol: t.kol });
        }
      }
      // Stack bubbles landing on the same candle so a buy + sell on one bar don't
      // overlap, each subsequent one sits above the previous.
      const seen = new Map<number, number>();
      for (const b of out) {
        const k = Math.round(b.x);
        const n = seen.get(k) || 0;
        b.y -= n * 22;
        seen.set(k, n + 1);
      }
      setBubbles(out);
    };

    compute();
    chart.subscribeAction("onVisibleRangeChange", compute);
    chart.subscribeAction("onZoom", compute);
    chart.subscribeAction("onScroll", compute);
    const ro = new ResizeObserver(compute);
    if (containerRef.current) ro.observe(containerRef.current);
    return () => {
      chart.unsubscribeAction("onVisibleRangeChange", compute);
      chart.unsubscribeAction("onZoom", compute);
      chart.unsubscribeAction("onScroll", compute);
      ro.disconnect();
    };
  }, [userTrades, kolTrades, chartReady, data, supply]);

  // Line-mode scrubber. Press and hold (or press without moving) and a dot rides the
  // line under the finger with the market cap and time above it, ticking a light
  // haptic on every point it passes. Listeners sit in the CAPTURE phase on the chart
  // container, so before the hold engages the chart still pans as usual, and once it
  // engages its moves are kept from the chart (no panning while scrubbing).
  useEffect(() => {
    const el = containerRef.current;
    const chart = chartRef.current;
    if (!el || !chart || !chartReady || chartType !== "line") {
      setScrub(null);
      return;
    }
    const HOLD_MS = 160;
    const SLOP_PX = 8;
    let engaged = false;
    let hold: ReturnType<typeof setTimeout> | null = null;
    let startX = 0, startY = 0, lastIdx = -1, lastBuzz = 0;

    const place = (clientX: number) => {
      const list = chart.getDataList();
      if (!list.length) return;
      const rect = el.getBoundingClientRect();
      const x = clientX - rect.left;
      const pts = chart.convertFromPixel([{ x, y: 0 }], { paneId: "candle_pane" }) as unknown;
      const first = (Array.isArray(pts) ? pts[0] : pts) as { dataIndex?: number } | undefined;
      let idx = typeof first?.dataIndex === "number" ? first.dataIndex : list.length - 1;
      idx = Math.max(0, Math.min(list.length - 1, idx));
      const bar = list[idx];
      const px = chart.convertToPixel({ dataIndex: idx, value: bar.close }, { paneId: "candle_pane" }) as { x?: number; y?: number };
      if (px?.x == null || px?.y == null) return;
      if (idx !== lastIdx) {
        lastIdx = idx;
        const now = Date.now();
        if (now - lastBuzz > 30) { lastBuzz = now; haptic("select"); }
      }
      setScrub({ x: px.x, y: px.y, value: bar.close, ts: bar.timestamp, w: rect.width });
    };
    const clearHold = () => { if (hold) { clearTimeout(hold); hold = null; } };
    const release = () => {
      clearHold();
      if (engaged) { engaged = false; lastIdx = -1; setScrub(null); }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { release(); return; } // pinch: leave it to the chart
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      clearHold();
      hold = setTimeout(() => {
        hold = null;
        engaged = true;
        haptic("tap");
        place(startX);
      }, HOLD_MS);
    };
    const onTouchMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      if (engaged) {
        e.preventDefault(); // no page scroll while scrubbing
        e.stopImmediatePropagation(); // and no chart pan
        place(t.clientX);
        return;
      }
      // Moved before the hold engaged: it's a pan or a scroll, not a scrub.
      if (hold && (Math.abs(t.clientX - startX) > SLOP_PX || Math.abs(t.clientY - startY) > SLOP_PX)) clearHold();
    };
    const onTouchEnd = () => release();

    // Desktop: hovering scrubs, no hold needed.
    const hover = typeof window !== "undefined" && window.matchMedia?.("(hover: hover)").matches;
    const onMouseMove = (e: MouseEvent) => { engaged = true; place(e.clientX); };
    const onMouseLeave = () => release();

    el.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    el.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    el.addEventListener("touchend", onTouchEnd, { capture: true });
    el.addEventListener("touchcancel", onTouchEnd, { capture: true });
    if (hover) {
      el.addEventListener("mousemove", onMouseMove);
      el.addEventListener("mouseleave", onMouseLeave);
    }
    return () => {
      clearHold();
      el.removeEventListener("touchstart", onTouchStart, { capture: true } as EventListenerOptions);
      el.removeEventListener("touchmove", onTouchMove, { capture: true } as EventListenerOptions);
      el.removeEventListener("touchend", onTouchEnd, { capture: true } as EventListenerOptions);
      el.removeEventListener("touchcancel", onTouchEnd, { capture: true } as EventListenerOptions);
      el.removeEventListener("mousemove", onMouseMove);
      el.removeEventListener("mouseleave", onMouseLeave);
    };
  }, [chartReady, chartType]);

  // NOTE: no early returns for loading/empty, the chart container below must
  // ALWAYS be in the DOM so KLineChart can initialise on mount. The chart mounts
  // (hidden) at page load before OHLCV arrives; if we early-return here the
  // container never exists, init never runs, and the chart stays blank forever.
  // Loading/empty are rendered as overlays instead.
  const toolBtn = (active: boolean, essential = true) =>
    `${essential ? "flex" : "hidden md:flex"} items-center justify-center h-7 w-7 rounded-md transition-colors ${
      active
        ? "bg-[#D4785A] text-white"
        : isDark
        ? "text-white/50 hover:bg-white/10 hover:text-white/80"
        : "text-gray-500 hover:bg-black/5 hover:text-gray-800"
    }`;

  return (
    <div className={`h-full w-full flex ${isDark ? "bg-[#0a0a0a]" : "bg-white"}`}>
      {/* Drawing toolbar, a real column rather than an overlay, so it never
          covers candles on the left edge of the plot. */}
      {tools && <div
        className={`flex flex-col items-center gap-0.5 py-2 px-1 border-r flex-shrink-0 ${
          isDark ? "border-white/10" : "border-black/10"
        }`}
      >
        <button
          onClick={() => {
            setActiveTool(null);
            setTextPromptOpen(false);
          }}
          title="Cursor"
          className={toolBtn(activeTool === null && !textPromptOpen)}
        >
          <MousePointer2 className="h-3.5 w-3.5" />
        </button>

        {DRAWING_TOOLS.map(({ overlay, label, Icon, mobile }) => (
          <button
            key={overlay}
            onClick={() => selectTool(overlay)}
            title={label}
            className={toolBtn(
              activeTool === overlay || (overlay === OVERLAY_TEXT && textPromptOpen),
              !!mobile
            )}
          >
            <Icon className="h-3.5 w-3.5" />
          </button>
        ))}

        <div className={`my-1 h-px w-5 ${isDark ? "bg-white/10" : "bg-black/10"}`} />

        <button
          onClick={toggleMagnet}
          title={magnet ? "Magnet: on (snaps to price)" : "Magnet: off"}
          className={toolBtn(magnet, false)}
        >
          <Magnet className="h-3.5 w-3.5" />
        </button>
        <button onClick={clearDrawings} title="Remove all drawings" className={toolBtn(false)}>
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>}

      {/* Chart column */}
      <div className="relative flex-1 min-w-0">
      {/* Text tool: type the label, then click the chart to place it */}
      {textPromptOpen && (
        <div
          className={`absolute top-10 left-2 z-30 flex items-center gap-1 p-1 border shadow-lg ${
            isDark ? "bg-[#111] border-white/10" : "bg-white border-black/10"
          }`}
        >
          <input
            autoFocus
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitText();
              if (e.key === "Escape") {
                setTextPromptOpen(false);
                setTextDraft("");
              }
            }}
            placeholder="Label, then click chart"
            className={`px-1.5 py-1 text-[10px] outline-none w-40 ${
              isDark
                ? "bg-white/5 text-white/80 placeholder:text-white/25"
                : "bg-black/5 text-gray-700 placeholder:text-gray-400"
            }`}
          />
          <button
            onClick={commitText}
            className="px-2 py-1 text-[10px] font-medium bg-[#D4785A] text-white"
          >
            Add
          </button>
        </div>
      )}
      {/* Controls */}
      {tools && <div className="absolute top-2 left-2 right-2 z-10 flex justify-between">
        {showTimeframeSelector && onTimeframeChange ? (
          <div className="flex gap-0.5">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf.value}
                onClick={() => onTimeframeChange(tf.value)}
                className={`px-1.5 py-1 text-[9px] font-medium transition-colors ${
                  timeframe === tf.value
                    ? "bg-[#D4785A] text-white"
                    : isDark
                    ? "bg-white/10 text-white/60 hover:bg-white/20"
                    : "bg-black/5 text-gray-500 hover:bg-black/10"
                }`}
              >
                {tf.label}
              </button>
            ))}
          </div>
        ) : (
          <div />
        )}

        <div className="flex gap-1 items-start">
          {/* Indicators */}
          <div className="relative">
            <button
              onClick={() => setIndicatorMenuOpen((o) => !o)}
              className={`flex items-center gap-1 px-2 py-1 text-[10px] font-medium transition-colors ${
                activeIndicators.length
                  ? "bg-[#D4785A] text-white"
                  : isDark
                  ? "bg-white/10 text-white/60 hover:bg-white/20"
                  : "bg-black/5 text-gray-500 hover:bg-black/10"
              }`}
            >
              Indicators
              {activeIndicators.length > 0 && ` (${activeIndicators.length})`}
              <ChevronDown className="h-3 w-3" />
            </button>

            {indicatorMenuOpen && (
              <div
                className={`absolute right-0 mt-1 w-36 border shadow-lg overflow-hidden ${
                  isDark ? "bg-[#111] border-white/10" : "bg-white border-black/10"
                }`}
              >
                {[
                  { title: "Overlay", names: MAIN_INDICATORS, main: true },
                  { title: "Separate pane", names: SUB_INDICATORS, main: false },
                ].map((group) => (
                  <div key={group.title}>
                    <div
                      className={`px-2 pt-1.5 pb-0.5 text-[9px] uppercase tracking-wide ${
                        isDark ? "text-white/30" : "text-gray-400"
                      }`}
                    >
                      {group.title}
                    </div>
                    {group.names.map((name) => {
                      const on = activeIndicators.includes(name);
                      return (
                        <button
                          key={name}
                          onClick={() => toggleIndicator(name, group.main)}
                          className={`w-full flex items-center justify-between px-2 py-1 text-[10px] transition-colors ${
                            isDark
                              ? "text-white/70 hover:bg-white/10"
                              : "text-gray-600 hover:bg-black/5"
                          }`}
                        >
                          {name}
                          {on && <span className="text-[#D4785A]">●</span>}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Chart type toggle, hidden when the page controls Line/Candle */}
          {!chartTypeProp &&
            (["line", "candle"] as const).map((t) => (
              <button
                key={t}
                onClick={() => setInternalChartType(t)}
                className={`px-2 py-1 text-[10px] font-medium transition-colors ${
                  chartType === t
                    ? "bg-[#D4785A] text-white"
                    : isDark
                    ? "bg-white/10 text-white/60 hover:bg-white/20"
                    : "bg-black/5 text-gray-500 hover:bg-black/10"
                }`}
              >
                {t === "line" ? "Line" : "Candle"}
              </button>
            ))}
        </div>
      </div>}

      {/* Chart container, always mounted so the chart can attach even before data */}
      <div ref={containerRef} className="h-full w-full" />
      <svg ref={ghostSvgRef} className="pointer-events-none absolute inset-0 z-10 h-full w-full" style={{ opacity: 0 }} aria-hidden>
        <path ref={ghostPathRef} fill="none" stroke={ACCENT} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
      </svg>

      {/* Phones: the time axis is a thin strip the chart barely registers, so give it a
          wide touch target of its own. Drag right to zoom in, left to zoom out. */}
      {!fit && <div
        className="absolute inset-x-0 bottom-0 z-20 h-11 [@media(hover:hover)]:hidden"
        style={{ touchAction: "none" }}
        onPointerDown={(e) => {
          const chart = chartRef.current;
          if (!chart || e.pointerType === "mouse") return;
          e.currentTarget.setPointerCapture(e.pointerId);
          axisDrag.current = { x: e.clientX, space: chart.getBarSpace().bar, step: 0 };
        }}
        onPointerMove={(e) => {
          const d = axisDrag.current;
          const chart = chartRef.current;
          if (!d || !chart) return;
          const dx = e.clientX - d.x;
          chart.setBarSpace(Math.max(1, Math.min(60, d.space * Math.exp(dx / 90))));
          const step = Math.trunc(dx / 24);
          if (step !== d.step) { d.step = step; haptic("select"); }
        }}
        onPointerUp={() => { axisDrag.current = null; }}
        onPointerCancel={() => { axisDrag.current = null; }}
      />}

      {/* Line-mode scrubber: dot on the line under the finger, market cap + time above. */}
      {scrub && chartType === "line" && (
        <div className="absolute inset-0 z-30 pointer-events-none overflow-hidden">
          <div
            className="absolute top-0 bottom-0 w-px"
            style={{ left: scrub.x, background: isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)" }}
          />
          <div
            className="absolute rounded-full"
            style={{
              left: scrub.x,
              top: scrub.y,
              width: 12,
              height: 12,
              transform: "translate(-50%, -50%)",
              background: ACCENT,
              border: `2px solid ${isDark ? "#0a0a0a" : "#ffffff"}`,
              boxShadow: "0 0 0 4px rgba(212, 120, 90, 0.22)",
            }}
          />
          <div
            className={`absolute top-1.5 px-2 py-1 rounded-md text-center whitespace-nowrap ${
              isDark ? "bg-[#1a1a1a] text-white" : "bg-white text-black border border-black/10"
            }`}
            style={{
              left: Math.min(Math.max(scrub.x, 44), Math.max(44, scrub.w - 44)),
              transform: "translateX(-50%)",
              fontFamily: FONT,
            }}
          >
            <div className="text-xs font-semibold tabular-nums">{scrubUsd(scrub.value)}</div>
            <div className={`text-[10px] tabular-nums ${isDark ? "text-white/45" : "text-black/45"}`}>
              {scrubTime(scrub.ts, data)}
            </div>
          </div>
        </div>
      )}

      {/* B/S trade bubbles, pinned to the exact tx time+price. Bevel/emboss via
          radial gradient + inset highlight/shadow, white Inter letter. */}
      <div className="absolute inset-0 z-20 pointer-events-none overflow-hidden">
        {bubbles.map((b, i) => b.kol ? (
          <div
            key={i}
            title={`${b.kol.name} ${b.type === "sell" ? "sold" : "bought"} ${b.kol.sol.toFixed(2)} SOL`}
            onClick={b.wallet && onWalletClick ? () => onWalletClick(b.wallet!) : undefined}
            className={`pointer-events-auto absolute overflow-hidden rounded-full bg-[#262626] ${b.wallet && onWalletClick ? "cursor-pointer" : ""}`}
            style={{
              left: `${b.x}px`, top: `${b.y}px`, width: 22, height: 22, transform: "translate(-50%, -50%)",
              // KOLs in orange; tracked wallets show which way they traded.
              border: `1.5px solid ${b.kol.tracked ? (b.type === "sell" ? DOWN : UP) : "#D4785A"}`,
            }}
          >
            {b.kol.emoji ? (
              <span className="flex h-full w-full items-center justify-center text-[13px] leading-none">{b.kol.emoji}</span>
            ) : b.kol.avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={b.kol.avatar} alt={b.kol.name} className="h-full w-full object-cover" />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-[10px] font-bold text-white">{b.kol.name.charAt(0).toUpperCase()}</span>
            )}
          </div>
        ) : (
          <div
            key={i}
            onClick={b.wallet && onWalletClick ? () => onWalletClick(b.wallet!) : undefined}
            className={`absolute flex items-center justify-center ${b.wallet && onWalletClick ? "pointer-events-auto cursor-pointer" : ""}`}
            style={{
              left: `${b.x}px`,
              top: `${b.y}px`,
              width: b.dev ? 24 : 20,
              height: b.dev ? 24 : 20,
              transform: "translate(-50%, -50%)",
              fontFamily: "Inter, system-ui, sans-serif",
              fontWeight: 700,
              fontSize: b.dev ? 9 : 11,
              lineHeight: 1,
              color: "#ffffff",
              // Flat 2D chips: solid fill, thin white ring, no bevel or shadow.
              background: b.type === "buy" ? "#22a55b" : "#e5484d",
              border: "1px solid #ffffff",
              borderRadius: 9999,
            }}
          >
            {b.dev ? (b.type === "buy" ? "DB" : "DS") : b.type === "buy" ? "B" : "S"}
          </div>
        ))}
      </div>

      {/* Loading / empty as overlays (never early-return the container away) */}
      {isLoading && !morphing && (!data || data.length === 0) && (
        <div className={`absolute inset-0 flex items-center justify-center ${isDark ? "bg-[#0a0a0a]" : "bg-white"}`}>
          <div className={`h-6 w-6 animate-spin rounded-full border-2 border-t-transparent ${isDark ? "border-white/25" : "border-black/20"}`} />
        </div>
      )}
      {!isLoading && !morphing && (!data || data.length === 0) && (
        <div
          className={`absolute inset-0 flex items-center justify-center text-sm ${
            isDark ? "bg-[#0a0a0a] text-white/35" : "bg-white text-gray-400"
          }`}
        >
          No chart data yet
        </div>
      )}
      </div>
    </div>
  );
}

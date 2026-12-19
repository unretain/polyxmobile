"use client";

import { useEffect, useMemo, useState } from "react";

interface Holder {
  owner: string;
  amount: number;
  pct: number;
  tag: "curve" | "pool" | "dev" | null;
  cluster: number | null;
}
interface HoldersData {
  supply: number;
  holderCount: number;
  holders: Holder[];
  clusters: number;
}

const ORANGE = "#D4785A";
// Muted, distinguishable on near-black; one per bundle.
const CLUSTER = ["#8AB4F8", "#C3A6E8", "#7FD39B", "#E6C07B", "#EF8A80", "#79D2D2", "#F2A2C8", "#B0BEC5"];
const clusterColor = (c: number) => CLUSTER[c % CLUSTER.length];

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const pctFmt = (p: number) => (p >= 10 ? p.toFixed(1) : p.toFixed(2)) + "%";

function useHolders(address: string) {
  const [data, setData] = useState<HoldersData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`/api/pulse/holders/${address}`)
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((d) => alive && (setData(d), setFailed(false)))
        .catch(() => alive && setFailed(true));
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 5000);
    return () => { alive = false; clearInterval(t); };
  }, [address]);
  return { data, failed };
}

function Tag({ h }: { h: Holder }) {
  if (h.tag === "curve") return <span className="text-white/40">Curve</span>;
  if (h.tag === "pool") return <span className="text-white/40">Pool</span>;
  return null;
}

export function HoldersPanel({ address, mode, isDark = true }: { address: string; mode: "holders" | "bubbles"; isDark?: boolean }) {
  const { data, failed } = useHolders(address);
  const muted = isDark ? "text-white/40" : "text-black/45";
  const box = `rounded-2xl border ${isDark ? "border-white/10 bg-white/[0.02]" : "border-black/10 bg-white"}`;

  if (!data) {
    return (
      <div className={`${box} h-[420px] flex items-center justify-center text-sm ${muted}`}>
        {failed ? "Holders unavailable" : <div className="h-5 w-5 animate-spin rounded-full border-2 border-white/20 border-t-white/60" />}
      </div>
    );
  }
  if (!data.holders.length) {
    return <div className={`${box} h-[420px] flex items-center justify-center text-sm ${muted}`}>No holders yet</div>;
  }
  return mode === "holders" ? <HolderList data={data} box={box} muted={muted} isDark={isDark} /> : <BubbleMap data={data} box={box} muted={muted} isDark={isDark} />;
}

function HolderList({ data, box, muted, isDark }: { data: HoldersData; box: string; muted: string; isDark: boolean }) {
  const top10 = data.holders.filter((h) => !h.tag || h.tag === "dev").slice(0, 10).reduce((s, h) => s + h.pct, 0);
  const dev = data.holders.find((h) => h.tag === "dev");
  return (
    <div className={`${box} h-[420px] flex flex-col overflow-hidden`}>
      <div className={`grid grid-cols-3 gap-2 px-4 py-3 border-b ${isDark ? "border-white/10" : "border-black/10"}`}>
        <div>
          <div className={`text-[11px] ${muted}`}>Holders</div>
          <div className="text-sm font-medium tabular-nums">{data.holderCount}</div>
        </div>
        <div>
          <div className={`text-[11px] ${muted}`}>Top 10</div>
          <div className="text-sm font-medium tabular-nums">{pctFmt(top10)}</div>
        </div>
        <div>
          <div className={`text-[11px] ${muted}`}>Dev</div>
          <div className="text-sm font-medium tabular-nums">{dev ? pctFmt(dev.pct) : "0%"}</div>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        {data.holders.map((h, i) => (
          <a
            key={h.owner}
            href={h.tag === "curve" || h.tag === "pool" ? undefined : `https://solscan.io/account/${h.owner}`}
            target="_blank"
            rel="noreferrer"
            className={`flex items-center gap-3 px-4 py-2 text-sm ${isDark ? "hover:bg-white/[0.04]" : "hover:bg-black/[0.03]"}`}
          >
            <span className={`w-5 text-[11px] tabular-nums ${muted}`}>{i + 1}</span>
            <span
              className="h-2 w-2 rounded-full shrink-0"
              style={{ background: h.tag === "dev" ? ORANGE : h.cluster !== null ? clusterColor(h.cluster) : "transparent" }}
            />
            <span className="flex-1 min-w-0 flex items-center gap-2">
              <span className="min-w-0 truncate font-mono text-[13px]">
                {h.tag === "curve" || h.tag === "pool" ? <Tag h={h} /> : short(h.owner)}
              </span>
              {h.tag === "dev" && <span className="shrink-0 text-[11px]" style={{ color: ORANGE }}>Dev</span>}
            </span>
            <span className="w-16 hidden sm:block">
              <span className={`block h-1 rounded-full ${isDark ? "bg-white/10" : "bg-black/10"}`}>
                <span className="block h-1 rounded-full bg-white/50" style={{ width: `${Math.min(100, h.pct)}%` }} />
              </span>
            </span>
            <span className="w-14 text-right tabular-nums">{pctFmt(h.pct)}</span>
          </a>
        ))}
      </div>
    </div>
  );
}

interface Node { h: Holder; r: number; x: number; y: number }

/** Circle layout: pull toward the centre, bundles pull toward each other, then
 *  push overlaps apart. Deterministic, so bubbles don't jump between refreshes. */
function layout(holders: Holder[], size: number): Node[] {
  const total = holders.reduce((s, h) => s + h.pct, 0) || 1;
  const area = size * size * 0.42;
  const nodes: Node[] = holders.map((h, i) => {
    const r = Math.max(5, Math.sqrt(((h.pct / total) * area) / Math.PI));
    const a = i * 2.39996; // golden-angle spiral start
    const d = 8 * Math.sqrt(i + 1);
    return { h, r, x: size / 2 + Math.cos(a) * d * 4, y: size / 2 + Math.sin(a) * d * 4 };
  });
  for (let it = 0; it < 260; it++) {
    for (const n of nodes) {
      n.x += (size / 2 - n.x) * 0.02;
      n.y += (size / 2 - n.y) * 0.02;
    }
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.01;
        if (a.h.cluster !== null && a.h.cluster === b.h.cluster && dist > a.r + b.r + 6) {
          const k = (dist - (a.r + b.r + 6)) * 0.03;
          dx /= dist; dy /= dist;
          a.x += dx * k; a.y += dy * k; b.x -= dx * k; b.y -= dy * k;
          continue;
        }
        const min = a.r + b.r + 2;
        if (dist < min) {
          const push = (min - dist) / 2;
          dx /= dist; dy /= dist;
          a.x -= dx * push; a.y -= dy * push; b.x += dx * push; b.y += dy * push;
        }
      }
    }
  }
  for (const n of nodes) {
    n.x = Math.max(n.r, Math.min(size - n.r, n.x));
    n.y = Math.max(n.r, Math.min(size - n.r, n.y));
  }
  return nodes;
}

function BubbleMap({ data, box, muted, isDark }: { data: HoldersData; box: string; muted: string; isDark: boolean }) {
  const SIZE = 320;
  // The curve / pool is a venue, not a holder: leave it off the map.
  const wallets = useMemo(() => data.holders.filter((h) => h.tag !== "curve" && h.tag !== "pool").slice(0, 40), [data]);
  const key = wallets.map((w) => w.owner + w.cluster).join();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const nodes = useMemo(() => layout(wallets, SIZE), [key]);
  const live = useMemo(() => new Map(wallets.map((w) => [w.owner, w])), [wallets]);
  const [picked, setPicked] = useState<string | null>(null);
  const sel = picked ? live.get(picked) : null;

  const links: [Node, Node][] = [];
  const byCluster = new Map<number, Node[]>();
  for (const n of nodes) if (n.h.cluster !== null) byCluster.set(n.h.cluster, [...(byCluster.get(n.h.cluster) || []), n]);
  for (const g of byCluster.values()) for (let i = 1; i < g.length; i++) links.push([g[0], g[i]]);
  const bundledPct = wallets.filter((w) => w.cluster !== null).reduce((s, w) => s + w.pct, 0);

  return (
    <div className={`${box} h-[420px] flex flex-col overflow-hidden`}>
      <div className={`flex items-center justify-between px-4 py-3 border-b ${isDark ? "border-white/10" : "border-black/10"}`}>
        <div>
          <div className={`text-[11px] ${muted}`}>Bundles</div>
          <div className="text-sm font-medium tabular-nums">{data.clusters}</div>
        </div>
        <div className="text-right">
          <div className={`text-[11px] ${muted}`}>Bundled</div>
          <div className="text-sm font-medium tabular-nums">{pctFmt(bundledPct)}</div>
        </div>
      </div>
      <div className="flex-1 min-h-0 flex items-center justify-center p-2" onClick={() => setPicked(null)}>
        <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="h-full max-h-[300px] w-auto">
          {links.map(([a, b], i) => (
            <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={clusterColor(a.h.cluster!)} strokeOpacity={0.35} strokeWidth={1} />
          ))}
          {nodes.map((n) => {
            const h = live.get(n.h.owner) || n.h;
            const color = h.tag === "dev" ? ORANGE : h.cluster !== null ? clusterColor(h.cluster) : isDark ? "#ffffff" : "#000000";
            const plain = h.tag !== "dev" && h.cluster === null;
            const on = picked === h.owner;
            return (
              <g
                key={h.owner}
                onClick={(e) => { e.stopPropagation(); setPicked(on ? null : h.owner); }}
                className="cursor-pointer"
              >
                <circle
                  cx={n.x} cy={n.y} r={n.r}
                  fill={color} fillOpacity={plain ? 0.08 : 0.22}
                  stroke={color} strokeOpacity={on ? 1 : plain ? 0.25 : 0.7} strokeWidth={on ? 2 : 1}
                />
                {n.r > 16 && (
                  <text x={n.x} y={n.y + 3.5} textAnchor="middle" fontSize={10} fill={isDark ? "#fff" : "#000"} fillOpacity={0.75} className="pointer-events-none tabular-nums">
                    {h.pct.toFixed(1)}%
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className={`h-12 px-4 flex items-center justify-between text-sm border-t ${isDark ? "border-white/10" : "border-black/10"}`}>
        {sel ? (
          <>
            <a href={`https://solscan.io/account/${sel.owner}`} target="_blank" rel="noreferrer" className="font-mono text-[13px] hover:underline">
              {short(sel.owner)}
              {sel.tag === "dev" && <span className="ml-2 font-sans text-[11px]" style={{ color: ORANGE }}>Dev</span>}
            </a>
            <span className="tabular-nums">{pctFmt(sel.pct)}</span>
          </>
        ) : (
          <span />
        )}
      </div>
    </div>
  );
}

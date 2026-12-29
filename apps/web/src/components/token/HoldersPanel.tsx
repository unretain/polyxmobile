"use client";

import { useEffect, useState } from "react";
import { TraderSheet } from "./TraderSheet";
import { useTrackedWallets } from "@/lib/useTracked";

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

export function HoldersPanel({ address, isDark = true }: { address: string; isDark?: boolean }) {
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
  return <HolderList data={data} box={box} muted={muted} isDark={isDark} />;
}

function HolderList({ data, box, muted, isDark }: { data: HoldersData; box: string; muted: string; isDark: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const tracked = useTrackedWallets();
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
          <button
            type="button"
            key={h.owner}
            disabled={h.tag === "curve" || h.tag === "pool"}
            onClick={() => setOpen(h.owner)}
            className={`flex w-full items-center gap-3 px-4 py-2 text-left text-sm disabled:cursor-default ${isDark ? "enabled:hover:bg-white/[0.04]" : "enabled:hover:bg-black/[0.03]"}`}
          >
            <span className={`w-5 text-[11px] tabular-nums ${muted}`}>{i + 1}</span>
            <span
              className="h-2 w-2 rounded-full shrink-0"
              style={{ background: h.tag === "dev" ? ORANGE : h.cluster !== null ? clusterColor(h.cluster) : "transparent" }}
            />
            <span className="flex-1 min-w-0 flex items-center gap-2">
              <span className="min-w-0 truncate font-mono text-[13px]">
                {h.tag === "curve" || h.tag === "pool" ? <Tag h={h} /> : (() => {
                  const t = tracked.find((w) => w.address === h.owner);
                  return t ? <>{t.emoji && !t.image ? `${t.emoji} ` : ""}<span className="font-sans">{t.label || short(h.owner)}</span></> : short(h.owner);
                })()}
              </span>
              {h.tag === "dev" && <span className="shrink-0 text-[11px]" style={{ color: ORANGE }}>Dev</span>}
            </span>
            <span className="w-16 hidden sm:block">
              <span className={`block h-1 rounded-full ${isDark ? "bg-white/10" : "bg-black/10"}`}>
                <span className="block h-1 rounded-full bg-white/50" style={{ width: `${Math.min(100, h.pct)}%` }} />
              </span>
            </span>
            <span className="w-14 text-right tabular-nums">{pctFmt(h.pct)}</span>
          </button>
        ))}
      </div>
      {open && <TraderSheet wallet={open} isDark={isDark} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** Bubblemaps' own map. The partner id is public by design (it sits in the iframe src);
 *  Bubblemaps only serves it to whitelisted domains (polyx.trade, *.polyx.trade, the
 *  Railway web domain). Anywhere else, including localhost, the map won't load. */
const BUBBLEMAPS_PARTNER_ID = process.env.NEXT_PUBLIC_BUBBLEMAPS_PARTNER_ID || "06Sc9I8hJESQMnB4gJiS";

export function BubblemapsFrame({ address, isDark = true }: { address: string; isDark?: boolean }) {
  return (
    <div className={`rounded-2xl border overflow-hidden h-[600px] ${isDark ? "border-white/10 bg-white/[0.02]" : "border-black/10 bg-white"}`}>
      <iframe
        key={address}
        src={`https://iframe.bubblemaps.io/map?chain=solana&address=${address}&partnerId=${BUBBLEMAPS_PARTNER_ID}`}
        allow="clipboard-write"
        className="h-full w-full border-0"
        title="Bubblemaps"
      />
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, CheckCircle2, Delete, ChevronDown, ClipboardPaste } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useDemoStore } from "@/stores/demoStore";
import { useThemeStore } from "@/stores/themeStore";
import { executeClientWithdraw } from "@/lib/mobileSwap";
import { shortenAddress } from "@/lib/wallet";
import { cn } from "@/lib/utils";

const SOL_MINT = "So11111111111111111111111111111111111111112";
// Left behind on a SOL "Max" so the wallet can still pay network fees.
const SOL_FEE_RESERVE = 0.002;
const MAX_DIGITS = 12;
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface SendBalance {
  sol: { uiBalance: number; decimals: number; priceUsd?: number | null; valueUsd?: number | null };
  tokens: Array<{
    mint: string;
    uiBalance: number;
    decimals: number;
    symbol?: string;
    logoUri?: string;
    valueUsd?: number | null;
  }>;
}

interface SendSheetProps {
  isOpen: boolean;
  onClose: () => void;
  balance: SendBalance | null;
  /** Called after a send lands, so the page can refresh its balance. */
  onSent?: () => void;
}

interface Asset {
  mint: string;
  symbol: string;
  logo?: string;
  uiBalance: number;
  decimals: number;
  priceUsd: number;
}

type Step = "form" | "pick" | "success";

const PRESETS: Array<[string, number]> = [["25%", 0.25], ["50%", 0.5], ["75%", 0.75], ["Max", 1]];

function fmtUi(n: number) {
  if (!(n > 0)) return "0";
  return n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 2 : n >= 1 ? 4 : 6 });
}

/** Send SOL or a held token to another address. Signed on this device. */
export function SendSheet({ isOpen, onClose, balance, onSent }: SendSheetProps) {
  const { isDark } = useThemeStore();

  const [step, setStep] = useState<Step>("form");
  const [mint, setMint] = useState(SOL_MINT);
  const [amount, setAmount] = useState("0");
  const [preset, setPreset] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<{ text: string; to: string } | null>(null);
  const [shown, setShown] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [shake, setShake] = useState(0);
  const drag = useRef<{ y: number; on: boolean }>({ y: 0, on: false });

  const assets: Asset[] = [
    {
      mint: SOL_MINT,
      symbol: "SOL",
      logo: "/solana-logo.png",
      uiBalance: balance?.sol.uiBalance ?? 0,
      decimals: 9,
      priceUsd: balance?.sol.priceUsd || (balance && balance.sol.uiBalance > 0 && balance.sol.valueUsd ? balance.sol.valueUsd / balance.sol.uiBalance : 0),
    },
    ...(balance?.tokens || [])
      .filter((t) => t.uiBalance > 0)
      .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0))
      .map((t) => ({
        mint: t.mint,
        symbol: t.symbol || shortenAddress(t.mint, 4),
        logo: t.logoUri,
        uiBalance: t.uiBalance,
        decimals: t.decimals,
        priceUsd: t.valueUsd && t.uiBalance > 0 ? t.valueUsd / t.uiBalance : 0,
      })),
  ];
  const asset = assets.find((a) => a.mint === mint) || assets[0];
  const maxDecimals = Math.min(asset.decimals, 6);

  // The picked token was sold or sent away: fall back to SOL.
  useEffect(() => {
    if (balance && mint !== SOL_MINT && !balance.tokens.some((t) => t.mint === mint && t.uiBalance > 0)) setMint(SOL_MINT);
  }, [balance, mint]);

  // Slide up on open.
  useEffect(() => {
    if (!isOpen) { setShown(false); return; }
    const r = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(r);
  }, [isOpen]);

  // Read and write through a ref: several taps can land before React re-renders.
  const amountRef = useRef(amount);
  amountRef.current = amount;
  const pressKey = (k: string) => {
    setError("");
    setPreset(null);
    const cur = amountRef.current;
    let next: string;
    if (k === "del") next = cur.length > 1 ? cur.slice(0, -1) : "0";
    else if (k === ".") {
      if (cur.includes(".") || maxDecimals === 0) { setShake((n) => n + 1); return; }
      next = cur + ".";
    } else {
      const [, frac] = cur.split(".");
      if (frac !== undefined && frac.length >= maxDecimals) { setShake((n) => n + 1); return; }
      if (cur.replace(".", "").length >= MAX_DIGITS) { setShake((n) => n + 1); return; }
      next = cur === "0" ? k : cur + k;
    }
    amountRef.current = next;
    setAmount(next);
  };

  const applyPreset = (label: string, frac: number) => {
    setError("");
    let v = asset.uiBalance * frac;
    if (label === "Max" && asset.mint === SOL_MINT) v = Math.max(0, asset.uiBalance - SOL_FEE_RESERVE);
    const f = 10 ** maxDecimals;
    v = Math.floor(v * f) / f;
    const s = v > 0 ? v.toFixed(maxDecimals).replace(/\.?0+$/, "") : "0";
    amountRef.current = s;
    setAmount(s);
    setPreset(label);
  };

  const pickAsset = (m: string) => {
    setMint(m);
    setAmount("0");
    amountRef.current = "0";
    setPreset(null);
    setError("");
    setStep("form");
  };

  const paste = async () => {
    try {
      const t = (await navigator.clipboard.readText()).trim();
      if (t) { setAddress(t); setError(""); }
    } catch {}
  };

  if (!isOpen) return null;

  const n = Number(amount);
  const addr = address.trim();
  const addrOk = ADDRESS_RE.test(addr);
  const ready = n > 0 && n <= asset.uiBalance + 1e-12 && addrOk;
  const canSend = ready && !sending;
  const usd = asset.priceUsd > 0 && n > 0 ? n * asset.priceUsd : null;

  const handleSend = async () => {
    if (!canSend) return;
    setSending(true);
    setError("");
    const isSol = asset.mint === SOL_MINT;
    try {
      // Demo (App Review account): the paper wallet pays it out; nothing is signed.
      const demo = useDemoStore.getState();
      if (demo.isDemo) {
        if (!demo.paperWithdraw(isSol ? null : asset.mint, n)) throw new Error("Not enough balance");
      } else {
        // Non-custodial: sign the transfer on this device. The server never holds keys.
        const mnemonic = await useMobileWalletStore.getState().getMnemonic();
        if (!mnemonic) throw new Error("Wallet locked, re-import your recovery phrase in Settings to send.");
        await executeClientWithdraw(mnemonic, addr, n, isSol ? null : asset.mint, isSol ? 9 : asset.decimals ?? 6);
      }
      setSent({ text: `${fmtUi(n)} ${asset.symbol}`, to: addr });
      setStep("success");
      setAmount("0");
      amountRef.current = "0";
      setAddress("");
      setPreset(null);
      onSent?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Send failed");
    } finally {
      setSending(false);
    }
  };

  const handleClose = () => {
    if (sending) return; // the transfer is signing; closing would hide its result
    setShown(false);
    setDragY(0);
    setTimeout(() => {
      setStep("form");
      setError("");
      setSent(null);
      onClose();
    }, 320);
  };

  // Swipe the sheet down to close it.
  const dragHandlers = {
    onPointerDown: (e: React.PointerEvent) => { drag.current = { y: e.clientY, on: true }; (e.target as HTMLElement).setPointerCapture?.(e.pointerId); },
    onPointerMove: (e: React.PointerEvent) => { if (drag.current.on) setDragY(Math.max(0, e.clientY - drag.current.y)); },
    onPointerUp: () => { drag.current.on = false; if (dragY > 110) handleClose(); else setDragY(0); },
    onPointerCancel: () => { drag.current.on = false; setDragY(0); },
  };

  const muted = isDark ? "text-white/50" : "text-gray-500";
  const strong = isDark ? "text-white" : "text-gray-900";
  const tile = isDark ? "bg-white/[0.06] text-white/85 hover:bg-white/10" : "bg-black/[0.05] text-black/75 hover:bg-black/10";

  const [intPart, fracPart] = amount.split(".");
  const shownAmount = Number(intPart).toLocaleString("en-US") + (fracPart !== undefined ? `.${fracPart}` : "");
  const amountSize = shownAmount.length > 10 ? "text-[36px]" : shownAmount.length > 6 ? "text-[48px]" : "text-[60px]";

  const logo = (a: Asset, size: string) => (
    <span className={`relative ${size} shrink-0 overflow-hidden rounded-full flex items-center justify-center text-[10px] font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}>
      {a.symbol.charAt(0)}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {a.logo && <img src={a.logo} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />}
    </span>
  );

  return (
    <div className="fixed inset-0 z-[120] flex items-end justify-center">
      <div
        className={`absolute inset-0 backdrop-blur-sm transition-opacity duration-300 ${isDark ? "bg-black/60" : "bg-black/40"} ${shown ? "opacity-100" : "opacity-0"}`}
        onClick={handleClose}
      />

      <div
        className={cn(
          "relative w-full sm:max-w-md max-h-[94dvh] overflow-y-auto rounded-t-[28px] border-t shadow-2xl",
          isDark ? "bg-[#111] border-white/10" : "bg-white border-gray-200"
        )}
        style={{
          transform: shown ? `translateY(${dragY}px)` : "translateY(100%)",
          transition: drag.current.on ? "none" : "transform 420ms cubic-bezier(0.32, 0.72, 0, 1)",
          paddingBottom: "var(--sab)",
        }}
      >
        <div
          {...dragHandlers}
          className={cn("sticky top-0 z-10 flex items-center justify-between px-4 pt-5 pb-3 touch-none", isDark ? "bg-[#111]" : "bg-white")}
        >
          <span aria-hidden className={`absolute left-1/2 top-2 -translate-x-1/2 h-1 w-10 rounded-full ${isDark ? "bg-white/20" : "bg-black/15"}`} />
          <div className="w-9">
            {!sending && (
              <button
                onClick={() => (step === "pick" ? setStep("form") : handleClose())}
                aria-label={step === "pick" ? "Back" : "Close"}
                className={`p-1.5 -ml-1.5 rounded-full transition-colors ${isDark ? "hover:bg-white/10 text-white/70" : "hover:bg-black/10 text-gray-600"}`}
              >
                <ChevronDown className={`h-5 w-5 ${step === "pick" ? "rotate-90" : ""}`} />
              </button>
            )}
          </div>
          <div className="flex flex-col items-center gap-1.5">
            <h2 className={`text-sm font-semibold ${strong}`}>Send</h2>
            {step === "form" && (
              <button
                onClick={() => !sending && setStep("pick")}
                className={`inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full text-xs font-semibold ${isDark ? "bg-white/[0.08] text-white" : "bg-black/[0.06] text-black"}`}
              >
                {logo(asset, "h-5 w-5")}
                {asset.symbol}
                <ChevronDown className={`h-3.5 w-3.5 ${isDark ? "text-white/50" : "text-black/45"}`} />
              </button>
            )}
          </div>
          <div className="w-9" />
        </div>

        <div className="p-4">
          {step === "pick" ? (
            <div className="space-y-0.5 pb-2">
              {assets.map((a) => (
                <button
                  key={a.mint}
                  onClick={() => pickAsset(a.mint)}
                  className={cn(
                    "press w-full flex items-center gap-3 px-2 py-2.5 rounded-2xl text-left",
                    a.mint === asset.mint
                      ? isDark ? "bg-white/[0.06]" : "bg-black/[0.04]"
                      : isDark ? "hover:bg-white/[0.04]" : "hover:bg-black/[0.03]"
                  )}
                >
                  {logo(a, "h-9 w-9")}
                  <span className={`flex-1 min-w-0 text-sm font-semibold truncate ${strong}`}>{a.symbol}</span>
                  <span className="text-right">
                    <span className={`block text-sm tabular-nums ${strong}`}>{fmtUi(a.uiBalance)}</span>
                    {a.priceUsd > 0 && <span className={`block text-xs tabular-nums ${muted}`}>${(a.uiBalance * a.priceUsd).toFixed(2)}</span>}
                  </span>
                </button>
              ))}
            </div>
          ) : step === "success" ? (
            <div className="py-8 text-center space-y-4">
              <CheckCircle2 className="h-14 w-14 mx-auto text-up" />
              <div>
                <p className={`text-lg font-semibold ${strong}`}>Sent</p>
                <p className={`mt-1 text-sm ${muted}`}>
                  {sent?.text} to <span className="font-mono">{shortenAddress(sent?.to || "", 4)}</span>
                </p>
              </div>
              <button
                onClick={handleClose}
                className="w-full py-4 rounded-full text-[15px] font-semibold bg-[#D4785A] text-white transition-transform active:scale-[0.98]"
              >
                Done
              </button>
            </div>
          ) : (
            <div className="flex flex-col">
              <div className="pt-8 pb-6 text-center">
                <div
                  key={shake}
                  className={`${shake ? "amount-shake" : ""} ${amountSize} leading-none font-semibold tracking-tight tabular-nums transition-[font-size] duration-200 ${n > 0 || amount !== "0" ? strong : isDark ? "text-white/25" : "text-black/25"}`}
                >
                  {shownAmount.split("").map((c, i) => (
                    <span key={`${i}-${c}`} className="digit-in">{c}</span>
                  ))}
                  <span className={`ml-2 text-2xl font-semibold ${muted}`}>{asset.symbol}</span>
                </div>
                <p className={`mt-3 h-4 text-sm tabular-nums ${muted}`}>
                  {usd != null ? `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ""}
                </p>
              </div>

              <div className="grid grid-cols-4 gap-2">
                {PRESETS.map(([label, frac]) => (
                  <button
                    key={label}
                    onClick={() => applyPreset(label, frac)}
                    disabled={!(asset.uiBalance > 0)}
                    className={cn(
                      "py-2.5 rounded-xl text-sm font-semibold transition-colors disabled:opacity-40",
                      preset === label ? "bg-[#D4785A] text-white" : tile
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className={`mt-3 flex items-center gap-2 pl-4 pr-1.5 py-1.5 rounded-2xl ${isDark ? "bg-white/[0.06]" : "bg-black/[0.05]"}`}>
                <input
                  type="text"
                  value={address}
                  onChange={(e) => { setAddress(e.target.value); setError(""); }}
                  placeholder="Address"
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  className={`flex-1 min-w-0 bg-transparent outline-none py-2 text-sm font-mono ${isDark ? "text-white placeholder-white/30" : "text-black placeholder-black/35"}`}
                />
                <button
                  onClick={paste}
                  aria-label="Paste"
                  className={`p-2 rounded-xl transition-colors ${isDark ? "text-white/60 hover:bg-white/10" : "text-black/55 hover:bg-black/10"}`}
                >
                  <ClipboardPaste className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-2 grid grid-cols-3">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "del"].map((k) => (
                  <button
                    key={k}
                    // Fire on finger-down, like a real keypad. onClick stays for keyboards.
                    onPointerDown={(e) => { if (e.pointerType !== "mouse" || e.button === 0) { e.preventDefault(); pressKey(k); } }}
                    onClick={(e) => { if (e.detail === 0) pressKey(k); }}
                    aria-label={k === "del" ? "Delete" : k}
                    className={`h-14 flex items-center justify-center text-2xl font-medium rounded-2xl transition-colors active:scale-95 ${strong} ${isDark ? "active:bg-white/[0.06]" : "active:bg-black/[0.05]"}`}
                  >
                    {k === "del" ? <Delete className="h-6 w-6" /> : k}
                  </button>
                ))}
              </div>

              {error && (
                <div className="mt-3 text-sm text-down bg-down/10 border border-down/20 rounded-xl px-3 py-2">{error}</div>
              )}

              <button
                onClick={handleSend}
                disabled={!canSend}
                className={`mt-4 w-full py-4 rounded-full text-[15px] font-semibold bg-[#D4785A] text-white transition-transform active:scale-[0.98] flex items-center justify-center gap-2 ${ready ? "" : "opacity-40"}`}
              >
                {sending ? <Loader2 className="h-5 w-5 animate-spin" /> : "Send"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

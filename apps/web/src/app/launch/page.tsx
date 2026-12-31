"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { Camera, Check, Copy, ExternalLink, Globe, Pencil, Send as TgPlane } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useTradeLogStore } from "@/stores/tradeLogStore";
import { useThemeStore } from "@/stores/themeStore";
import {
  launchToken,
  MIN_DEV_BUY_SOL,
  MAX_CREATOR_FEE_BPS,
} from "@/lib/polyxLaunchpad";
import { shortenAddress } from "@/lib/wallet";
import { Keypair } from "@solana/web3.js";
import { useDemoStore } from "@/stores/demoStore";
import { buyOut, demoSolUsd, freshCurve, priceSol, shrinkImage, DEMO_SUPPLY } from "@/lib/demoCoin";
import { SlideToConfirm } from "@/components/trade/SlideToConfirm";
import { confirmed, failed } from "@/lib/feel";

const FEE_CHOICES = [0, 0.5, 1, 2];
const BUY_CHOICES = [0.1, 0.5, 1];

function XLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

type Phase = "form" | "uploading" | "signing" | "done";

export default function LaunchPage() {
  const router = useRouter();
  const { isDark } = useThemeStore();
  const { wallet } = useMobileWalletStore();
  const isDemo = useDemoStore((s) => s.isDemo);

  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [twitter, setTwitter] = useState("");
  const [telegram, setTelegram] = useState("");
  const [website, setWebsite] = useState("");
  const [devBuy, setDevBuy] = useState(String(MIN_DEV_BUY_SOL));
  const [creatorFee, setCreatorFee] = useState("0.5");
  const [customFee, setCustomFee] = useState(false);
  const [image, setImage] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const [phase, setPhase] = useState<Phase>("form");
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ mint: string; explorerUrl: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [shake, setShake] = useState(0);
  const [configured, setConfigured] = useState(true);
  useEffect(() => {
    fetch("/api/launch/ipfs").then((r) => r.json()).then((j) => setConfigured(j?.configured !== false)).catch(() => {});
  }, []);

  const onPickImage = (f: File | null) => {
    setImage(f);
    if (preview) URL.revokeObjectURL(preview);
    setPreview(f ? URL.createObjectURL(f) : null);
  };

  const launch = async () => {
    setError("");
    if (!wallet?.publicKey) {
      router.push("/");
      return;
    }
    if (!name.trim() || !symbol.trim() || !image) {
      setError(!image ? "Add an image" : !name.trim() ? "Add a name" : "Add a ticker");
      setShake((n) => n + 1);
      failed();
      return;
    }
    const buy = Number(devBuy) || 0;
    if (buy < MIN_DEV_BUY_SOL || buy > 10) {
      setError(`Initial buy must be between ${MIN_DEV_BUY_SOL} and 10 SOL.`);
      setShake((n) => n + 1);
      failed();
      return;
    }
    const feePct = Number(creatorFee) || 0;
    if (feePct < 0 || feePct > MAX_CREATOR_FEE_BPS / 100) {
      setError(`Creator fee must be between 0 and ${MAX_CREATOR_FEE_BPS / 100}%.`);
      setShake((n) => n + 1);
      failed();
      return;
    }
    const creatorFeeBps = Math.round(feePct * 100);

    // Demo (App Review): the coin goes through end to end, but only on this device.
    // Nothing is uploaded, signed or sent; the demo store holds the coin.
    const demo = useDemoStore.getState();
    if (demo.isDemo) {
      if (buy > demo.solBalance + 1e-9) {
        setError(`Insufficient balance, you have ${demo.solBalance.toFixed(3)} SOL`);
        return;
      }
      setPhase("signing");
      const mint = Keypair.generate().publicKey.toBase58();
      const sym = symbol.trim().toUpperCase();
      const [img, solUsd] = await Promise.all([
        shrinkImage(image),
        demoSolUsd(),
      ]);
      const usdPerSol = solUsd > 0 ? solUsd : 150;
      demo.addLaunch({
        mint,
        name: name.trim(),
        symbol: sym,
        image: img,
        description: description.trim() || undefined,
        twitter: twitter.trim() || undefined,
        telegram: telegram.trim() || undefined,
        website: website.trim() || undefined,
        dev: wallet.publicKey,
        solUsd: usdPerSol,
        createdAt: Date.now(),
      });
      const c = freshCurve();
      const tokens = buyOut(c, buy);
      const after = { vSol: c.vSol + buy, vTok: c.vTok - tokens };
      demo.paperBuy(mint, sym, buy, tokens, priceSol(after) * DEMO_SUPPLY * usdPerSol);
      setResult({ mint, explorerUrl: "" });
      setPhase("done");
      confirmed();
      router.push(`/token/${mint}?source=pulse`);
      return;
    }

    try {
      setPhase("uploading");
      const form = new FormData();
      form.set("file", image);
      form.set("name", name.trim());
      form.set("symbol", symbol.trim().toUpperCase());
      form.set("description", description.trim());
      if (twitter.trim()) form.set("twitter", twitter.trim());
      if (telegram.trim()) form.set("telegram", telegram.trim());
      if (website.trim()) form.set("website", website.trim());
      const up = await fetch("/api/launch/ipfs", { method: "POST", body: form });
      const upJson = await up.json();
      if (!up.ok || !upJson.metadataUri) throw new Error(upJson.error || "Metadata upload failed");

      setPhase("signing");
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();
      if (!mnemonic) throw new Error("Wallet locked, re-import your recovery phrase to launch.");
      const res = await launchToken(
        mnemonic,
        {
          name: name.trim(),
          symbol: symbol.trim().toUpperCase(),
          uri: upJson.metadataUri,
          creatorFeeBps,
        },
        buy
      );
      setResult({ mint: res.mint, explorerUrl: res.explorerUrl });
      setPhase("done");
      confirmed();
      // The launch's own first buy is a position like any other.
      useTradeLogStore.getState().addTrade({
        mint: res.mint, symbol: symbol.trim().toUpperCase(), side: "buy",
        solAmount: buy, tokenAmount: res.tokensOut, ts: Date.now(),
        wallet: res.wallet, signature: res.signature,
      });
      fetch("/api/launch/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mint: res.mint }),
      }).catch(() => {});
      router.push(`/token/${res.mint}?source=pulse`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Launch failed");
      setPhase("form");
      setShake((n) => n + 1);
      failed();
    }
  };

  const copyMint = async () => {
    if (!result) return;
    await navigator.clipboard.writeText(result.mint);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const glass = isDark ? "bg-white/[0.06]" : "bg-black/[0.04]";
  const muted = isDark ? "text-white/45" : "text-black/45";
  const field = `w-full bg-transparent outline-none ${isDark ? "text-white placeholder-white/30" : "text-gray-900 placeholder-black/30"}`;
  const chip = (on: boolean) =>
    `press h-10 flex-1 rounded-full text-[14px] font-semibold tabular-nums transition-colors ${
      on ? "bg-[#D4785A] text-white" : isDark ? "bg-white/[0.06] text-white/70" : "bg-black/[0.04] text-black/70"
    }`;
  const section = `px-1 text-[15px] font-semibold`;

  const busy = phase === "uploading" || phase === "signing";
  const feeNum = Number(creatorFee);
  const buyNum = Number(devBuy);

  return (
    <div className={`mx-auto max-w-md pb-4 ${isDark ? "text-white" : "text-gray-900"}`}>
      <div className="px-1 pt-1">
        <h1 className="text-[32px] font-bold leading-tight tracking-tight">Launch</h1>
      </div>

      {!configured && !isDemo && (
        <div className={`mt-4 rounded-2xl px-4 py-3 text-sm ${glass} ${muted}`}>
          Launching is not switched on yet. It needs an IPFS key (PINATA_JWT) on the server.
        </div>
      )}

      {phase === "done" && result ? (
        <div className="mt-10 flex flex-col items-center text-center">
          <div className={`relative h-28 w-28 overflow-hidden rounded-full ${glass}`}>
            {preview && <Image src={preview} alt="" fill className="object-cover" unoptimized />}
          </div>
          <div className="mt-4 text-2xl font-bold">{name} is live</div>
          <button onClick={copyMint} className={`press mt-3 flex items-center gap-2 rounded-full px-4 h-10 text-[14px] tabular-nums ${glass}`}>
            {copied ? <Check className="h-4 w-4 text-up" /> : <Copy className={`h-4 w-4 ${muted}`} />}
            {shortenAddress(result.mint, 4)}
          </button>
          <div className="mt-8 flex w-full gap-2.5">
            {result.explorerUrl && (
              <a href={result.explorerUrl} target="_blank" rel="noopener noreferrer" className={`press flex h-14 flex-1 items-center justify-center gap-1.5 rounded-full text-[16px] font-semibold ${glass}`}>
                Transaction <ExternalLink className="h-4 w-4" />
              </a>
            )}
            <button onClick={() => router.push(`/token/${result.mint}?source=pulse`)} className="press h-14 flex-1 rounded-full text-[16px] font-semibold bg-[#D4785A] text-white">
              Open coin
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* The coin, the way it will look: picture, then name and ticker on the page */}
          <div className="mt-6 flex flex-col items-center">
            <button
              onClick={() => fileRef.current?.click()}
              aria-label={preview ? "Change image" : "Add image"}
              className={`press relative h-28 w-28 rounded-full ${glass}`}
            >
              <span className="absolute inset-0 overflow-hidden rounded-full flex items-center justify-center">
                {preview ? <Image src={preview} alt="" fill className="object-cover" unoptimized /> : <Camera className={`h-7 w-7 ${muted}`} />}
              </span>
              {preview && (
                <span className={`absolute -bottom-0.5 -right-0.5 flex h-8 w-8 items-center justify-center rounded-full ring-4 ${isDark ? "bg-[#2a2a2a] text-white ring-black" : "bg-white text-black shadow ring-gray-50"}`}>
                  <Pencil className="h-3.5 w-3.5" />
                </span>
              )}
            </button>
            <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => onPickImage(e.target.files?.[0] ?? null)} />
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={32}
              placeholder="Coin name"
              aria-label="Name"
              className={`${field} mt-5 text-center text-[28px] font-bold tracking-tight`}
            />
            <div className="mt-1 flex items-center justify-center">
              <span className={`text-[17px] font-semibold ${symbol ? "" : muted}`}>$</span>
              <input
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.toUpperCase().replace(/\s/g, ""))}
                maxLength={13}
                placeholder="TICKER"
                aria-label="Ticker"
                style={{ width: `${Math.max(6, symbol.length + 1)}ch` }}
                className={`${field} text-[17px] font-semibold`}
              />
            </div>
          </div>

          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={500}
            rows={3}
            placeholder="Description"
            aria-label="Description"
            className={`${field} mt-6 resize-none rounded-2xl px-4 py-3.5 text-[15px] ${glass}`}
          />

          {/* Socials, one glass row each */}
          <div className="mt-3 space-y-2">
            {([
              { v: twitter, set: setTwitter, ph: "X link", icon: <XLogo className="h-4 w-4" /> },
              { v: telegram, set: setTelegram, ph: "Telegram link", icon: <TgPlane className="h-4 w-4" /> },
              { v: website, set: setWebsite, ph: "Website", icon: <Globe className="h-4 w-4" /> },
            ] as const).map((r) => (
              <label key={r.ph} className={`flex h-12 items-center gap-3 rounded-2xl px-4 ${glass}`}>
                <span className={r.v ? "" : muted}>{r.icon}</span>
                <input value={r.v} onChange={(e) => r.set(e.target.value)} placeholder={r.ph} inputMode="url" autoCapitalize="none" className={`${field} text-[15px]`} />
              </label>
            ))}
          </div>

          <div className="mt-7">
            <div className={section}>Creator fee</div>
            <div className="mt-2.5 flex gap-2">
              {FEE_CHOICES.filter((f) => f * 100 <= MAX_CREATOR_FEE_BPS).map((f) => (
                <button key={f} onClick={() => { setCustomFee(false); setCreatorFee(String(f)); }} className={chip(!customFee && feeNum === f)}>{f}%</button>
              ))}
              {customFee ? (
                <label className={`${chip(true)} flex items-center justify-center`}>
                  <input
                    autoFocus
                    inputMode="decimal"
                    value={creatorFee}
                    onChange={(e) => {
                      const v = e.target.value.replace(",", ".");
                      if (/^\d{0,2}(\.\d{0,2})?$/.test(v)) setCreatorFee(v);
                    }}
                    aria-label="Custom creator fee"
                    className="w-[3ch] min-w-0 bg-transparent text-right text-white outline-none"
                    style={{ width: `${Math.max(1, creatorFee.length)}ch` }}
                  />
                  <span>%</span>
                </label>
              ) : (
                <button onClick={() => { setCustomFee(true); setCreatorFee(""); }} className={chip(false)}>Custom</button>
              )}
            </div>
          </div>

          <div className="mt-7">
            <div className={section}>Initial buy</div>
            <label className={`mt-2.5 flex h-16 items-center gap-2 rounded-2xl px-4 ${glass}`}>
              <input
                type="number"
                inputMode="decimal"
                min={MIN_DEV_BUY_SOL}
                max={10}
                step={0.01}
                value={devBuy}
                onChange={(e) => setDevBuy(e.target.value)}
                aria-label="Initial buy in SOL"
                className={`${field} text-[28px] font-bold tabular-nums`}
              />
              <span className={`text-[17px] font-semibold ${muted}`}>SOL</span>
            </label>
            <div className="mt-2 flex gap-2">
              {BUY_CHOICES.map((b) => (
                <button key={b} onClick={() => setDevBuy(String(b))} className={chip(buyNum === b)}>{b} SOL</button>
              ))}
            </div>
          </div>

          {error && <p className="mt-5 px-1 text-center text-[14px] text-down">{error}</p>}

          <div className="mt-7">
            <SlideToConfirm
              label={phase === "uploading" ? "Uploading…" : phase === "signing" ? "Launching…" : "Slide to launch"}
              onConfirm={launch}
              pending={busy}
              disabled={busy}
              isDark={isDark}
              shake={shake}
            />
          </div>
        </>
      )}
    </div>
  );
}

"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  Copy,
  Check,
  ArrowDownLeft,
  ArrowUpRight,
  RefreshCw,
  CreditCard,
  Repeat,
} from "lucide-react";
import { useMobileWalletStore, accountName } from "@/stores/mobileWalletStore";
import { useThemeStore } from "@/stores/themeStore";
import { shortenAddress } from "@/lib/wallet";
import { pickPhoto } from "@/lib/pickPhoto";
import { useWalletValue } from "@/lib/useWalletValue";
import { OnrampModal } from "@/components/onramp/OnrampModal";
import { WalletOnboarding } from "@/components/wallet/WalletOnboarding";
import { ArrowDownToLine, QrCode, KeyRound, Plus, Pencil, ChevronDown, Download, Trash2 } from "lucide-react";
import { ExportKeySheet } from "@/components/wallet/ExportKeySheet";
import { SendSheet } from "@/components/wallet/SendSheet";
import { SwapSheet } from "@/components/wallet/SwapSheet";
import { ReceiveSheet } from "@/components/wallet/ReceiveSheet";
import { Sheet } from "@/components/ui/Sheet";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const STABLES = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);
/** Token amount: 2 decimals in the thousands, 4 above 1, 5 below. */
function fmtAmount(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 2 : n >= 1 ? 4 : 5 });
}

interface BalanceResponse {
  walletAddress: string;
  sol: {
    mint: string;
    balance: string;
    uiBalance: number;
    decimals: number;
    priceUsd?: number | null;
    valueUsd?: number | null;
  };
  tokens: Array<{
    mint: string;
    balance: string;
    uiBalance: number;
    decimals: number;
    symbol?: string;
    name?: string;
    logoUri?: string;
    valueUsd?: number | null;
  }>;
  totalValueUsd?: number | null;
}

/** The account's photo, else the default: a white silhouette on matte orange. */
/** A coin logo that retries a failed load (2s, 4s, 8s… up to 30s) instead of giving up. */
function CoinImg({ src }: { src: string }) {
  const [tries, setTries] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => { setTries(0); setFailed(false); }, [src]);
  useEffect(() => {
    if (!failed) return;
    const id = setTimeout(() => { setFailed(false); setTries((n) => n + 1); }, Math.min(30_000, 2000 * 2 ** tries));
    return () => clearTimeout(id);
  }, [failed, tries]);
  if (failed) return null;
  const url = tries ? `${src}${src.includes("?") ? "&" : "?"}r=${tries}` : src;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt="" className="absolute inset-0 h-full w-full object-cover" onError={() => setFailed(true)} />;
}

function Avatar({ src, className }: { src?: string; className: string }) {
  return (
    <span className={`relative shrink-0 overflow-hidden rounded-full bg-[#D4785A] ${className}`}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" className="absolute inset-0 h-full w-full object-cover" />
      ) : (
        <svg viewBox="0 0 40 40" aria-hidden className="absolute inset-0 h-full w-full" fill="white" fillOpacity={0.85}>
          <circle cx="20" cy="15.5" r="7" />
          <path d="M4.5 41c0-8.6 6.9-14.5 15.5-14.5S35.5 32.4 35.5 41z" />
        </svg>
      )}
    </span>
  );
}

export default function WalletPage() {
  const router = useRouter();
  const { wallet, accounts, switchAccount, renameAccount, setAccountAvatar } = useMobileWalletStore();
  const { isDark } = useThemeStore();

  // Account management
  const [exportOpen, setExportOpen] = useState(false);
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [onboardStart, setOnboardStart] = useState<"create" | "import" | undefined>(undefined);

  const [swapOpen, setSwapOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [accStep, setAccStep] = useState<"list" | "add">("list");
  const [accDir, setAccDir] = useState<"fwd" | "back" | null>(null);
  const [buyOpen, setBuyOpen] = useState(false);
  const [cryptoOpen, setCryptoOpen] = useState(false);
  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  // 24h change per coin, for the green/red dollar move under each value.
  const view = useWalletValue(wallet?.publicKey);
  const [listTab, setListTab] = useState<"tokens" | "holdings">("tokens");
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!wallet) router.push("/");
  }, [wallet, router]);

  // Deep links from the home screen: /wallet?panel=swap|withdraw|deposit
  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get("panel");
    if (p === "swap") setSwapOpen(true);
    else if (p === "withdraw" || p === "send") setSendOpen(true);
    else if (p === "deposit") setBuyOpen(true);
  }, []);

  const fetchBalance = useCallback(async () => {
    if (!wallet) return;
    try {
      const res = await fetch(`/api/trading/balance?address=${wallet.publicKey}`);
      if (res.ok) setBalance(await res.json());
    } catch (err) {
      console.error("Failed to fetch balance:", err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [wallet]);

  useEffect(() => {
    fetchBalance();
  }, [fetchBalance]);

  // A coin still missing its name or logo (a price source timed out) is asked about
  // again until it fills in: 3s, 6s, 12s… capped at 30s.
  const [retry, setRetry] = useState(0);
  const unresolved = (balance?.tokens || []).some((t) => t.uiBalance > 0 && (!t.symbol || !t.logoUri));
  useEffect(() => {
    if (!unresolved) { setRetry(0); return; }
    const id = setTimeout(() => { setRetry((n) => n + 1); fetchBalance(); }, Math.min(30_000, 3000 * 2 ** retry));
    return () => clearTimeout(id);
  }, [unresolved, retry, fetchBalance]);

  const handleRefresh = () => {
    setRefreshing(true);
    fetchBalance();
  };

  const copyAddress = async () => {
    if (wallet?.publicKey) {
      await navigator.clipboard.writeText(wallet.publicKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const changePhoto = async (publicKey: string) => {
    const url = await pickPhoto(256);
    if (url) setAccountAvatar(publicKey, url);
  };

  const openAccounts = () => {
    setAccStep("list");
    setAccDir(null);
    setEditing(null);
    setAccountsOpen(true);
  };
  const goAccStep = (s: "list" | "add") => {
    setAccDir(s === "add" ? "fwd" : "back");
    setAccStep(s);
    setEditing(null);
  };
  const startAdd = (start: "create" | "import") => {
    setAccountsOpen(false);
    setOnboardStart(start);
    setOnboardOpen(true);
  };

  if (!wallet) return null;

  const totalUsd = balance?.totalValueUsd;
  const changeByMint = new Map((view?.holdings || []).map((h) => [h.mint, h.changePct] as const));
  const allRows = [
    ...(balance ? [{ mint: SOL_MINT, symbol: "SOL", name: "Solana", logo: "/solana-logo.png", amount: balance.sol.uiBalance, valueUsd: balance.sol.valueUsd ?? null }] : []),
    ...(balance?.tokens || [])
      .filter((t) => t.uiBalance > 0)
      .map((t) => ({ mint: t.mint, symbol: t.symbol || shortenAddress(t.mint, 4), name: t.name || t.symbol || shortenAddress(t.mint, 4), logo: t.logoUri || null, amount: t.uiBalance, valueUsd: t.valueUsd ?? null }))
      .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0)),
  ];
  // Tokens: everything in the wallet. Holdings: the coins you're trading, no SOL or stables.
  const tokenRows = listTab === "tokens" ? allRows : allRows.filter((t) => t.mint !== SOL_MINT && !STABLES.has(t.mint));
  const muted = isDark ? "text-white/45" : "text-black/45";
  const row = isDark ? "bg-white/[0.06]" : "bg-black/[0.04]";
  const rowActive = isDark ? "bg-white/[0.11]" : "bg-black/[0.08]";
  const iconCircle = isDark ? "bg-white/10 text-white" : "bg-black/[0.06] text-black";
  const badgeTone = `pointer-events-none absolute rounded-full flex items-center justify-center ring-2 transition-opacity ${
    isDark ? "bg-[#2a2a2a] text-white" : "bg-white text-black shadow"
  }`;
  const badge = `${badgeTone} -bottom-0.5 -right-0.5 h-6 w-6 ${isDark ? "ring-[#0a0a0a]" : "ring-gray-50"}`;
  const badgeSm = `${badgeTone} -bottom-1 -right-1 h-5 w-5 ${isDark ? "ring-[#111]" : "ring-white"}`;

  return (
    <div className={`mx-auto max-w-md pb-6 ${isDark ? "text-white" : "text-gray-900"}`}>
      {/* Profile: the account, tap to switch; tap the photo to change it */}
      <div className="flex items-center gap-3 pt-2">
        <button onClick={() => changePhoto(wallet.publicKey)} aria-label="Change photo" className="group press relative shrink-0 rounded-full">
          <Avatar src={wallet.avatar} className="block h-14 w-14" />
          <span className={`${badge} opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100`}>
            <Pencil className="h-3 w-3" />
          </span>
        </button>
        <div className="flex-1 min-w-0">
          <button onClick={openAccounts} className="flex items-center gap-1 text-xl font-semibold leading-tight">
            <span className="truncate">{accountName(wallet, accounts)}</span>
            <ChevronDown className={`h-4 w-4 shrink-0 ${isDark ? "text-white/45" : "text-black/45"}`} />
          </button>
          <button onClick={copyAddress} className={`mt-0.5 flex items-center gap-1 text-xs font-mono ${isDark ? "text-white/45" : "text-black/45"}`}>
            {shortenAddress(wallet.publicKey, 4)}
            {copied ? <Check className="h-3 w-3 text-up" /> : <Copy className="h-3 w-3" />}
          </button>
        </div>
        <button onClick={handleRefresh} aria-label="Refresh" className={`p-2 rounded-full ${isDark ? "hover:bg-white/10" : "hover:bg-black/10"}`}>
          <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""} ${isDark ? "text-white/45" : "text-black/45"}`} />
        </button>
      </div>

      {/* Balance */}
      <div className="mt-6">
        {loading ? (
          <div className={`h-10 w-40 rounded-lg animate-pulse ${isDark ? "bg-white/10" : "bg-black/10"}`} />
        ) : (
          <p className="text-4xl font-bold tracking-tight tabular-nums">
            {totalUsd != null
              ? `$${totalUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : `${balance?.sol.uiBalance.toFixed(4) || "0"} SOL`}
          </p>
        )}
      </div>

      {/* Actions: round buttons with labels, Deposit the one solid orange */}
      <div className="mt-6 grid grid-cols-4">
        {([
          ["deposit", "Deposit", ArrowDownToLine],
          ["send", "Send", ArrowUpRight],
          ["swap", "Swap", Repeat],
          ["receive", "Receive", QrCode],
        ] as const).map(([id, label, Icon]) => (
          <button
            key={id}
            onClick={() => {
              if (id === "deposit") setBuyOpen(true);
              else if (id === "send") setSendOpen(true);
              else if (id === "receive") setReceiveOpen(true);
              else setSwapOpen(true);
            }}
            className="press flex flex-col items-center gap-2"
          >
            <span
              className={`h-14 w-14 rounded-full flex items-center justify-center ${
                id === "deposit" ? "bg-[#D4785A] text-white" : isDark ? "bg-white/[0.08] text-white" : "bg-black/[0.05] text-black"
              }`}
            >
              <Icon className="h-6 w-6" />
            </span>
            <span className={`text-[13px] font-semibold ${isDark ? "text-white/85" : "text-black/80"}`}>{label}</span>
          </button>
        ))}
      </div>

      {/* Tokens: SOL first, then holdings by value */}
      <div className="mt-8">
        <div className="flex items-center gap-4 px-1">
          {(["tokens", "holdings"] as const).map((k) => (
            <button key={k} onClick={() => setListTab(k)} className={`text-lg font-semibold transition-colors ${listTab === k ? "" : isDark ? "text-white/35" : "text-black/35"}`}>
              {k === "tokens" ? "Tokens" : "Holdings"}
            </button>
          ))}
        </div>
        <div className="mt-3 space-y-2">
          {tokenRows.length === 0 ? (
            <p className={`py-10 text-center text-sm ${isDark ? "text-white/45" : "text-black/45"}`}>{listTab === "tokens" ? "No tokens" : "No holdings"}</p>
          ) : tokenRows.map((t) => {
            const pct = changeByMint.get(t.mint);
            const delta = pct != null && t.valueUsd != null ? t.valueUsd - t.valueUsd / (1 + pct / 100) : null;
            const muted = isDark ? "text-white/45" : "text-black/45";
            return (
              <button
                key={t.mint}
                onClick={() => { if (t.mint !== SOL_MINT) router.push(`/token/${t.mint}?source=pulse`); }}
                className={`press w-full flex items-center gap-3 rounded-2xl px-3.5 py-3 text-left ${isDark ? "bg-white/[0.06]" : "bg-black/[0.04]"}`}
              >
                <div className={`relative h-11 w-11 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-sm font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}>
                  {t.symbol.charAt(0)}
                  {t.logo && <CoinImg src={t.logo} />}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-[15px] font-semibold truncate">{t.name}</p>
                  <p className={`text-[13px] tabular-nums truncate ${muted}`}>{fmtAmount(t.amount)} {t.symbol}</p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="text-[15px] font-semibold tabular-nums">{t.valueUsd != null ? `$${t.valueUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "–"}</p>
                  {delta != null && Math.abs(delta) >= 0.005 && (
                    <p className={`text-[13px] tabular-nums ${delta >= 0 ? "text-up" : "text-down"}`}>{delta >= 0 ? "+" : "-"}${Math.abs(delta).toFixed(2)}</p>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Accounts on this device */}
      <Sheet
        open={accountsOpen}
        onClose={() => setAccountsOpen(false)}
        title={accStep === "add" ? "Add account" : "Accounts"}
        onBack={accStep === "add" ? () => goAccStep("list") : undefined}
        className="overflow-x-hidden"
      >
        <div key={accStep} className={accDir === "fwd" ? "sheet-step-fwd" : accDir === "back" ? "sheet-step-back" : ""}>
          {accStep === "list" ? (
            <div className="space-y-2 pt-1">
              {accounts.map((a) => {
                const active = a.publicKey === wallet.publicKey;
                return editing === a.publicKey ? (
                  <div key={a.publicKey} className={`rounded-2xl px-4 py-3 ${rowActive}`}>
                    <form
                      onSubmit={(e) => { e.preventDefault(); renameAccount(a.publicKey, draft); setEditing(null); }}
                      className="flex items-center gap-3"
                    >
                      <button type="button" onClick={() => changePhoto(a.publicKey)} aria-label="Change photo" className="press relative shrink-0 rounded-full">
                        <Avatar src={a.avatar} className="block h-10 w-10" />
                        <span className={`${badgeSm}`}><Pencil className="h-2.5 w-2.5" /></span>
                      </button>
                      <input
                        autoFocus
                        value={draft}
                        maxLength={24}
                        onChange={(e) => setDraft(e.target.value)}
                        onBlur={() => renameAccount(a.publicKey, draft)}
                        placeholder={accountName({ ...a, name: undefined }, accounts)}
                        className={`flex-1 min-w-0 bg-transparent outline-none text-[15px] font-semibold ${isDark ? "text-white placeholder-white/30" : "text-black placeholder-black/30"}`}
                      />
                      <button type="submit" aria-label="Done" className={`press h-8 w-8 shrink-0 rounded-full flex items-center justify-center ${iconCircle}`}>
                        <Check className="h-4 w-4" />
                      </button>
                    </form>
                    {a.avatar && (
                      <button
                        type="button"
                        onClick={() => setAccountAvatar(a.publicKey, null)}
                        className="press mt-2 w-full flex items-center gap-3 py-1.5 text-left text-sm font-medium text-down"
                      >
                        <span className="h-10 w-10 shrink-0 flex items-center justify-center"><Trash2 className="h-4 w-4" /></span>
                        Remove photo
                      </button>
                    )}
                  </div>
                ) : (
                  <button
                    key={a.publicKey}
                    onClick={() => { if (!active) { switchAccount(a.publicKey); setBalance(null); setLoading(true); } setAccountsOpen(false); }}
                    className={`press w-full flex items-center gap-3 px-4 py-3.5 rounded-2xl text-left ${active ? rowActive : row}`}
                  >
                    <Avatar src={a.avatar} className="h-10 w-10" />
                    <span className="flex-1 min-w-0">
                      <span className="block text-[15px] font-semibold truncate">{accountName(a, accounts)}</span>
                      <span className={`block text-[13px] font-mono ${muted}`}>{shortenAddress(a.publicKey, 4)}</span>
                    </span>
                    <span
                      role="button"
                      aria-label="Edit"
                      onClick={(e) => { e.stopPropagation(); setDraft(a.name || ""); setEditing(a.publicKey); }}
                      className={`p-2 rounded-full transition-colors ${isDark ? "text-white/30 hover:text-white/70 hover:bg-white/10" : "text-black/30 hover:text-black/70 hover:bg-black/5"}`}
                    >
                      <Pencil className="h-4 w-4" />
                    </span>
                    {active && <Check className="h-5 w-5 shrink-0" strokeWidth={2.5} />}
                  </button>
                );
              })}

              <button onClick={() => goAccStep("add")} className={`press w-full flex items-center gap-3 px-4 py-3.5 rounded-2xl text-left ${row}`}>
                <span className={`h-10 w-10 shrink-0 rounded-full flex items-center justify-center ${iconCircle}`}><Plus className="h-5 w-5" /></span>
                <span className="text-[15px] font-semibold">Add account</span>
              </button>
            </div>
          ) : (
            <div className="space-y-2 pt-1">
              {([
                ["create", "Create new account", Plus],
                ["import", "Import recovery phrase", Download],
              ] as const).map(([id, label, Icon]) => (
                <button key={id} onClick={() => startAdd(id)} className={`press w-full flex items-center gap-3 px-4 py-4 rounded-2xl text-left ${row}`}>
                  <span className={`h-10 w-10 shrink-0 rounded-full flex items-center justify-center ${iconCircle}`}><Icon className="h-5 w-5" /></span>
                  <span className="text-[15px] font-semibold">{label}</span>
                </button>
              ))}
              <button onClick={() => setAccountsOpen(false)} className={`press !mt-4 w-full py-4 rounded-full text-[15px] font-semibold ${iconCircle}`}>
                Close
              </button>
            </div>
          )}
        </div>
      </Sheet>

      <ExportKeySheet open={exportOpen} onClose={() => setExportOpen(false)} isDark={isDark} />
      <ReceiveSheet address={wallet.publicKey} open={receiveOpen} onClose={() => setReceiveOpen(false)} isDark={isDark} />

      {/* Create / import another wallet (reuses onboarding) */}
      <WalletOnboarding isOpen={onboardOpen} start={onboardStart} onClose={() => { setOnboardOpen(false); setOnboardStart(undefined); fetchBalance(); }} />

      {/* Token holdings intentionally live in the Portfolio (Positions), not here. */}

      <OnrampModal
        isOpen={buyOpen}
        onClose={() => {
          setBuyOpen(false);
          fetchBalance();
        }}
      />

      <SendSheet isOpen={sendOpen} onClose={() => setSendOpen(false)} balance={balance} onSent={fetchBalance} />
      <SwapSheet open={swapOpen} onClose={() => setSwapOpen(false)} balance={balance} onSwapped={fetchBalance} />
    </div>
  );
}

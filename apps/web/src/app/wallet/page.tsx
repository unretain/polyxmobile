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
import { useDemoStore } from "@/stores/demoStore";
import { useThemeStore } from "@/stores/themeStore";
import { shortenAddress } from "@/lib/wallet";
import { executeClientWithdraw } from "@/lib/mobileSwap";
import { SwapPanel } from "@/components/trading/SwapPanel";
import { OnrampModal } from "@/components/onramp/OnrampModal";
import { WalletOnboarding } from "@/components/wallet/WalletOnboarding";
import { KeyRound, Plus, User, Pencil, ChevronDown, MoreHorizontal } from "lucide-react";
import { ExportKeySheet } from "@/components/wallet/ExportKeySheet";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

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


export default function WalletPage() {
  const router = useRouter();
  const { wallet, accounts, switchAccount, renameAccount } = useMobileWalletStore();
  const { isDark } = useThemeStore();

  // Account management
  const [exportOpen, setExportOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [onboardOpen, setOnboardOpen] = useState(false);

  const [panel, setPanel] = useState<"swap" | "withdraw" | null>(null);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [buyOpen, setBuyOpen] = useState(false);
  const [cryptoOpen, setCryptoOpen] = useState(false);
  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Withdraw state
  const [destinationAddress, setDestinationAddress] = useState("");
  const [amount, setAmount] = useState("");
  const [selectedToken, setSelectedToken] = useState<string>(SOL_MINT);
  const [withdrawing, setWithdrawing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (!wallet) router.push("/");
  }, [wallet, router]);

  // Deep links from the home screen: /wallet?panel=swap|withdraw|deposit
  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get("panel");
    if (p === "swap" || p === "withdraw") setPanel(p);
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

  const handleWithdraw = async () => {
    if (!destinationAddress || !amount) return;
    setWithdrawing(true);
    setError(null);
    setSuccess(null);
    try {
      // Demo (App Review account): the paper wallet pays it out; nothing is signed.
      const demo = useDemoStore.getState();
      if (demo.isDemo) {
        const isSol = selectedToken === SOL_MINT;
        if (!demo.paperWithdraw(isSol ? null : selectedToken, parseFloat(amount))) throw new Error("Not enough balance");
        setSuccess("Withdrawal successful!");
        setAmount("");
        setDestinationAddress("");
        fetchBalance();
        return;
      }
      // Non-custodial: sign the transfer on this device. The server never holds keys.
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();
      if (mnemonic) {
        const isSol = selectedToken === SOL_MINT;
        const decimals = isSol
          ? 9
          : balance?.tokens.find((t) => t.mint === selectedToken)?.decimals ?? 6;
        await executeClientWithdraw(
          mnemonic,
          destinationAddress,
          parseFloat(amount),
          isSol ? null : selectedToken,
          decimals
        );
        setSuccess("Withdrawal successful!");
        setAmount("");
        setDestinationAddress("");
        fetchBalance();
        return;
      }
      throw new Error("Wallet locked, re-import your recovery phrase in Settings to withdraw.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Withdrawal failed");
    } finally {
      setWithdrawing(false);
    }
  };

  const getSelectedBalance = () => {
    if (!balance) return 0;
    if (selectedToken === SOL_MINT) return balance.sol.uiBalance;
    return balance.tokens.find((t) => t.mint === selectedToken)?.uiBalance || 0;
  };

  if (!wallet) return null;

  const card = `rounded-2xl border ${isDark ? "bg-white/5 border-white/10" : "bg-white border-black/10"}`;
  const input = `w-full px-4 py-3 rounded-xl border outline-none ${
    isDark
      ? "bg-black/30 text-white border-white/10 focus:border-[#D4785A]/50"
      : "bg-gray-100 text-black border-black/10 focus:border-[#D4785A]/50"
  }`;
  const totalUsd = balance?.totalValueUsd;

  return (
    <div className={`mx-auto max-w-md pb-6 ${isDark ? "text-white" : "text-gray-900"}`}>
      {/* Profile: the account, tap to switch */}
      <div className="flex items-center gap-3 pt-2">
        <div className={`h-14 w-14 shrink-0 rounded-full flex items-center justify-center ${isDark ? "bg-white/10 text-white/60" : "bg-black/10 text-black/50"}`}>
          <User className="h-7 w-7" />
        </div>
        <div className="flex-1 min-w-0">
          <button onClick={() => setAccountsOpen(true)} className="flex items-center gap-1 text-xl font-semibold leading-tight">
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

      {/* Cash: SOL, with deposit (+) and everything else (more) */}
      <div className="relative mt-6 flex items-center gap-3">
        <div className={`h-10 w-10 shrink-0 rounded-full overflow-hidden ${isDark ? "bg-white/10" : "bg-black/10"}`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/solana-logo.png" alt="" className="h-full w-full object-cover" />
        </div>
        <div className="flex-1 min-w-0">
          <p className={`text-xs ${isDark ? "text-white/45" : "text-black/45"}`}>SOL</p>
          <p className="text-base font-semibold tabular-nums">
            {(balance?.sol.uiBalance ?? 0).toFixed(4)}
            {balance?.sol.valueUsd != null && <span className={`ml-1.5 text-sm font-normal ${isDark ? "text-white/45" : "text-black/45"}`}>${balance.sol.valueUsd.toFixed(2)}</span>}
          </p>
        </div>
        <button onClick={() => setBuyOpen(true)} aria-label="Deposit" className="press h-11 w-11 rounded-full flex items-center justify-center bg-[#D4785A] text-white">
          <Plus className="h-5 w-5" />
        </button>
        <button onClick={() => setMoreOpen((o) => !o)} aria-label="More" className={`press h-11 w-11 rounded-full flex items-center justify-center ${isDark ? "bg-white/[0.08] text-white" : "bg-black/[0.06] text-black"}`}>
          <MoreHorizontal className="h-5 w-5" />
        </button>
        {moreOpen && (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setMoreOpen(false)} />
            <div className={`absolute right-0 top-12 z-30 w-48 rounded-2xl border p-1 shadow-2xl backdrop-blur-xl ${isDark ? "bg-[#1a1a1a]/95 border-white/10" : "bg-white/95 border-black/10"}`}>
              {([
                ["swap", "Swap", Repeat],
                ["withdraw", "Withdraw", ArrowUpRight],
                ["export", "Export key", KeyRound],
              ] as const).map(([id, label, Icon]) => (
                <button
                  key={id}
                  onClick={() => { setMoreOpen(false); if (id === "export") setExportOpen(true); else setPanel(panel === id ? null : id); }}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm text-left ${isDark ? "hover:bg-white/[0.06]" : "hover:bg-black/[0.04]"}`}
                >
                  <Icon className={`h-4 w-4 ${isDark ? "text-white/45" : "text-black/45"}`} />
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="mt-4 space-y-4">
      {/* Swap panel, SOL ⇄ USDC on Jupiter, signed on-device */}
      {panel === "swap" && <SwapPanel />}

      {/* Withdraw panel */}
      {panel === "withdraw" && (
        <div className={`${card} p-6 space-y-4`}>
          <div>
            <label className={`text-sm mb-2 block ${isDark ? "text-white/50" : "text-black/50"}`}>Token</label>
            <select value={selectedToken} onChange={(e) => setSelectedToken(e.target.value)} className={input}>
              <option value={SOL_MINT}>SOL ({balance?.sol.uiBalance.toFixed(4) || 0})</option>
              {balance?.tokens.map((token) => (
                <option key={token.mint} value={token.mint}>
                  {token.symbol || `${token.mint.slice(0, 4)}…${token.mint.slice(-4)}`} ({token.uiBalance.toFixed(4)})
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className={`flex justify-between text-sm mb-2 ${isDark ? "text-white/50" : "text-black/50"}`}>
              <label>Amount</label>
              <span>Balance: {getSelectedBalance().toFixed(4)}</span>
            </div>
            <div className="flex gap-2">
              <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" className={input} />
              <button
                onClick={() => {
                  const bal = getSelectedBalance();
                  // Leave ~0.00001 SOL so the transfer can pay its own network fee.
                  const max = selectedToken === SOL_MINT ? Math.max(0, bal - 0.00001) : bal;
                  setAmount(max.toString());
                }}
                className={`px-4 py-3 rounded-xl font-medium ${
                  isDark ? "bg-white/10 text-white/60 hover:bg-white/15" : "bg-black/10 text-black/60 hover:bg-black/15"
                }`}
              >
                MAX
              </button>
            </div>
          </div>

          <div>
            <label className={`text-sm mb-2 block ${isDark ? "text-white/50" : "text-black/50"}`}>Destination Address</label>
            <input
              type="text"
              value={destinationAddress}
              onChange={(e) => setDestinationAddress(e.target.value)}
              placeholder="Solana wallet address..."
              className={`${input} font-mono text-sm`}
            />
          </div>

          {error && <div className="p-3 bg-down/10 border border-down/20 rounded-xl text-down text-sm">{error}</div>}
          {success && <div className="p-3 bg-up/10 border border-up/20 rounded-xl text-up text-sm">{success}</div>}

          <button
            onClick={handleWithdraw}
            disabled={!destinationAddress || !amount || withdrawing}
            className={`w-full py-3 rounded-xl font-medium transition-colors ${
              !destinationAddress || !amount || withdrawing
                ? isDark ? "bg-white/10 text-white/40 cursor-not-allowed" : "bg-black/10 text-black/40 cursor-not-allowed"
                : "bg-[#D4785A] text-white hover:bg-[#DE8A6E]"
            }`}
          >
            {withdrawing ? (
              <span className="flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin" />
                Withdrawing...
              </span>
            ) : (
              "Withdraw"
            )}
          </button>
        </div>
      )}

      </div>

      {/* Holdings */}
      <div className="mt-8">
        <p className="px-1 text-sm font-semibold">Holdings</p>
        <div className="mt-2 space-y-0.5">
          {(balance?.tokens || []).filter((t) => t.uiBalance > 0).length === 0 ? (
            <p className={`py-10 text-center text-sm ${isDark ? "text-white/45" : "text-black/45"}`}>No positions</p>
          ) : (
            (balance?.tokens || [])
              .filter((t) => t.uiBalance > 0)
              .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0))
              .map((t) => (
                <button
                  key={t.mint}
                  onClick={() => router.push(`/token/${t.mint}?source=pulse`)}
                  className={`press w-full flex items-center gap-3 px-1 py-2.5 rounded-xl text-left ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
                >
                  <div className={`relative h-9 w-9 shrink-0 overflow-hidden rounded-full flex items-center justify-center text-xs font-bold ${isDark ? "bg-white/10 text-white/50" : "bg-black/10 text-black/50"}`}>
                    {(t.symbol || "?").charAt(0)}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {t.logoUri && <img src={t.logoUri} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold truncate">{t.symbol || shortenAddress(t.mint, 4)}</p>
                    <p className={`text-xs tabular-nums ${isDark ? "text-white/45" : "text-black/45"}`}>
                      {t.uiBalance >= 1e6 ? `${(t.uiBalance / 1e6).toFixed(2)}M` : t.uiBalance >= 1e3 ? `${(t.uiBalance / 1e3).toFixed(1)}K` : t.uiBalance.toFixed(2)}
                    </p>
                  </div>
                  <p className="text-sm font-mono tabular-nums">{t.valueUsd != null ? `$${t.valueUsd.toFixed(2)}` : "–"}</p>
                </button>
              ))
          )}
        </div>
      </div>

      {/* Accounts on this device */}
      {accountsOpen && (
        <div className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center sm:p-4">
          <div className={`absolute inset-0 backdrop-blur-sm ${isDark ? "bg-black/60" : "bg-black/40"}`} onClick={() => setAccountsOpen(false)} />
          <div className={`relative w-full sm:max-w-md max-h-[80dvh] overflow-y-auto rounded-t-3xl sm:rounded-2xl border p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] space-y-3 ${isDark ? "bg-[#111] border-white/10" : "bg-white border-black/10"}`}>
            <h2 className="text-lg font-semibold px-1">Accounts</h2>
            {/* Switch between wallets on this device */}
            {accounts.length > 0 && (
              <div className="space-y-1">
                {accounts.map((a) => editing === a.publicKey ? (
                  <form
                    key={a.publicKey}
                    onSubmit={(e) => { e.preventDefault(); renameAccount(a.publicKey, draft); setEditing(null); }}
                    className={`flex items-center gap-2.5 px-3 py-2 rounded-xl border ${isDark ? "border-[#D4785A]/50" : "border-[#D4785A]/60"}`}
                  >
                    <User className={`h-4 w-4 ${isDark ? "text-white/40" : "text-black/40"}`} />
                    <input
                      autoFocus
                      value={draft}
                      maxLength={24}
                      onChange={(e) => setDraft(e.target.value)}
                      onBlur={() => { renameAccount(a.publicKey, draft); setEditing(null); }}
                      placeholder={accountName({ ...a, name: undefined }, accounts)}
                      className={`flex-1 min-w-0 bg-transparent outline-none text-sm ${isDark ? "text-white placeholder-white/30" : "text-black placeholder-black/30"}`}
                    />
                  </form>
                ) : (
                  <button
                    key={a.publicKey}
                    onClick={() => { if (a.publicKey !== wallet.publicKey) { switchAccount(a.publicKey); setBalance(null); setLoading(true); } setAccountsOpen(false); }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl border text-left transition-colors ${
                      a.publicKey === wallet.publicKey
                        ? isDark ? "border-white/25 bg-white/[0.06]" : "border-black/25 bg-black/[0.04]"
                        : isDark ? "border-white/10 hover:bg-white/5" : "border-black/10 hover:bg-black/5"
                    }`}
                  >
                    <User className={`h-4 w-4 shrink-0 ${a.publicKey === wallet.publicKey ? (isDark ? "text-white" : "text-black") : isDark ? "text-white/40" : "text-black/40"}`} />
                    <span className="flex-1 min-w-0 flex items-baseline gap-2">
                      <span className={`text-sm font-medium truncate ${isDark ? "text-white/85" : "text-black/85"}`}>{accountName(a, accounts)}</span>
                      <span className={`text-[11px] font-mono shrink-0 ${isDark ? "text-white/35" : "text-black/35"}`}>{shortenAddress(a.publicKey, 4)}</span>
                    </span>
                    <span
                      role="button"
                      aria-label="Rename"
                      onClick={(e) => { e.stopPropagation(); setDraft(a.name || ""); setEditing(a.publicKey); }}
                      className={`p-1 -m-1 rounded ${isDark ? "text-white/30 hover:text-white/70" : "text-black/30 hover:text-black/70"}`}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </span>
                    {a.publicKey === wallet.publicKey && (
                      <span className="px-1.5 py-px rounded-full text-[10px] font-semibold text-white bg-[#D4785A]">Active</span>
                    )}
                  </button>
                ))}
              </div>
            )}


            <button
              onClick={() => { setAccountsOpen(false); setOnboardOpen(true); }}
              className={`w-full flex items-center justify-center gap-2 py-3 rounded-xl border text-sm font-medium ${isDark ? "border-white/10 text-white/70 hover:bg-white/5" : "border-black/10 text-black/70 hover:bg-black/5"}`}
            >
              <Plus className="h-4 w-4" /> Add wallet
            </button>
          </div>
        </div>
      )}

      <ExportKeySheet open={exportOpen} onClose={() => setExportOpen(false)} isDark={isDark} />

      {/* Create / import another wallet (reuses onboarding) */}
      <WalletOnboarding isOpen={onboardOpen} onClose={() => { setOnboardOpen(false); fetchBalance(); }} />

      {/* Token holdings intentionally live in the Portfolio (Positions), not here. */}

      <OnrampModal
        isOpen={buyOpen}
        onClose={() => {
          setBuyOpen(false);
          fetchBalance();
        }}
      />
    </div>
  );
}

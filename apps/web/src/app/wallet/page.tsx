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
import { KeyRound, Plus, User, Pencil, Coins, ChevronRight } from "lucide-react";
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

type Panel = "buy" | "swap" | "deposit" | "withdraw";

const ACTIONS: Array<{ id: Panel; label: string; icon: typeof CreditCard }> = [
  { id: "buy", label: "Buy", icon: CreditCard },
  { id: "swap", label: "Swap", icon: Repeat },
  { id: "deposit", label: "Deposit", icon: ArrowDownLeft },
  { id: "withdraw", label: "Withdraw", icon: ArrowUpRight },
];

export default function WalletPage() {
  const router = useRouter();
  const { wallet, accounts, switchAccount, renameAccount } = useMobileWalletStore();
  const { isDark } = useThemeStore();

  // Account management
  const [exportOpen, setExportOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [onboardOpen, setOnboardOpen] = useState(false);

  const [panel, setPanel] = useState<Panel>("deposit");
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
    if (p === "swap" || p === "withdraw" || p === "deposit") setPanel(p);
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
    <div className={`mx-auto max-w-md space-y-4 ${isDark ? "text-white" : "text-gray-900"}`}>
      {/* Balance hero */}
      <div className={`${card} p-6`}>
        <div className="flex items-start justify-between">
          <p className={`text-sm ${isDark ? "text-white/50" : "text-black/50"}`}>Total Balance</p>
          <button
            onClick={handleRefresh}
            className={`p-1.5 -m-1 rounded-full ${isDark ? "hover:bg-white/10" : "hover:bg-black/10"}`}
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""} ${isDark ? "text-white/40" : "text-black/40"}`} />
          </button>
        </div>

        {loading ? (
          <div className="mt-2 h-10 w-40 rounded-lg bg-white/10 animate-pulse" />
        ) : (
          <>
            <p className="text-4xl font-bold tracking-tight">
              {totalUsd != null
                ? `$${totalUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
                : `${balance?.sol.uiBalance.toFixed(4) || "0"} SOL`}
            </p>
            {totalUsd != null && (
              <p className={`mt-1 text-sm ${isDark ? "text-white/40" : "text-black/40"}`}>
                {balance?.sol.uiBalance.toFixed(4)} SOL
                {balance && balance.tokens.length > 0 && ` · ${balance.tokens.length} token${balance.tokens.length > 1 ? "s" : ""}`}
              </p>
            )}
          </>
        )}

        {/* Address */}
        <div className={`mt-4 flex items-center gap-2 p-2.5 rounded-xl ${isDark ? "bg-black/30" : "bg-gray-100"}`}>
          <code className={`flex-1 text-sm font-mono truncate ${isDark ? "text-white/60" : "text-black/60"}`}>
            {shortenAddress(wallet.publicKey, 8)}
          </code>
          <button onClick={copyAddress} className="p-1">
            {copied ? <Check className="h-4 w-4 text-up" /> : <Copy className={`h-4 w-4 ${isDark ? "text-white/40" : "text-black/40"}`} />}
          </button>
        </div>
      </div>

      {/* Quick actions */}
      <div className="grid grid-cols-4 gap-2">
        {ACTIONS.map(({ id, label, icon: Icon }) => {
          const active = id === "buy" ? buyOpen : panel === id && !buyOpen;
          return (
            <button
              key={id}
              onClick={() => (id === "buy" ? setBuyOpen(true) : setPanel(id))}
              className={`flex flex-col items-center gap-1.5 py-3 rounded-2xl border transition-colors ${
                active
                  ? "border-[#D4785A] bg-[#D4785A]"
                  : isDark
                  ? "border-white/10 bg-white/5 hover:bg-white/10"
                  : "border-black/10 bg-white hover:bg-black/5"
              }`}
            >
              <Icon className={`h-5 w-5 ${active ? "text-white" : isDark ? "text-white/70" : "text-black/70"}`} />
              <span className={`text-xs font-medium ${active ? "text-white" : isDark ? "text-white/60" : "text-black/60"}`}>
                {label}
              </span>
            </button>
          );
        })}
      </div>

      {/* Swap panel, SOL ⇄ USDC on Jupiter, signed on-device */}
      {panel === "swap" && <SwapPanel />}

      {/* Deposit panel */}
      {/* Deposit: card / Apple Pay opens the buy widget; crypto shows the address. */}
      {panel === "deposit" && (
        <div className={`${card} p-2 space-y-1`}>
          <button
            onClick={() => setBuyOpen(true)}
            className={`press w-full flex items-center gap-3 px-3 py-3.5 rounded-xl text-left ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
          >
            <span className={`h-9 w-9 shrink-0 rounded-full flex items-center justify-center ${isDark ? "bg-white text-black" : "bg-black text-white"}`}>
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden>
                <path d="M16.37 12.62c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.78-3.32-1.8-1.41-.14-2.76.83-3.47.83-.72 0-1.82-.81-3-.79-1.54.02-2.97.9-3.76 2.28-1.6 2.78-.41 6.9 1.15 9.16.76 1.1 1.67 2.34 2.86 2.3 1.15-.05 1.58-.74 2.97-.74 1.38 0 1.77.74 2.98.72 1.23-.02 2.01-1.12 2.76-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.4-.92-2.42-3.65zM14.1 5.86c.63-.77 1.06-1.83.94-2.89-.91.04-2.02.61-2.67 1.37-.58.67-1.1 1.76-.96 2.8 1.02.08 2.06-.52 2.69-1.28z" />
              </svg>
            </span>
            <span className={`flex-1 text-sm font-medium ${isDark ? "text-white" : "text-black"}`}>Apple Pay or card</span>
            <ChevronRight className={`h-4 w-4 ${isDark ? "text-white/30" : "text-black/30"}`} />
          </button>
          <button
            onClick={() => setCryptoOpen((o) => !o)}
            className={`press w-full flex items-center gap-3 px-3 py-3.5 rounded-xl text-left ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"}`}
          >
            <span className="h-9 w-9 shrink-0 rounded-full flex items-center justify-center bg-[#D4785A]/15 text-[#D4785A]">
              <Coins className="h-4 w-4" />
            </span>
            <span className={`flex-1 text-sm font-medium ${isDark ? "text-white" : "text-black"}`}>Crypto</span>
            <ChevronRight className={`h-4 w-4 transition-transform ${cryptoOpen ? "rotate-90" : ""} ${isDark ? "text-white/30" : "text-black/30"}`} />
          </button>
          {cryptoOpen && (
            <div className="px-3 pb-3 space-y-2">
              <div className={`p-3 rounded-xl ${isDark ? "bg-black/30" : "bg-gray-100"}`}>
                <code className={`text-xs font-mono break-all ${isDark ? "text-white/80" : "text-black/80"}`}>{wallet.publicKey}</code>
              </div>
              <button
                onClick={copyAddress}
                className={`w-full py-2.5 rounded-xl text-sm font-medium flex items-center justify-center gap-2 transition-colors ${
                  copied ? "bg-up/15 text-up" : "bg-[#F2F0EB] text-black"
                }`}
              >
                {copied ? (<><Check className="h-4 w-4" />Copied</>) : (<><Copy className="h-4 w-4" />Copy address</>)}
              </button>
            </div>
          )}
        </div>
      )}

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

      {/* ---------------- Account ---------------- */}
      <div className={`${card} p-4 space-y-3`}>
        <p className={`text-[11px] font-semibold uppercase tracking-[0.14em] ${isDark ? "text-white/50" : "text-black/50"}`}>
          Account
        </p>

        {/* Switch between wallets on this device */}
        {accounts.length > 1 && (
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
                onClick={() => { if (a.publicKey !== wallet.publicKey) { switchAccount(a.publicKey); setBalance(null); setLoading(true); } }}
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

        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => setExportOpen(true)}
            className={`flex items-center justify-center gap-2 py-3 rounded-xl border text-sm font-medium transition-colors ${
              isDark ? "border-white/10 text-white/70 hover:bg-white/5" : "border-black/10 text-black/70 hover:bg-black/5"
            }`}
          >
            <KeyRound className="h-4 w-4" /> Export key
          </button>
          <button
            onClick={() => setOnboardOpen(true)}
            className={`flex items-center justify-center gap-2 py-3 rounded-xl border text-sm font-medium transition-colors ${
              isDark ? "border-white/10 text-white/70 hover:bg-white/5" : "border-black/10 text-black/70 hover:bg-black/5"
            }`}
          >
            <Plus className="h-4 w-4" /> Add wallet
          </button>
        </div>
      </div>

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

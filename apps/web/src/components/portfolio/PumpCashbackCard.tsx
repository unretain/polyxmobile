"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useMobileWalletStore } from "@/stores/mobileWalletStore";
import { useToast } from "@/components/ui/Toast";
import { getPumpCashback, claimPumpCashback } from "@/lib/pumpCashback";

/** pump.fun cashback owed to this wallet, with a claim button. Hidden at zero. */
export function PumpCashbackCard({ isDark }: { isDark: boolean }) {
  const wallet = useMobileWalletStore((s) => s.wallet);
  const { showToast } = useToast();
  const [owed, setOwed] = useState(0);
  const [claiming, setClaiming] = useState(false);

  const load = useCallback(async () => {
    if (!wallet?.publicKey) return;
    try {
      setOwed((await getPumpCashback(wallet.publicKey)).totalSol);
    } catch { /* keep the last reading */ }
  }, [wallet?.publicKey]);

  useEffect(() => {
    setOwed(0);
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);

  const claim = async () => {
    setClaiming(true);
    try {
      const mnemonic = await useMobileWalletStore.getState().getMnemonic();
      if (!mnemonic) throw new Error("Wallet locked, re-import your recovery phrase to claim.");
      const { amountSol } = await claimPumpCashback(mnemonic);
      showToast(`Claimed ${amountSol.toFixed(4)} SOL cashback`, "success");
      setOwed(0);
      load();
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Claim failed", "error");
    } finally {
      setClaiming(false);
    }
  };

  if (!(owed > 0)) return null;

  return (
    <div className={`p-3 rounded-xl border flex items-center gap-3 ${isDark ? "bg-white/5 border-white/10" : "bg-white border-gray-200"}`}>
      <div className="flex-1 min-w-0">
        <div className={`text-sm font-semibold ${isDark ? "text-white" : "text-gray-900"}`}>Pump.fun cashback</div>
        <div className={`text-xs ${isDark ? "text-white/50" : "text-gray-500"}`}>{owed.toFixed(4)} SOL</div>
      </div>
      <button
        onClick={claim}
        disabled={claiming}
        className="px-4 py-1.5 rounded-full text-xs font-semibold bg-[#D4785A] text-white disabled:opacity-60 flex items-center gap-1.5"
      >
        {claiming && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
        Claim
      </button>
    </div>
  );
}

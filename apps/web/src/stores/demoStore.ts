import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * Demo / paper-trading mode, ONLY for Apple App Review (username "apple" /
 * password "apple123"). Real users never touch this. Everything below is real
 * paper accounting: a trade log drives balance, positions, and realized PnL, so
 * the portfolio reflects what was actually traded, no fabricated numbers.
 */
/** Paper balance a demo session starts with. */
export const DEMO_START_SOL = 1000;

export interface DemoPosition {
  mint: string;
  symbol: string;
  uiAmount: number; // tokens held
  costSol: number;  // remaining cost basis in SOL
}

export interface DemoTrade {
  mint: string;
  symbol: string;
  side: "buy" | "sell";
  solAmount: number;   // SOL spent (buy) or received (sell)
  tokenAmount: number;
  realized?: number;   // realized PnL in SOL (sells only)
  ts: number;
  // Market cap in USD at the fill, so the chart's average entry/exit lines can be
  // pinned exactly the way real trades are, otherwise a demo line is recovered from
  // the live candle and drifts until that candle closes.
  capUsd?: number;
}

/** A coin "launched" in demo: never on chain, only in this device's demo store. */
export interface DemoLaunch {
  mint: string;
  name: string;
  symbol: string;
  image?: string; // small data URL
  description?: string;
  twitter?: string;
  telegram?: string;
  website?: string;
  dev: string;
  solUsd: number; // SOL price at launch, so the coin's USD figures stay steady
  createdAt: number;
}

interface DemoState {
  isDemo: boolean;
  launches: Record<string, DemoLaunch>;
  addLaunch: (l: DemoLaunch) => void;
  solBalance: number;
  positions: Record<string, DemoPosition>;
  trades: DemoTrade[];
  enterDemo: () => void;
  exitDemo: () => void;
  paperBuy: (mint: string, symbol: string, solSpent: number, tokensReceived: number, capUsd?: number) => void;
  paperSell: (mint: string, solReceived: number, tokensSold: number, capUsd?: number) => void;
  /** A card purchase in demo: tokens arrive without spending paper SOL. */
  paperDeposit: (mint: string, symbol: string, uiAmount: number, costSol: number) => void;
  /** A withdrawal in demo: SOL or tokens leave the paper wallet. False if not enough. */
  paperWithdraw: (mint: string | null, uiAmount: number) => boolean;
}

export const useDemoStore = create<DemoState>()(
  persist(
    (set) => ({
      isDemo: false,
      launches: {},
      solBalance: 0,
      positions: {},
      trades: [],

      // Clean start: a funded 1000 SOL wallet, nothing else. Everything (positions,
      // volume, PnL, history) populates from the reviewer's own paper trades.
      enterDemo: () =>
        set({
          isDemo: true,
          solBalance: DEMO_START_SOL,
          positions: {},
          trades: [],
          launches: {},
        }),

      exitDemo: () => set({ isDemo: false, solBalance: 0, positions: {}, trades: [], launches: {} }),

      addLaunch: (l) => set((s) => ({ launches: { ...s.launches, [l.mint]: l } })),

      paperDeposit: (mint, symbol, uiAmount, costSol) =>
        set((s) => {
          const prev = s.positions[mint] || { mint, symbol, uiAmount: 0, costSol: 0 };
          return { positions: { ...s.positions, [mint]: { ...prev, symbol, uiAmount: prev.uiAmount + uiAmount, costSol: prev.costSol + costSol } } };
        }),

      paperWithdraw: (mint, uiAmount) => {
        const s = useDemoStore.getState();
        if (!(uiAmount > 0)) return false;
        if (!mint) {
          if (uiAmount > s.solBalance + 1e-9) return false;
          set({ solBalance: Math.max(0, s.solBalance - uiAmount) });
          return true;
        }
        const p = s.positions[mint];
        if (!p || uiAmount > p.uiAmount + 1e-6) return false;
        const left = Math.max(0, p.uiAmount - uiAmount);
        const positions = { ...s.positions };
        if (left <= 1e-6) delete positions[mint];
        else positions[mint] = { ...p, uiAmount: left, costSol: p.costSol * (left / p.uiAmount) };
        set({ positions });
        return true;
      },

      paperBuy: (mint, symbol, solSpent, tokensReceived, capUsd) =>
        set((s) => {
          const prev = s.positions[mint] || { mint, symbol, uiAmount: 0, costSol: 0 };
          return {
            solBalance: Math.max(0, s.solBalance - solSpent),
            positions: {
              ...s.positions,
              [mint]: {
                ...prev,
                symbol,
                uiAmount: prev.uiAmount + tokensReceived,
                costSol: prev.costSol + solSpent,
              },
            },
            trades: [
              ...s.trades,
              { mint, symbol, side: "buy", solAmount: solSpent, tokenAmount: tokensReceived, ts: Date.now(), capUsd },
            ],
          };
        }),

      paperSell: (mint, solReceived, tokensSold, capUsd) =>
        set((s) => {
          const prev = s.positions[mint];
          if (!prev || prev.uiAmount <= 0) return s;
          const sellFrac = Math.min(1, tokensSold / prev.uiAmount);
          const costOfSold = prev.costSol * sellFrac; // cost basis of the sold portion
          const realized = Number((solReceived - costOfSold).toFixed(6));
          const remaining = Math.max(0, prev.uiAmount - tokensSold);
          const positions = { ...s.positions };
          if (remaining <= 0.000001) delete positions[mint];
          else positions[mint] = { ...prev, uiAmount: remaining, costSol: prev.costSol - costOfSold };
          return {
            solBalance: s.solBalance + solReceived,
            positions,
            trades: [
              ...s.trades,
              { mint, symbol: prev.symbol, side: "sell", solAmount: solReceived, tokenAmount: tokensSold, realized, ts: Date.now(), capUsd },
            ],
          };
        }),
    }),
    {
      name: "polyx-demo",
      // The review login that turned demo mode on was removed (b344fdb), but a
      // device that used it kept isDemo:true in localStorage, and every buy there
      // stayed on paper money. v3 switches any saved demo session off; enterDemo()
      // still works for a session if the login is ever brought back.
      version: 3,
      migrate: (persisted: any, from: number) => {
        if (from < 3) return { ...persisted, isDemo: false, solBalance: 0, positions: {}, trades: [] };
        return persisted;
      },
    }
  )
);

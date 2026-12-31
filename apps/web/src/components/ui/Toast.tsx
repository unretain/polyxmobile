"use client";

import { createContext, useContext, useState, useCallback, ReactNode } from "react";
import { X, Check, AlertCircle, Info } from "lucide-react";

type ToastType = "success" | "error" | "info";

interface Toast {
  id: number;
  message: string;
  type: ToastType;
}

interface ToastContextType {
  showToast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextType | null>(null);

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error("useToast must be used within a ToastProvider");
  }
  return context;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const showToast = useCallback((message: string, type: ToastType = "info") => {
    const id = Date.now();
    setToasts((prev) => {
      const newToasts = [...prev, { id, message, type }];

      // Dynamic dismiss time based on toast count
      // 1 toast = 3s, 2 = 2s, 3 = 1s, 4+ = 0.1s
      const count = newToasts.length;
      const dismissTime = count <= 1 ? 3000 : count === 2 ? 2000 : count === 3 ? 1000 : 100;

      setTimeout(() => {
        setToasts((current) => current.filter((t) => t.id !== id));
      }, dismissTime);

      return newToasts;
    });
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}

      {/* Toast container - top center */}
      <div className="fixed top-[calc(var(--sat,0px)+0.75rem)] left-1/2 -translate-x-1/2 z-[140] flex flex-col items-center gap-2 pointer-events-none w-max max-w-[calc(100vw-2rem)]">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="pointer-events-auto flex items-center gap-2.5 pl-3.5 pr-2 py-2.5 rounded-full border border-white/15 bg-white/10 backdrop-blur-xl backdrop-saturate-150 shadow-[0_8px_32px_rgba(0,0,0,0.35)] text-white animate-in slide-in-from-top-5 fade-in duration-200"
          >
            {toast.type === "success" && <Check className="h-4 w-4 flex-shrink-0 text-up" />}
            {toast.type === "error" && <AlertCircle className="h-4 w-4 flex-shrink-0 text-down" />}
            {toast.type === "info" && <Info className="h-4 w-4 flex-shrink-0 text-[#D4785A]" />}
            <span className="text-sm font-medium">{toast.message}</span>
            <button
              onClick={() => dismissToast(toast.id)}
              className="ml-1 p-1 rounded-full text-white/60 hover:bg-white/15 transition-colors"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

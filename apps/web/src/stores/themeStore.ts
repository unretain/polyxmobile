import { create } from "zustand";
import { persist } from "zustand/middleware";

/** Dark themes: Midnight is true black (the default), Onyx the original grey #0a0a0a. */
export type Shade = "onyx" | "midnight";

interface ThemeState {
  isDark: boolean;
  shade: Shade;
  toggleTheme: () => void;
  setDark: (dark: boolean) => void;
  setShade: (shade: Shade) => void;
}

function applyShade(shade: Shade) {
  if (typeof document !== "undefined") document.documentElement.dataset.shade = shade;
}

export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => ({
      isDark: true,
      shade: "midnight",

      setShade: (shade: Shade) => {
        set({ shade });
        applyShade(shade);
      },

      toggleTheme: () => {
        const newDark = !get().isDark;
        set({ isDark: newDark });
        // Update document class for Tailwind dark mode
        if (newDark) {
          document.documentElement.classList.add("dark");
        } else {
          document.documentElement.classList.remove("dark");
        }
      },

      setDark: (dark: boolean) => {
        set({ isDark: dark });
        if (dark) {
          document.documentElement.classList.add("dark");
        } else {
          document.documentElement.classList.remove("dark");
        }
      },
    }),
    {
      name: "polyx-theme",
      onRehydrateStorage: () => (state) => {
        // Apply theme on rehydration
        if (state) {
          if (typeof window !== "undefined") {
            applyShade(state.shade || "midnight");
            if (state.isDark) {
              document.documentElement.classList.add("dark");
            } else {
              document.documentElement.classList.remove("dark");
            }
          }
        }
      },
    }
  )
);

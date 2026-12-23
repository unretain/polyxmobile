"use client";

import { TrendingList } from "@/components/trending/TrendingList";
import { TokenSearch } from "@/components/tokens/TokenSearch";
import { useThemeStore } from "@/stores/themeStore";

export default function DashboardPage() {
  const { isDark } = useThemeStore();

  return (
    <div className="mx-auto max-w-5xl flex flex-col gap-4">
      <div className="flex items-center justify-between flex-shrink-0 px-1 pt-1">
        <div>
          <h1 className={`text-lg md:text-2xl font-bold ${isDark ? 'text-white' : 'text-gray-900'}`}>Trending</h1>
        </div>
        <TokenSearch />
      </div>

      {/* Grows with its rows and stops at the bottom of the screen. */}
      <TrendingList limit={50} heightClass="max-h-[calc(100dvh-13rem)]" />
    </div>
  );
}

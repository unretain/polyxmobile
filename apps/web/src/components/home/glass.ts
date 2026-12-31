/** The TabBar's frosted glass, for home surfaces. Pair with `glassStyle`. */
export const glass = (isDark: boolean) =>
  `border ${
    isDark
      ? "bg-[#1a1a1a]/60 border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.22),inset_0_-1px_0_rgba(255,255,255,0.06),inset_0_0_24px_rgba(255,255,255,0.05),0_12px_40px_rgba(0,0,0,0.5)]"
      : "bg-white/45 border-white/70 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),inset_0_0_24px_rgba(255,255,255,0.4),0_12px_40px_rgba(0,0,0,0.14)]"
  }`;

export const glassStyle = {
  backdropFilter: "blur(24px) saturate(70%) brightness(0.85)",
  WebkitBackdropFilter: "blur(24px) saturate(70%) brightness(0.85)",
} as const;

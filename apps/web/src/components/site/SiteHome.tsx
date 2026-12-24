"use client";

import Link from "next/link";
import { Globe } from "lucide-react";
import { TrendingList } from "@/components/trending/TrendingList";
import { KolList } from "@/components/landing/KolList";

/**
 * polyx.trade: the public website. It is not the app: it sells the app and links
 * out to it, but its live lists come from the same feed the app reads, so what a
 * visitor sees here is exactly what the app shows right now.
 */

export const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://web-production-0d2ec.up.railway.app";
const APP_STORE_URL = process.env.NEXT_PUBLIC_APPSTORE_URL || "";
const PLAY_URL = "https://play.google.com/store/apps/details?id=com.polyx.trade";

const ORANGE = "#D4785A";

function Wordmark({ size = "text-base" }: { size?: string }) {
  return (
    <span className={`${size} font-bold tracking-tight text-white`}>
      [poly<span style={{ color: ORANGE }}>x</span>]
    </span>
  );
}

function AppleIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor" aria-hidden>
      <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="currentColor" aria-hidden>
      <path d="M22.018 13.298l-3.919 2.218-3.515-3.493 3.543-3.521 3.891 2.202a1.49 1.49 0 0 1 0 2.594zM1.337.924a1.486 1.486 0 0 0-.112.568v21.017c0 .217.045.419.124.6l11.155-11.087L1.337.924zm12.207 10.065l3.258-3.238L3.45.195a1.466 1.466 0 0 0-.946-.179l11.04 10.973zm0 2.067l-11 10.933c.298.036.612-.016.906-.183l13.324-7.54-3.23-3.21z" />
    </svg>
  );
}

function StoreButton({ href, icon, label, primary = false }: { href: string; icon: React.ReactNode; label: string; primary?: boolean }) {
  return (
    <a
      href={href}
      target={href.startsWith("http") ? "_blank" : undefined}
      rel="noopener noreferrer"
      className={`inline-flex h-12 items-center gap-2.5 rounded-xl px-5 text-[15px] font-semibold transition-colors ${
        primary
          ? "text-white hover:brightness-110"
          : "border border-white/10 bg-white/[0.04] text-white hover:bg-white/[0.08]"
      }`}
      style={primary ? { backgroundColor: ORANGE } : undefined}
    >
      {icon}
      {label}
    </a>
  );
}

function Phone({ src, alt, className = "" }: { src: string; alt: string; className?: string }) {
  return (
    <div className={`overflow-hidden rounded-[2.6rem] border-[9px] border-[#161616] bg-black ring-1 ring-white/10 shadow-2xl shadow-black/60 ${className}`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt} className="block w-full" draggable={false} />
    </div>
  );
}

export function SiteHome() {
  return (
    <div className="relative min-h-[100dvh] bg-[#0a0a0a] text-white">
      <div className="pointer-events-none fixed inset-0 star-grid opacity-20" />

      <div className="relative">
        {/* Nav */}
        <header className="mx-auto flex h-20 max-w-6xl items-center justify-between px-5 sm:px-8">
          <Link href="/" className="rounded-full border border-white/10 px-4 py-1.5">
            <Wordmark />
          </Link>
          <a
            href={APP_URL}
            className="inline-flex h-10 items-center rounded-xl px-4 text-sm font-semibold text-white hover:brightness-110"
            style={{ backgroundColor: ORANGE }}
          >
            Open app
          </a>
        </header>

        {/* Hero */}
        <section className="mx-auto grid max-w-6xl items-center gap-14 px-5 pb-20 pt-10 sm:px-8 lg:grid-cols-[1.05fr_1fr] lg:pt-16">
          <div>
            <h1 className="text-[44px] font-bold leading-[1.02] tracking-tight sm:text-6xl lg:text-7xl">
              Trade Solana
              <br />
              memecoins<span style={{ color: ORANGE }}>.</span>
            </h1>
            <div className="mt-10 flex flex-wrap gap-3">
              {APP_STORE_URL && <StoreButton href={APP_STORE_URL} icon={<AppleIcon />} label="App Store" />}
              <StoreButton href={PLAY_URL} icon={<PlayIcon />} label="Google Play" />
              <StoreButton href={APP_URL} icon={<Globe className="h-[18px] w-[18px]" />} label="Web" primary />
            </div>
          </div>

          <div className="relative mx-auto h-[470px] w-full max-w-[440px] sm:h-[640px]">
            <Phone src="/site/pulse.webp" alt="Pulse" className="absolute left-0 top-10 w-[190px] opacity-70 sm:w-[260px]" />
            <Phone src="/site/chart.webp" alt="Chart" className="absolute right-0 top-0 w-[215px] sm:w-[285px]" />
          </div>
        </section>

        {/* Live, straight from the app's feed */}
        <section className="mx-auto max-w-6xl px-5 pb-24 sm:px-8">
          <div className="mb-6 flex items-center gap-2.5">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60" style={{ backgroundColor: ORANGE }} />
              <span className="relative inline-flex h-2 w-2 rounded-full" style={{ backgroundColor: ORANGE }} />
            </span>
            <span className="text-sm font-semibold uppercase tracking-[0.14em] text-white/70">Live</span>
          </div>
          <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
            <TrendingList limit={12} heightClass="h-[34rem]" />
            <KolList isDark count={10} />
          </div>
        </section>

        {/* Footer */}
        <footer className="border-t border-white/[0.06]">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-8 text-sm text-white/40 sm:px-8">
            <div className="flex items-center gap-3">
              <Wordmark size="text-sm" />
              <span>© {new Date().getFullYear()}</span>
            </div>
            <div className="flex items-center gap-6">
              <Link href="/privacy" className="hover:text-white/80">Privacy</Link>
              <Link href="/tos" className="hover:text-white/80">Terms</Link>
              <a href={APP_URL} className="hover:text-white/80">App</a>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}

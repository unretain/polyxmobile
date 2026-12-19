import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Mobile app: no server-side auth middleware. Authentication is handled
// client-side via the wallet in localStorage, and every route is reachable --
// the wallet check happens in the components.
//
// What this does do is host-based routing for swap.polyx.trade. PolyxSwap gets
// its own subdomain the way pump.fun gives PumpSwap swap.pump.fun: one app, one
// deploy, but the AMM has an address you can send someone to. The rewrite is
// invisible to the user, so the URL stays swap.polyx.trade while Next serves
// /swap.

/** Hosts that should land on the PolyxSwap surface instead of the app root. */
const SWAP_HOSTS = new Set([
  "swap.polyx.trade",
  "swap.localhost",
  // Set this when previewing the subdomain from a Railway/Vercel preview URL.
  ...(process.env.NEXT_PUBLIC_SWAP_HOST ? [process.env.NEXT_PUBLIC_SWAP_HOST] : []),
]);

export function middleware(request: NextRequest) {
  // Host carries the port in local development, which is not part of the name.
  const host = (request.headers.get("host") || "").split(":")[0].toLowerCase();

  // PolyxSwap lives only on its own host. On the main site /swap goes home, so
  // the AMM is not part of the app's navigation.
  if (!SWAP_HOSTS.has(host) && request.nextUrl.pathname.startsWith("/swap")) {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    return NextResponse.redirect(url);
  }

  if (SWAP_HOSTS.has(host)) {
    const { pathname } = request.nextUrl;
    // Only the root is rewritten. Deep links such as /pulse still work on the
    // subdomain rather than 404ing, and /swap itself must not rewrite onto
    // itself or the request loops.
    if (pathname === "/") {
      const url = request.nextUrl.clone();
      url.pathname = "/swap";
      return NextResponse.rewrite(url);
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public files (images, etc)
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.png$|.*\\.jpg$|.*\\.svg$).*)",
  ],
};

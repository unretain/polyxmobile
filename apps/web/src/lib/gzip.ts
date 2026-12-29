import { gzipSync } from "zlib";

/**
 * Next compresses pages but not App Router route-handler responses, so polled JSON
 * (Pulse lists, trades, holders, candles) went out raw: ~97 KB per Pulse poll instead
 * of ~25 KB. That is Railway egress we pay for. Wrap a GET handler with this to gzip
 * its JSON when the client accepts it. Anything that isn't JSON (streams, images) is
 * passed through untouched, without reading its body.
 */
export function gzipped<R extends Request, A extends unknown[]>(
  handler: (req: R, ...rest: A) => Promise<Response> | Response,
) {
  return async (req: R, ...rest: A): Promise<Response> => {
    const res = await handler(req, ...rest);
    if (!res.body || res.headers.has("content-encoding")) return res;
    if (!(res.headers.get("content-type") || "").includes("application/json")) return res;
    if (!/\bgzip\b/.test(req.headers.get("accept-encoding") || "")) return res;

    const raw = Buffer.from(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    headers.append("vary", "accept-encoding");
    const init = { status: res.status, statusText: res.statusText, headers };
    if (raw.length < 1024) return new Response(raw, init);

    const body = gzipSync(raw);
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String(body.length));
    return new Response(body, init);
  };
}

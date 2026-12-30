/** Client calls for the onramp, over HTTP routes (stable across deploys, unlike server actions). */
import type { CreateOrderParams, OrderResult, OnrampOrderStatus } from "@/app/actions/createOnrampOrder";

export async function createOnrampOrder(params: CreateOrderParams): Promise<OrderResult> {
  const r = await fetch("/api/onramp/order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const j = await r.json().catch(() => null);
  if (!j) throw new Error("Could not start checkout.");
  return j as OrderResult;
}

export async function getOnrampOrderStatus(orderId: string): Promise<OnrampOrderStatus> {
  const r = await fetch(`/api/onramp/status?id=${encodeURIComponent(orderId)}`, { cache: "no-store" });
  if (!r.ok) throw new Error("status unavailable");
  return (await r.json()) as OnrampOrderStatus;
}

/* Webhooks.

   Events are collected by the service layer during a request and
   delivered after it commits, so a failed delivery can never roll back
   a saved record. Each delivery gets one quick attempt; anything that
   fails is left as `pending` with a time for its next try, and the
   scheduled retry picks it up.

   A delivery's id is derived from the subscription and the event, so the
   same event arriving twice — a job run again, a trigger redelivered —
   is delivered once. */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ApiError, notFound } from "../errors";
import { newRecordId } from "../ids";
import { createWebhook } from "../schemas";
import type { Store } from "../store";
import { toInstant } from "../time";
import type { WebhookDelivery, WebhookSubscription } from "../types";
import { audit, parseBody, requireScope, type Ctx, type DomainEvent } from "./context";

export const SIGNATURE_HEADER = "X-ClientFlow-Signature";
/** Minutes to wait after each failed attempt. After the last, it is dead. */
export const RETRY_MINUTES = [1, 5, 30, 120, 720];
/** Failed attempts in a row, across every event, before a subscription is switched off. */
export const MAX_FAILURES = 20;
const TIMEOUT_MS = 5000;

/** `t=<unix>,v1=<hex>` over `<t>.<body>`, so a captured body cannot be
    replayed against a different timestamp. */
export function signPayload(secret: string, body: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  const mac = createHmac("sha256", secret).update(`${t}.${body}`, "utf8").digest("hex");
  return `t=${t},v1=${mac}`;
}

export function verifySignature(secret: string, body: string, header: string, now: Date, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(header.split(",").map(p => p.split("=").map(s => s.trim())));
  const t = Number(parts.t);
  if (!Number.isFinite(t)) return false;
  if (Math.abs(Math.floor(now.getTime() / 1000) - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`, "utf8").digest("hex");
  const got = String(parts.v1 ?? "");
  if (got.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(got, "utf8"), Buffer.from(expected, "utf8"));
}

/* ---------------- where a webhook may point ---------------- */

/** Addresses inside a network rather than on the internet, including the
    cloud metadata service. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.toLowerCase().replace(/^::ffff:/, "");
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return v4 === "::" || v4 === "::1" || /^(f[cd]|fe[89ab]|ff)/.test(v4) || v4.startsWith("::ffff:");
}

export function isPublicHost(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return !isPrivateAddress(host);
  return host.includes(".") && !/\.(internal|local|localhost|localdomain)$/.test(host);
}

/* ---------------- subscriptions ---------------- */

const subscriptionOut = (s: WebhookSubscription) => ({
  id: s.id, url: s.url, events: s.events, active: s.active,
  created_at: s.createdAt, updated_at: s.disabledAt ?? s.createdAt,
  failure_count: s.failureCount ?? 0, disabled_at: s.disabledAt ?? null,
});

export async function listSubscriptions(ctx: Ctx) {
  requireScope(ctx, "admin");
  // The secret is never returned after creation.
  return { data: (await ctx.store.listWebhooks(ctx.uid)).map(subscriptionOut), nextCursor: null };
}

export async function createSubscription(ctx: Ctx, body: unknown) {
  requireScope(ctx, "admin");
  const input = parseBody(ctx, createWebhook, body);
  if (!isPublicHost(input.url)) {
    throw new ApiError("invalid_request", "Some fields were not accepted.", { fields: { url: "must be a public internet address" } });
  }
  const secret = input.secret ?? randomBytes(32).toString("base64url");
  const sub: WebhookSubscription = {
    id: newRecordId(), url: input.url, events: input.events, secret,
    active: input.active, createdAt: toInstant(ctx.now), failureCount: 0,
  };
  await ctx.store.putWebhook(ctx.uid, sub);
  await audit(ctx, "create", "webhook", sub.id, { fields: ["url", "events"] });
  return {
    webhook: subscriptionOut(sub),
    // Shown once, exactly like an API key.
    secret,
    signature_header: SIGNATURE_HEADER,
    note: "Keep this secret: it is how you verify deliveries, and it is not shown again.",
  };
}

export async function deleteSubscription(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  if (!(await ctx.store.listWebhooks(ctx.uid)).some(s => s.id === id)) throw notFound("Webhook");
  await ctx.store.deleteWebhook(ctx.uid, id);
  await audit(ctx, "delete", "webhook", id);
  return { deleted: true, id };
}

const deliveryOut = (d: WebhookDelivery) => ({
  id: d.id, subscription_id: d.subscriptionId, event: d.event, event_id: d.eventId,
  status: d.status, attempts: d.attempts, last_attempt_at: d.lastAttemptAt ?? null,
  next_attempt_at: d.nextAttemptAt ?? null, response_status: d.responseStatus ?? null,
  error: d.error ?? null, created_at: d.createdAt, updated_at: d.lastAttemptAt ?? d.createdAt,
});

export async function listRecentDeliveries(ctx: Ctx) {
  requireScope(ctx, "admin");
  return { data: (await ctx.store.listDeliveries(ctx.uid, { limit: 50 })).map(deliveryOut), nextCursor: null };
}

export async function sendTestEvent(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const sub = (await ctx.store.listWebhooks(ctx.uid)).find(s => s.id === id);
  if (!sub) throw notFound("Webhook");
  const delivery = await deliverEvent(ctx.store, ctx.uid, sub, {
    id: newRecordId(), type: "test.ping", occurredAt: toInstant(ctx.now),
    resource: { type: "test", id: "test" },
    data: { message: "If you can read this, your endpoint and secret are working." },
  }, ctx.now);
  return { delivered: delivery?.status === "delivered", delivery: delivery && deliveryOut(delivery) };
}

/* ---------------- delivery ---------------- */

export type Deliverer = (url: string, body: string, headers: Record<string, string>) => Promise<{ status: number }>;

const overTheNetwork: Deliverer = async (url, body, headers) => {
  const addresses = await lookup(new URL(url).hostname.replace(/^\[|\]$/g, ""), { all: true });
  if (!addresses.length || addresses.some(a => isPrivateAddress(a.address))) throw new Error("that address is not public");
  // A redirect could lead anywhere, so it counts as a failure.
  const res = await fetch(url, { method: "POST", body, headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  await res.body?.cancel();
  return { status: res.status };
};
let deliverer = overTheNetwork;
export function setDeliverer(fn: Deliverer | null) { deliverer = fn ?? overTheNetwork; }

const deliveryId = (sub: WebhookSubscription, event: DomainEvent) =>
  createHash("sha256").update(`${sub.id}\n${event.id}`).digest("hex").slice(0, 32);

async function deliverEvent(store: Store, uid: string, sub: WebhookSubscription, event: DomainEvent, now: Date): Promise<WebhookDelivery | null> {
  // Minimal by design: ids and the event, never a client's contact
  // details, because a webhook URL is a third party.
  const body = JSON.stringify({
    id: event.id, type: event.type, occurred_at: event.occurredAt, resource: event.resource, data: event.data,
  });
  const delivery: WebhookDelivery = {
    id: deliveryId(sub, event), subscriptionId: sub.id, event: event.type, eventId: event.id,
    status: "pending", attempts: 0, body, createdAt: toInstant(now),
    // If this process dies mid-attempt, the retry job still finds it.
    nextAttemptAt: toInstant(new Date(now.getTime() + RETRY_MINUTES[0] * 60000)),
  };
  if (!(await store.claimDelivery(uid, delivery))) return null;
  return attempt(store, uid, sub, delivery, now);
}

async function attempt(store: Store, uid: string, sub: WebhookSubscription, delivery: WebhookDelivery, now: Date): Promise<WebhookDelivery> {
  const d: WebhookDelivery = { ...delivery, attempts: delivery.attempts + 1, lastAttemptAt: toInstant(now) };
  delete d.error;
  delete d.responseStatus;
  let ok = false;
  try {
    const res = await deliverer(sub.url, d.body ?? "", {
      "Content-Type": "application/json",
      [SIGNATURE_HEADER]: signPayload(sub.secret, d.body ?? "", now),
      "X-ClientFlow-Event": d.event,
      "X-ClientFlow-Delivery": d.id,
    });
    d.responseStatus = res.status;
    ok = res.status >= 200 && res.status < 300;
    if (!ok) d.error = `endpoint returned ${res.status}`;
  } catch (e) {
    d.error = e instanceof Error ? e.message : "delivery failed";
  }

  const wait = RETRY_MINUTES[d.attempts - 1];
  if (ok || wait === undefined || d.event === "test.ping") {
    d.status = ok ? "delivered" : "failed";
    delete d.nextAttemptAt;
    delete d.body;
  } else {
    d.nextAttemptAt = toInstant(new Date(now.getTime() + wait * 60000));
  }
  await store.putDelivery(uid, d);

  // Re-read: it may have been removed while the endpoint was thinking.
  const current = (await store.listWebhooks(uid)).find(s => s.id === sub.id);
  const failures = ok ? 0 : (current?.failureCount ?? 0) + 1;
  if (current && failures !== (current.failureCount ?? 0)) {
    await store.putWebhook(uid, {
      ...current, failureCount: failures,
      ...(failures >= MAX_FAILURES ? { active: false, disabledAt: toInstant(now) } : {}),
    });
  }
  return d;
}

/** Called once the change that caused the events is safely stored. */
export async function dispatch(store: Store, uid: string, events: DomainEvent[], now: Date): Promise<WebhookDelivery[]> {
  if (!events.length) return [];
  const subs = (await store.listWebhooks(uid)).filter(s => s.active);
  // Subscriptions are independent; one slow endpoint must not delay another.
  const results = await Promise.all(subs.map(async sub => {
    const out: WebhookDelivery[] = [];
    for (const event of events) {
      if (!sub.events.includes(event.type)) continue;
      const d = await deliverEvent(store, uid, sub, event, now);
      if (d) out.push(d);
    }
    return out;
  }));
  return results.flat();
}

/** One pass over every delivery whose next attempt is due. */
export async function retryDue(store: Store, now: Date, limit = 100): Promise<{ delivered: number; failed: number }> {
  const tally = { delivered: 0, failed: 0 };
  for (const { uid, delivery } of await store.dueDeliveries(toInstant(now), limit)) {
    const sub = (await store.listWebhooks(uid)).find(s => s.id === delivery.subscriptionId);
    if (!sub?.active) {
      const dead: WebhookDelivery = { ...delivery, status: "failed", error: "the webhook was removed or switched off" };
      delete dead.nextAttemptAt;
      delete dead.body;
      await store.putDelivery(uid, dead);
      tally.failed++;
      continue;
    }
    const d = await attempt(store, uid, sub, delivery, now);
    if (d.status === "delivered") tally.delivered++; else tally.failed++;
  }
  return tally;
}

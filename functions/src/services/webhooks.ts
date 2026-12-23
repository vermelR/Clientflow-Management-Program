/* Webhooks.

   Events are collected by the service layer during a request and
   delivered after it commits, so a failed delivery can never roll back
   a saved record — and a slow endpoint can never hold up an agent.

   Delivery itself is injected (`Deliverer`), so the retry and signing
   logic is tested without a network. */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { notFound } from "../errors";
import { newRecordId } from "../ids";
import { createWebhook } from "../schemas";
import { toInstant } from "../time";
import type { WebhookDelivery, WebhookSubscription } from "../types";
import { audit, loadAccount, requireScope, type Ctx, type DomainEvent } from "./context";

export const SIGNATURE_HEADER = "X-ClientFlow-Signature";
const MAX_FAILURES = 5;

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

export interface Deliverer {
  (url: string, body: string, headers: Record<string, string>): Promise<{ status: number }>;
}

/* ---------------- subscriptions ---------------- */

export async function listSubscriptions(ctx: Ctx) {
  requireScope(ctx, "admin");
  const subs = await ctx.store.listWebhooks(ctx.uid);
  return {
    data: subs.map(s => ({
      id: s.id, url: s.url, events: s.events, active: s.active,
      created_at: s.createdAt, failure_count: s.failureCount ?? 0,
      disabled_at: s.disabledAt ?? null,
      // The secret is never returned after creation.
      secret_set: !!s.secret,
    })),
    nextCursor: null,
  };
}

export async function createSubscription(ctx: Ctx, body: unknown) {
  requireScope(ctx, "admin");
  const input = createWebhook.parse(body);
  const secret = input.secret ?? randomBytes(32).toString("base64url");

  const sub: WebhookSubscription = {
    id: newRecordId(),
    url: input.url,
    events: input.events,
    secret,
    active: input.active,
    createdAt: toInstant(ctx.now),
    failureCount: 0,
  };
  await ctx.store.putWebhook(ctx.uid, sub);
  await audit(ctx, "create", "webhook", sub.id, { fields: ["url", "events"] });

  return {
    webhook: {
      id: sub.id, url: sub.url, events: sub.events, active: sub.active, created_at: sub.createdAt,
    },
    // Shown once, exactly like an API key.
    secret,
    signature_header: SIGNATURE_HEADER,
    note: "Keep this secret: it is how you verify deliveries, and it is not shown again.",
  };
}

export async function deleteSubscription(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const subs = await ctx.store.listWebhooks(ctx.uid);
  if (!subs.some(s => s.id === id)) throw notFound("Webhook");
  await ctx.store.deleteWebhook(ctx.uid, id);
  await audit(ctx, "delete", "webhook", id);
  return { deleted: true, id };
}

export async function listRecentDeliveries(ctx: Ctx) {
  requireScope(ctx, "admin");
  const rows = await ctx.store.listDeliveries(ctx.uid, { limit: 50 });
  return {
    data: rows.map(d => ({
      id: d.id, subscription_id: d.subscriptionId, event: d.event, event_id: d.eventId,
      status: d.status, attempts: d.attempts, last_attempt_at: d.lastAttemptAt ?? null,
      response_status: d.responseStatus ?? null, error: d.error ?? null, created_at: d.createdAt,
    })),
    nextCursor: null,
  };
}

export async function sendTestEvent(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const subs = await ctx.store.listWebhooks(ctx.uid);
  const sub = subs.find(s => s.id === id);
  if (!sub) throw notFound("Webhook");

  const event: DomainEvent = {
    id: newRecordId(),
    type: "test.ping",
    occurredAt: toInstant(ctx.now),
    resource: { type: "test", id: "test" },
    data: { message: "If you can read this, your endpoint and secret are working." },
  };
  const result = await deliverOne(ctx, sub, event);
  return { delivered: result.status === "delivered", delivery: result };
}

/* ---------------- delivery ---------------- */

let deliverer: Deliverer = async (url, body, headers) => {
  const res = await fetch(url, { method: "POST", body, headers });
  return { status: res.status };
};

export function setDeliverer(fn: Deliverer) { deliverer = fn; }

function payloadFor(event: DomainEvent) {
  // Minimal by design: ids and the event, never a client's contact
  // details, because a webhook URL is a third party.
  return {
    id: event.id,
    type: event.type,
    occurred_at: event.occurredAt,
    resource: event.resource,
    data: event.data,
  };
}

async function deliverOne(ctx: Ctx, sub: WebhookSubscription, event: DomainEvent): Promise<WebhookDelivery> {
  const body = JSON.stringify(payloadFor(event));
  const delivery: WebhookDelivery = {
    id: newRecordId(),
    subscriptionId: sub.id,
    event: event.type,
    eventId: event.id,
    status: "pending",
    attempts: 0,
    createdAt: toInstant(ctx.now),
  };

  // Three attempts with backoff. Anything still failing is recorded and
  // picked up by the scheduled retry, not retried forever inline.
  const backoff = [0, 500, 2000];
  for (let attempt = 0; attempt < backoff.length; attempt++) {
    if (backoff[attempt]) await new Promise(r => setTimeout(r, backoff[attempt]));
    delivery.attempts = attempt + 1;
    delivery.lastAttemptAt = toInstant(new Date());
    try {
      const res = await deliverer(sub.url, body, {
        "Content-Type": "application/json",
        [SIGNATURE_HEADER]: signPayload(sub.secret, body, ctx.now),
        "X-ClientFlow-Event": event.type,
        "X-ClientFlow-Delivery": delivery.id,
      });
      delivery.responseStatus = res.status;
      if (res.status >= 200 && res.status < 300) {
        delivery.status = "delivered";
        break;
      }
      delivery.error = `endpoint returned ${res.status}`;
    } catch (e) {
      delivery.error = e instanceof Error ? e.message : "delivery failed";
    }
  }

  if (delivery.status !== "delivered") delivery.status = "failed";
  await ctx.store.putDelivery(ctx.uid, delivery);

  const failures = delivery.status === "failed" ? (sub.failureCount ?? 0) + 1 : 0;
  const patched: WebhookSubscription = {
    ...sub,
    failureCount: failures,
    ...(failures >= MAX_FAILURES ? { active: false, disabledAt: toInstant(ctx.now) } : {}),
  };
  await ctx.store.putWebhook(ctx.uid, patched);

  return delivery;
}

/** Called by the router after a request commits. */
export async function dispatch(ctx: Ctx, events: DomainEvent[]): Promise<WebhookDelivery[]> {
  const subs = await ctx.store.listWebhooks(ctx.uid);
  const out: WebhookDelivery[] = [];
  for (const event of events) {
    for (const sub of subs) {
      if (!sub.active) continue;
      if (!sub.events.includes(event.type)) continue;
      out.push(await deliverOne(ctx, sub, event));
    }
  }
  return out;
}

export async function hasSubscribers(ctx: Ctx): Promise<boolean> {
  const subs = await ctx.store.listWebhooks(ctx.uid);
  return subs.some(s => s.active);
}

export { loadAccount };

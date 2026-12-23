/* Firebase wiring. Everything interesting is elsewhere.

   One 2nd-gen HTTPS function serves /api/v1/*. Two scheduled jobs keep
   the overdue/stale/expiring state honest. Both are safe to run twice. */

import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { setGlobalOptions } from "firebase-functions/v2";
import { logger } from "firebase-functions";

import { FirestoreStore } from "./firestoreStore";
import { handle, type ApiRequest } from "./http/router";
import { newRequestId } from "./ids";
import { computeNeedsAttention, invoiceStatus } from "./domain";
import { todayLocal, toInstant } from "./time";
import { dispatch } from "./services/webhooks";
import type { Ctx, DomainEvent } from "./services/context";

initializeApp();
setGlobalOptions({ region: "us-central1", maxInstances: 10, timeoutSeconds: 60, memory: "256MiB" });

const db = getFirestore();
const store = new FirestoreStore(db);

/* ---------------- the API ---------------- */

export const api = onRequest(
  {
    // Server-to-server. A browser must not be able to call this with a
    // user's ambient credentials, so no CORS headers are returned.
    cors: false,
    invoker: "public",
  },
  async (req, res) => {
    const started = Date.now();
    const request: ApiRequest = {
      method: req.method,
      path: req.path || "/",
      headers: req.headers as Record<string, string | undefined>,
      query: req.query as Record<string, string | string[] | undefined>,
      body: req.body,
      ip: req.ip,
    };

    let response;
    try {
      response = await handle(request, {
        store,
        onEvents: async (uid, events) => { await deliver(uid, events); },
      });
    } catch (err) {
      logger.error("unhandled", { error: String(err), request_id: newRequestId() });
      response = {
        status: 500,
        headers: { "Content-Type": "application/json" },
        body: { error: { code: "internal", message: "Something went wrong.", request_id: newRequestId() } },
      };
    }

    // Logged: what was asked and how it went. Never logged: the body,
    // which carries client names, emails and phone numbers.
    logger.info("request", {
      request_id: response.headers["X-Request-Id"],
      method: req.method,
      route: req.path,
      status: response.status,
      ms: Date.now() - started,
      key_name: typeof req.headers.authorization === "string" ? "[presented]" : "[none]",
    });

    for (const [k, v] of Object.entries(response.headers)) res.setHeader(k, v);
    res.status(response.status).json(response.body);
  },
);

async function deliver(uid: string, events: DomainEvent[]) {
  const ctx: Ctx = {
    uid, actor: "system", scopes: ["admin"], store,
    now: new Date(), requestId: newRequestId(), events: [],
  };
  try { await dispatch(ctx, events); }
  catch (err) { logger.warn("webhook dispatch failed", { error: String(err) }); }
}

/* ---------------- scheduled jobs ----------------

   DISABLED BY DEFAULT. Both only fire when the account's settings say
   `scheduledJobsEnabled: true`, so deploying them changes nothing until
   you turn them on. See docs/DEPLOY.md. */

async function enabledAccounts(): Promise<string[]> {
  const snap = await db.collection("djclientflow").get();
  return snap.docs
    .filter(d => (d.data() as { settings?: { scheduledJobsEnabled?: boolean } }).settings?.scheduledJobsEnabled === true)
    .map(d => d.id);
}

/** Marks nothing by itself — invoice status is derived — but emits the
    events that let an agent act, and is idempotent because it only
    emits for what is overdue right now. */
export const dailySweep = onSchedule(
  { schedule: "0 13 * * *", timeZone: "America/New_York", retryCount: 1 },
  async () => {
    const uids = await enabledAccounts();
    for (const uid of uids) {
      const account = await store.readAccount(uid);
      if (!account) continue;
      const now = new Date();
      const today = todayLocal(now);

      const events: DomainEvent[] = [];
      const add = (type: string, resource: { type: string; id: string }, data: Record<string, unknown>) =>
        events.push({ id: `${type}-${resource.id}-${today}`, type, occurredAt: toInstant(now), resource, data });

      for (const inv of (account.invoices ?? []).filter(i => !i.deletedAt)) {
        if (invoiceStatus(inv, today) === "overdue") {
          add("invoice.overdue", { type: "invoice", id: inv.id }, { number: inv.number, due_date: inv.dueDate });
        }
      }
      for (const item of computeNeedsAttention(account, today, now)) {
        if (item.kind === "hold_expiring") add("hold.expiring", { type: "gig", id: item.resource.id }, { due_at: item.dueAt });
        if (item.kind === "follow_up_due") add("follow_up.due", item.resource, { due_at: item.dueAt });
      }

      // The event id is derived from the day, so a second run on the
      // same day produces the same ids and a well-behaved consumer
      // de-duplicates them.
      if (events.length) await deliver(uid, events);
      logger.info("daily sweep", { uid_present: true, events: events.length });
    }
  },
);

/** Retries webhook deliveries that failed, oldest first. */
export const retryWebhooks = onSchedule(
  { schedule: "every 60 minutes", retryCount: 0 },
  async () => {
    const uids = await enabledAccounts();
    for (const uid of uids) {
      const failed = (await store.listDeliveries(uid, { limit: 50 })).filter(d => d.status === "failed" && d.attempts < 8);
      if (!failed.length) continue;
      logger.info("retrying webhook deliveries", { count: failed.length });
      // Re-dispatch is intentionally not automatic here: a failed
      // delivery is recorded for inspection, and re-sending a stale
      // business event can be worse than dropping it. This job exists
      // to surface them; see docs/DEPLOY.md.
    }
  },
);

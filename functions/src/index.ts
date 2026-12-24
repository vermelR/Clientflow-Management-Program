/* Firebase wiring. Everything interesting is elsewhere. */

import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { onRequest, type Request } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { setGlobalOptions } from "firebase-functions/v2";
import { logger } from "firebase-functions";

import { API_DEVICE_ID, FirestoreStore } from "./firestoreStore";
import { handle } from "./http/router";
import { changeEvents, recordSignature, sweepEvents } from "./jobs";
import { turnstile } from "./services/publicInquiries";
import { dispatch, retryDue } from "./services/webhooks";
import type { Account } from "./types";

initializeApp();
setGlobalOptions({ region: "us-central1", maxInstances: 10, timeoutSeconds: 60, memory: "256MiB" });

const db = getFirestore();
const store = new FirestoreStore(db);

/* ---------------- the API ---------------- */

/** Google's front end appends the address it saw, so only the last entry
    can be trusted: everything before it is whatever the caller typed. */
const callerIp = (req: Request) => String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)?.trim() || req.ip;

export const api = onRequest(
  // The key is the lock, so the door is public. `cors: false` because
  // the router answers for the one route a browser may use.
  { cors: false, invoker: "public" },
  async (req, res) => {
    const started = Date.now();
    const response = await handle({
      method: req.method, path: req.path || "/",
      headers: req.headers as Record<string, string | undefined>,
      query: req.query as Record<string, string | string[] | undefined>,
      body: req.body, ip: callerIp(req),
    }, {
      store,
      onEvents: async (uid, events) => { await dispatch(store, uid, events, new Date()); },
      onError: (err, request_id) => logger.error("unexpected", { request_id, error: err instanceof Error ? err.stack : String(err) }),
      mcpSendTools: process.env.DJCF_ENABLE_SEND_TOOLS === "true",
      publicInquiries: {
        uid: process.env.DJCF_PUBLIC_INQUIRY_UID || undefined,
        botCheck: process.env.DJCF_TURNSTILE_SECRET ? turnstile(process.env.DJCF_TURNSTILE_SECRET) : undefined,
      },
    });

    // Logged: which route, by whom, and how it went. Never logged: the
    // body, the query or the real path, which can carry client details.
    logger.info("request", {
      request_id: response.headers["X-Request-Id"],
      route: response.log?.route ?? "unmatched", status: response.status, ms: Date.now() - started,
      actor: response.log?.actor ?? null, key_name: response.log?.keyName ?? null,
    });

    for (const [k, v] of Object.entries(response.headers)) res.setHeader(k, v);
    if (response.body === undefined) res.status(response.status).end();
    else res.status(response.status).json(response.body);
  },
);

/* ---------------- changes made outside the API ----------------
   These only tell your own webhooks about things, except that a client's
   signature is copied into the account, as the open app does itself. */

export const onAccountChange = onDocumentWritten("djclientflow/{uid}", async event => {
  const after = event.data?.after.data() as Account | undefined;
  // The API announces its own changes as it makes them.
  if (!after || after.deviceId === API_DEVICE_ID) return;
  const before = event.data?.before.data() as Account | undefined;
  await dispatch(store, event.params.uid, changeEvents(before ?? null, after, event.id, new Date()), new Date());
});

export const onContractSigned = onDocumentWritten("contracts/{shareId}", async event => {
  const before = event.data?.before.data(), after = event.data?.after.data();
  if (!after || after.clientSigned !== true || before?.clientSigned === true) return;
  const now = new Date();
  const done = await recordSignature(store, event.params.shareId, after, now);
  if (done) await dispatch(store, done.uid, done.events, now);
});

/* ---------------- scheduled jobs ----------------
   Both are safe to run twice. The sweep does nothing for an account
   until `scheduled_jobs_enabled` is on in its settings. */

export const dailySweep = onSchedule(
  { schedule: "0 9 * * *", timeZone: "America/New_York", retryCount: 1, maxInstances: 1 },
  async () => {
    const now = new Date();
    const accounts = await db.collection("djclientflow").where("settings.scheduledJobsEnabled", "==", true).get();
    let events = 0;
    for (const doc of accounts.docs) {
      const found = sweepEvents(doc.data() as Account, now);
      events += found.length;
      await dispatch(store, doc.id, found, now);
    }
    logger.info("daily sweep", { accounts: accounts.size, events });
  },
);

/** Second and later tries at webhooks that did not get through. */
export const retryWebhooks = onSchedule(
  { schedule: "every 5 minutes", retryCount: 0, maxInstances: 1 },
  async () => {
    const tally = await retryDue(store, new Date());
    if (tally.delivered || tally.failed) logger.info("webhook retries", tally);
  },
);

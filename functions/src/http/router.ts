/* The HTTP surface.

   This file knows about requests, responses, keys, idempotency and
   rate limits. It knows nothing about DJs. Every route is one line
   that calls a service, and the services are what the MCP tools call
   too, so the two can never drift apart. */

import { createHash } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../errors";
import { newRequestId } from "../ids";
import { newIdempotencyRecord, type Store } from "../store";
import { fieldErrors, listQuery } from "../schemas";
import { toInstant } from "../time";
import type { Ctx, DomainEvent } from "../services/context";
import { authenticate, touchKey } from "./auth";
import * as clients from "../services/clients";
import * as gigs from "../services/gigs";
import * as catalog from "../services/catalog";
import * as billing from "../services/billing";
import * as ops from "../services/ops";
import * as webhooks from "../services/webhooks";

export const API_VERSION = "1.0.0";
export const BASE_PATH = "/api/v1";

export interface ApiRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  query: Record<string, string | string[] | undefined>;
  body?: unknown;
  ip?: string;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

type Handler = (ctx: Ctx, params: Record<string, string>, req: ApiRequest) => Promise<unknown>;

interface Route {
  method: string;
  pattern: string;
  handler: Handler;
  /** Routes that create or change something take an Idempotency-Key. */
  idempotent?: boolean;
}

const routes: Route[] = [];
const route = (method: string, pattern: string, handler: Handler, idempotent = false) =>
  routes.push({ method, pattern, handler, idempotent });

/* ---------------- query helpers ---------------- */

const one = (v: string | string[] | undefined): string | undefined =>
  Array.isArray(v) ? v[0] : v;

const bool = (v: string | string[] | undefined): boolean | undefined => {
  const s = one(v);
  if (s === undefined) return undefined;
  return s === "true" || s === "1" || s === "yes";
};

function page(req: ApiRequest) {
  return listQuery.parse({
    limit: one(req.query.limit),
    cursor: one(req.query.cursor),
    updated_since: one(req.query.updated_since),
  });
}

/* ---------------- routes ---------------- */

route("GET", "/me", async ctx => ops.whoAmI(ctx));

route("GET", "/clients", async (ctx, _p, req) => {
  const p = page(req);
  return clients.listClients(ctx, {
    search: one(req.query.search),
    lead_source: one(req.query.lead_source),
    type: one(req.query.type),
    has_email: bool(req.query.has_email),
    has_phone: bool(req.query.has_phone),
    include_deleted: bool(req.query.include_deleted),
    updated_since: p.updated_since,
    limit: p.limit,
    cursor: p.cursor,
  });
});
route("POST", "/clients", async (ctx, _p, req) => clients.createClientRecord(ctx, req.body), true);
route("GET", "/clients/:id", async (ctx, p) => clients.getClient(ctx, p.id));
route("PATCH", "/clients/:id", async (ctx, p, req) => clients.updateClientRecord(ctx, p.id, req.body), true);
route("DELETE", "/clients/:id", async (ctx, p) => clients.deleteClient(ctx, p.id));
route("POST", "/clients/:id/restore", async (ctx, p) => clients.restoreClient(ctx, p.id));
route("GET", "/clients/:id/communications", async (ctx, p, req) => {
  const q = page(req);
  return clients.listCommunications(ctx, { client_id: p.id, limit: q.limit, cursor: q.cursor });
});
route("POST", "/clients/:id/communications", async (ctx, p, req) =>
  clients.logCommunication(ctx, { ...(req.body as object ?? {}), client_id: p.id }), true);

route("GET", "/gigs", async (ctx, _p, req) => {
  const p = page(req);
  return gigs.listGigs(ctx, {
    status: one(req.query.status) as never,
    client_id: one(req.query.client_id),
    date_from: one(req.query.date_from),
    date_to: one(req.query.date_to),
    search: one(req.query.search),
    needs_approval: bool(req.query.needs_approval),
    include_deleted: bool(req.query.include_deleted),
    updated_since: p.updated_since,
    limit: p.limit,
    cursor: p.cursor,
  });
});
route("POST", "/gigs", async (ctx, _p, req) => gigs.createGigRecord(ctx, req.body), true);
route("GET", "/gigs/:id", async (ctx, p) => gigs.getGig(ctx, p.id));
route("PATCH", "/gigs/:id", async (ctx, p, req) => gigs.updateGigRecord(ctx, p.id, req.body), true);
route("DELETE", "/gigs/:id", async (ctx, p) => gigs.deleteGig(ctx, p.id));
route("POST", "/gigs/:id/restore", async (ctx, p) => gigs.restoreGig(ctx, p.id));
route("POST", "/gigs/:id/expenses", async (ctx, p, req) => gigs.addExpense(ctx, p.id, req.body), true);
route("POST", "/inquiries", async (ctx, _p, req) => gigs.createInquiryRecord(ctx, req.body), true);
route("GET", "/availability", async (ctx, _p, req) => gigs.checkAvailability(ctx, {
  date: one(req.query.date),
  start: one(req.query.start),
  end: one(req.query.end),
  buffer_minutes: one(req.query.buffer_minutes) ?? 0,
}));

route("GET", "/packages", async (ctx, _p, req) =>
  catalog.listPackages(ctx, { active: bool(req.query.active), event_type: one(req.query.event_type) }));
route("POST", "/packages", async (ctx, _p, req) => catalog.createPackageRecord(ctx, req.body), true);
route("PATCH", "/packages/:id", async (ctx, p, req) => catalog.updatePackageRecord(ctx, p.id, req.body), true);
route("DELETE", "/packages/:id", async (ctx, p) => catalog.deletePackage(ctx, p.id));

route("POST", "/gigs/:id/quote", async (ctx, p, req) => catalog.quoteGig(ctx, p.id, req.body), true);
route("POST", "/gigs/:id/quote/send", async (ctx, p, req) => billing.sendQuote(ctx, p.id, req.body), true);
route("POST", "/gigs/:id/booking-bundle", async (ctx, p) => billing.prepareBookingBundle(ctx, p.id), true);
route("POST", "/gigs/:id/booking-bundle/send", async (ctx, p, req) => billing.sendBookingBundle(ctx, p.id, req.body), true);

route("GET", "/contracts", async (ctx, _p, req) => {
  const q = page(req);
  return billing.listContracts(ctx, {
    status: one(req.query.status), client_id: one(req.query.client_id),
    gig_id: one(req.query.gig_id), limit: q.limit, cursor: q.cursor,
  });
});
route("POST", "/contracts", async (ctx, _p, req) => billing.createContractRecord(ctx, req.body), true);
route("GET", "/contracts/:id", async (ctx, p) => billing.getContract(ctx, p.id));
route("PATCH", "/contracts/:id", async (ctx, p, req) => billing.updateContractRecord(ctx, p.id, req.body), true);
route("POST", "/contracts/:id/send", async (ctx, p, req) => billing.sendContract(ctx, p.id, req.body), true);

route("GET", "/invoices", async (ctx, _p, req) => {
  const q = page(req);
  return billing.listInvoices(ctx, {
    status: one(req.query.status), client_id: one(req.query.client_id),
    gig_id: one(req.query.gig_id), overdue: bool(req.query.overdue),
    updated_since: q.updated_since, limit: q.limit, cursor: q.cursor,
  });
});
route("POST", "/invoices", async (ctx, _p, req) => billing.createInvoiceRecord(ctx, req.body), true);
route("GET", "/invoices/:id", async (ctx, p) => billing.getInvoice(ctx, p.id));
route("PATCH", "/invoices/:id", async (ctx, p, req) => billing.updateInvoiceRecord(ctx, p.id, req.body), true);
route("DELETE", "/invoices/:id", async (ctx, p) => billing.deleteInvoice(ctx, p.id));
route("POST", "/invoices/:id/payments", async (ctx, p, req) => billing.addPayment(ctx, p.id, req.body), true);
route("POST", "/invoices/:id/send", async (ctx, p, req) => billing.sendInvoice(ctx, p.id, req.body), true);

route("GET", "/needs-attention", async (ctx, _p, req) => ops.needsAttention(ctx, {
  severity: one(req.query.severity), kind: one(req.query.kind),
  limit: one(req.query.limit) ? Number(one(req.query.limit)) : undefined,
}));
route("GET", "/follow-ups/due", async (ctx, _p, req) => ops.followUpsDue(ctx, { before: one(req.query.before) }));
route("GET", "/communications", async (ctx, _p, req) => {
  const q = page(req);
  return clients.listCommunications(ctx, {
    client_id: one(req.query.client_id), gig_id: one(req.query.gig_id),
    since: one(req.query.since), limit: q.limit, cursor: q.cursor,
  });
});
route("POST", "/communications", async (ctx, _p, req) => clients.logCommunication(ctx, req.body), true);
route("GET", "/dashboard/summary", async ctx => ops.dashboardSummary(ctx));
route("GET", "/audit-log", async (ctx, _p, req) => {
  const q = page(req);
  return ops.listAudit(ctx, {
    since: one(req.query.since), resource: one(req.query.resource),
    actor: one(req.query.actor), limit: q.limit, cursor: q.cursor,
  });
});
route("GET", "/settings", async ctx => ops.getSettings(ctx));
route("PATCH", "/settings", async (ctx, _p, req) => ops.patchSettings(ctx, req.body), true);
route("GET", "/export", async ctx => ops.exportAccount(ctx));

route("GET", "/webhooks", async ctx => webhooks.listSubscriptions(ctx));
route("POST", "/webhooks", async (ctx, _p, req) => webhooks.createSubscription(ctx, req.body), true);
route("DELETE", "/webhooks/:id", async (ctx, p) => webhooks.deleteSubscription(ctx, p.id));
route("POST", "/webhooks/:id/test", async (ctx, p) => webhooks.sendTestEvent(ctx, p.id));
route("GET", "/webhooks/deliveries", async ctx => webhooks.listRecentDeliveries(ctx));

/* ---------------- matching ---------------- */

function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  const parts = path.split("/").filter(Boolean);
  // Longest literal prefix wins, so /webhooks/deliveries beats /webhooks/:id.
  const candidates = routes
    .filter(r => r.method === method)
    .sort((a, b) => (a.pattern.split(":").length - b.pattern.split(":").length)
      || b.pattern.length - a.pattern.length);

  for (const r of candidates) {
    const want = r.pattern.split("/").filter(Boolean);
    if (want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < want.length; i++) {
      if (want[i].startsWith(":")) params[want[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (want[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

export const listRoutes = () =>
  routes.map(r => `${r.method} ${BASE_PATH}${r.pattern}`).sort();

/* ---------------- rate limiting ----------------
   In-memory and therefore per-instance: with several warm instances the
   real ceiling is a multiple of this. It is a guard against a runaway
   agent, not a billing control. Documented in docs/API.md. */

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT = 120;
const buckets = new Map<string, number[]>();

export function rateLimit(key: string, limit = DEFAULT_LIMIT, now = Date.now()): { ok: boolean; retryAfter: number; remaining: number } {
  const hits = (buckets.get(key) ?? []).filter(t => now - t < WINDOW_MS);
  if (hits.length >= limit) {
    const oldest = hits[0];
    return { ok: false, retryAfter: Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000)), remaining: 0 };
  }
  hits.push(now);
  buckets.set(key, hits);
  return { ok: true, retryAfter: 0, remaining: limit - hits.length };
}

export function resetRateLimits() { buckets.clear(); }

/* ---------------- the handler ---------------- */

export interface HandleOptions {
  store: Store;
  now?: () => Date;
  /** Called after a request commits, with the events it produced. */
  onEvents?: (uid: string, events: DomainEvent[]) => Promise<void>;
  rateLimitPerMinute?: number;
}

export async function handle(req: ApiRequest, opts: HandleOptions): Promise<ApiResponse> {
  const requestId = newRequestId();
  const now = opts.now?.() ?? new Date();
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "X-Request-Id": requestId,
    // Server-to-server: no browser should be able to call this with a
    // user's cookies, so CORS is denied by not answering it at all.
    "Vary": "Origin",
  };

  const path = req.path.replace(/\/+$/, "") || "/";

  // Public, unauthenticated.
  if (path === "/health" || path === `${BASE_PATH}/health`) {
    return {
      status: 200,
      headers,
      body: { status: "ok", version: API_VERSION, time: toInstant(now), base_path: BASE_PATH },
    };
  }
  if (path === "/" || path === BASE_PATH) {
    return {
      status: 200,
      headers,
      body: {
        name: "DJ ClientFlow API",
        version: API_VERSION,
        base_path: BASE_PATH,
        docs: "docs/API.md and docs/openapi.yaml in the repository",
        authentication: "Authorization: Bearer <key from Settings → API access>",
        routes: listRoutes(),
      },
    };
  }

  if (!path.startsWith(BASE_PATH)) {
    return error(new ApiError("not_found", `Nothing is served at ${req.path}. The API lives under ${BASE_PATH}.`), headers, requestId);
  }

  const tail = path.slice(BASE_PATH.length) || "/";
  const found = match(req.method.toUpperCase(), tail);
  if (!found) {
    const allowed = routes.filter(r => match(r.method, tail)).map(r => r.method);
    if (allowed.length) {
      return error(new ApiError("invalid_request", `${req.method} is not allowed on ${req.path}.`, { status: 405 }), { ...headers, Allow: allowed.join(", ") }, requestId);
    }
    return error(new ApiError("not_found", `No route for ${req.method} ${req.path}.`), headers, requestId);
  }

  let auth;
  try {
    auth = await authenticate(opts.store, req.headers.authorization ?? req.headers.Authorization);
  } catch (e) {
    return error(e, headers, requestId);
  }

  const limited = rateLimit(auth.hash, opts.rateLimitPerMinute ?? DEFAULT_LIMIT, now.getTime());
  headers["X-RateLimit-Limit"] = String(opts.rateLimitPerMinute ?? DEFAULT_LIMIT);
  headers["X-RateLimit-Remaining"] = String(limited.remaining);
  if (!limited.ok) {
    return error(
      new ApiError("rate_limited", "Too many requests. Slow down."),
      { ...headers, "Retry-After": String(limited.retryAfter) },
      requestId,
    );
  }

  void touchKey(opts.store, auth.hash, now);

  const ctx: Ctx = {
    uid: auth.uid,
    actor: auth.actor,
    keyName: auth.keyName,
    scopes: auth.scopes,
    store: opts.store,
    now,
    requestId,
    events: [],
  };

  /* --- idempotency --- */
  const idemKey = req.headers["idempotency-key"] ?? req.headers["Idempotency-Key"];
  const bodyHash = createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");

  if (idemKey && found.route.idempotent) {
    const seen = await opts.store.getIdempotency(auth.uid, idemKey);
    if (seen) {
      if (seen.route !== `${req.method} ${tail}` || seen.bodyHash !== bodyHash) {
        return error(
          new ApiError("conflict", "That Idempotency-Key was already used with a different request.", {
            meta: { original_route: seen.route },
          }),
          headers, requestId,
        );
      }
      return {
        status: seen.status,
        headers: { ...headers, "Idempotent-Replay": "true" },
        body: seen.response,
      };
    }
  }

  try {
    const result = await found.route.handler(ctx, found.params, req);
    const status = req.method === "POST" && !/\/(send|restore|test)$/.test(tail) ? 201 : 200;
    const body = shapeBody(result);

    if (idemKey && found.route.idempotent) {
      await opts.store.putIdempotency(
        newIdempotencyRecord(auth.uid, idemKey, `${req.method} ${tail}`, bodyHash, status, body),
      );
    }

    if (ctx.events.length && opts.onEvents) {
      try { await opts.onEvents(auth.uid, ctx.events); }
      catch { /* a webhook must never fail the request that caused it */ }
    }

    return { status, body, headers };
  } catch (e) {
    return error(e, headers, requestId);
  }
}

/** Lists come back as { data, next_cursor }; everything else as-is. */
function shapeBody(result: unknown): unknown {
  if (result && typeof result === "object" && "nextCursor" in result && "data" in result) {
    const { data, nextCursor, ...rest } = result as Record<string, unknown>;
    return { data, next_cursor: nextCursor ?? null, ...rest };
  }
  return result;
}

function error(e: unknown, headers: Record<string, string>, requestId: string): ApiResponse {
  if (e instanceof z.ZodError) {
    const api = new ApiError("invalid_request", "Some fields were not accepted.", { fields: fieldErrors(e) });
    return { status: api.status, body: api.toBody(requestId), headers };
  }
  if (e instanceof ApiError) {
    return { status: e.status, body: e.toBody(requestId), headers };
  }
  // Anything unexpected is logged by the caller; the client is told
  // nothing about the internals.
  const api = new ApiError("internal", "Something went wrong handling that request.");
  return { status: api.status, body: api.toBody(requestId), headers };
}

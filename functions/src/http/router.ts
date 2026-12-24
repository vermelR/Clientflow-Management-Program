/* The HTTP surface.

   This file knows about requests, responses, keys, idempotency and
   rate limits. It knows nothing about DJs. Every route is one line
   that calls a service, and the services are what the MCP tools call
   too, so the two can never drift apart. */

import { z } from "zod";
import { ApiError } from "../errors";
import { newRequestId } from "../ids";
import { execute } from "../execute";
import type { Store } from "../store";
import { fieldErrors } from "../schemas";
import { toInstant } from "../time";
import type { Ctx, DomainEvent } from "../services/context";
import { authenticate, touchKey } from "./auth";
import * as clients from "../services/clients";
import * as gigs from "../services/gigs";
import * as catalog from "../services/catalog";
import * as billing from "../services/billing";
import * as ops from "../services/ops";
import * as webhooks from "../services/webhooks";
import * as templates from "../services/templates";
import { submitPublicInquiry, THANKS, type BotCheck } from "../services/publicInquiries";
import { handleRpc, type JsonRpcRequest } from "../mcp/server";
import { siteUrl } from "../documents";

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
  /** What may be logged about the request. Never a body, never a path
      with somebody's search text in it. */
  log?: { route: string; actor?: string; keyName?: string };
}

type Handler = (ctx: Ctx, params: Record<string, string>, req: ApiRequest) => Promise<unknown>;

interface Route { method: string; pattern: string; handler: Handler }

const routes: Route[] = [];
const route = (method: string, pattern: string, handler: Handler) => routes.push({ method, pattern, handler });

/** The query string as an object; each service validates its own. */
const query = (req: ApiRequest): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, (Array.isArray(v) ? v[0] : v) || undefined]));

/* ---------------- routes ---------------- */

route("GET", "/me", ctx => ops.whoAmI(ctx));

route("GET", "/clients", (ctx, _p, req) => clients.listClients(ctx, query(req)));
route("POST", "/clients", (ctx, _p, req) => clients.createClientRecord(ctx, req.body));
route("GET", "/clients/:id", (ctx, p) => clients.getClient(ctx, p.id));
route("PATCH", "/clients/:id", (ctx, p, req) => clients.updateClientRecord(ctx, p.id, req.body));
route("DELETE", "/clients/:id", (ctx, p) => clients.deleteClient(ctx, p.id));
route("POST", "/clients/:id/restore", (ctx, p) => clients.restoreClient(ctx, p.id));
route("GET", "/clients/:id/communications", (ctx, p, req) => clients.listCommunications(ctx, { ...query(req), client_id: p.id }));
route("POST", "/clients/:id/communications", (ctx, p, req) =>
  clients.logCommunication(ctx, { ...(req.body as object ?? {}), client_id: p.id }));

route("GET", "/gigs", (ctx, _p, req) => gigs.listGigs(ctx, query(req)));
route("POST", "/gigs", (ctx, _p, req) => gigs.createGigRecord(ctx, req.body));
route("GET", "/gigs/:id", (ctx, p) => gigs.getGig(ctx, p.id));
route("PATCH", "/gigs/:id", (ctx, p, req) => gigs.updateGigRecord(ctx, p.id, req.body));
route("DELETE", "/gigs/:id", (ctx, p) => gigs.deleteGig(ctx, p.id));
route("POST", "/gigs/:id/restore", (ctx, p) => gigs.restoreGig(ctx, p.id));
route("POST", "/gigs/:id/expenses", (ctx, p, req) => gigs.addExpense(ctx, p.id, req.body));
route("POST", "/inquiries", (ctx, _p, req) => gigs.createInquiryRecord(ctx, req.body));
route("GET", "/availability", (ctx, _p, req) => gigs.checkAvailability(ctx, query(req)));

route("GET", "/packages", (ctx, _p, req) => catalog.listPackages(ctx, query(req)));
route("POST", "/packages", (ctx, _p, req) => catalog.createPackageRecord(ctx, req.body));
route("PATCH", "/packages/:id", (ctx, p, req) => catalog.updatePackageRecord(ctx, p.id, req.body));
route("DELETE", "/packages/:id", (ctx, p) => catalog.deletePackage(ctx, p.id));
route("POST", "/packages/:id/restore", (ctx, p) => catalog.restorePackage(ctx, p.id));

route("POST", "/gigs/:id/quote", (ctx, p, req) => catalog.quoteGig(ctx, p.id, req.body));
route("POST", "/gigs/:id/quote/send", (ctx, p, req) => billing.sendQuote(ctx, p.id, req.body));
route("POST", "/gigs/:id/booking-bundle", (ctx, p) => billing.prepareBookingBundle(ctx, p.id));
route("POST", "/gigs/:id/booking-bundle/send", (ctx, p, req) => billing.sendBookingBundle(ctx, p.id, req.body));

route("GET", "/contracts", (ctx, _p, req) => billing.listContracts(ctx, query(req)));
route("POST", "/contracts", (ctx, _p, req) => billing.createContractRecord(ctx, req.body));
route("GET", "/contracts/:id", (ctx, p) => billing.getContract(ctx, p.id));
route("PATCH", "/contracts/:id", (ctx, p, req) => billing.updateContractRecord(ctx, p.id, req.body));
route("POST", "/contracts/:id/send", (ctx, p, req) => billing.sendContract(ctx, p.id, req.body));

route("GET", "/invoices", (ctx, _p, req) => billing.listInvoices(ctx, query(req)));
route("POST", "/invoices", (ctx, _p, req) => billing.createInvoiceRecord(ctx, req.body));
route("GET", "/invoices/:id", (ctx, p) => billing.getInvoice(ctx, p.id));
route("PATCH", "/invoices/:id", (ctx, p, req) => billing.updateInvoiceRecord(ctx, p.id, req.body));
route("DELETE", "/invoices/:id", (ctx, p) => billing.deleteInvoice(ctx, p.id));
route("POST", "/invoices/:id/restore", (ctx, p) => billing.restoreInvoice(ctx, p.id));
route("POST", "/invoices/:id/payments", (ctx, p, req) => billing.addPayment(ctx, p.id, req.body));
route("POST", "/invoices/:id/send", (ctx, p, req) => billing.sendInvoice(ctx, p.id, req.body));

route("GET", "/needs-attention", (ctx, _p, req) => ops.needsAttention(ctx, query(req)));
route("GET", "/follow-ups/due", (ctx, _p, req) => ops.followUpsDue(ctx, query(req)));
route("GET", "/communications", (ctx, _p, req) => clients.listCommunications(ctx, query(req)));
route("POST", "/communications", (ctx, _p, req) => clients.logCommunication(ctx, req.body));
route("GET", "/dashboard/summary", ctx => ops.dashboardSummary(ctx));
route("GET", "/audit-log", (ctx, _p, req) => ops.listAudit(ctx, query(req)));
route("GET", "/settings", ctx => ops.getSettings(ctx));
route("PATCH", "/settings", (ctx, _p, req) => ops.patchSettings(ctx, req.body));
route("GET", "/export", ctx => ops.exportAccount(ctx));

route("GET", "/templates", ctx => templates.listTemplates(ctx));
route("PATCH", "/templates/:id", (ctx, p, req) => templates.updateTemplateRecord(ctx, p.id, req.body));
route("POST", "/templates/:id/preview", (ctx, p, req) => templates.previewTemplateRecord(ctx, p.id, req.body));

route("GET", "/webhooks", ctx => webhooks.listSubscriptions(ctx));
route("POST", "/webhooks", (ctx, _p, req) => webhooks.createSubscription(ctx, req.body));
route("DELETE", "/webhooks/:id", (ctx, p) => webhooks.deleteSubscription(ctx, p.id));
route("POST", "/webhooks/:id/test", (ctx, p) => webhooks.sendTestEvent(ctx, p.id));
route("GET", "/webhooks/deliveries", ctx => webhooks.listRecentDeliveries(ctx));

/** Answers with 200: these act on, or read, something that exists. */
const NOT_A_CREATION = /\/(send|restore|test|preview)$/;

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
      if (want[i].startsWith(":")) { try { params[want[i].slice(1)] = decodeURIComponent(parts[i]); } catch { ok = false; break; } }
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
const MAX_BUCKETS = 5000;

export function rateLimit(key: string, limit = DEFAULT_LIMIT, now = Date.now()): { ok: boolean; retryAfter: number; remaining: number } {
  const hits = (buckets.get(key) ?? []).filter(t => now - t < WINDOW_MS);
  if (hits.length >= limit) {
    const oldest = hits[0];
    return { ok: false, retryAfter: Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000)), remaining: 0 };
  }
  hits.push(now);
  if (buckets.size > MAX_BUCKETS) buckets.clear();   // bounded memory, whoever is calling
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
  /** Told about failures nobody expected. The caller only sees a 500. */
  onError?: (error: unknown, requestId: string) => void;
  rateLimitPerMinute?: number;
  /** Offer the send/book tools over MCP. Off unless deliberately turned on. */
  mcpSendTools?: boolean;
  publicInquiries?: { uid?: string; botCheck?: BotCheck };
}

const PUBLIC_FORM = `${BASE_PATH}/public/inquiries`;
export const MCP_PATH = `${BASE_PATH}/mcp`;

export async function handle(req: ApiRequest, opts: HandleOptions): Promise<ApiResponse> {
  const requestId = newRequestId();
  const now = opts.now?.() ?? new Date();
  const method = req.method.toUpperCase();
  // No CORS header anywhere but on the public form: this is
  // server-to-server, and a browser must not be able to call it.
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Request-Id": requestId,
  };
  const fail = (e: unknown, extra: Record<string, string> = {}, log?: ApiResponse["log"]): ApiResponse => {
    if (!(e instanceof ApiError) && !(e instanceof z.ZodError)) opts.onError?.(e, requestId);
    return { ...error(e, { ...headers, ...extra }, requestId), log };
  };

  // Behind …cloudfunctions.net/api the function's own name is stripped
  // from the path; at its run.app address it is not. Both must work.
  let path = req.path.replace(/\/+$/, "") || "/";
  if (path === "/v1" || path.startsWith("/v1/")) path = `/api${path}`;

  // Public, unauthenticated.
  if (path === "/health" || path === `${BASE_PATH}/health`) {
    return { status: 200, headers, body: { status: "ok", version: API_VERSION, time: toInstant(now), base_path: BASE_PATH }, log: { route: "GET /health" } };
  }
  if (path === "/" || path === BASE_PATH) {
    return {
      status: 200, headers, log: { route: "GET /" },
      body: {
        name: "DJ ClientFlow API",
        version: API_VERSION,
        base_path: BASE_PATH,
        docs: "docs/API.md and docs/openapi.yaml in the repository",
        authentication: "Authorization: Bearer <key>, created with npm run api-key:create",
        routes: listRoutes(),
      },
    };
  }
  if (path === PUBLIC_FORM) return publicForm(req, method, opts, { now, requestId, headers, fail });

  if (!path.startsWith(`${BASE_PATH}/`)) {
    return fail(new ApiError("not_found", `Nothing is served there. The API lives under ${BASE_PATH}.`));
  }

  const isMcp = path === MCP_PATH;
  const tail = path.slice(BASE_PATH.length);
  const found = isMcp ? null : match(method, tail);
  if (!found && !(isMcp && method === "POST")) {
    const allowed = isMcp ? ["POST"] : [...new Set(routes.filter(r => match(r.method, tail)?.route === r).map(r => r.method))];
    return allowed.length
      ? fail(new ApiError("invalid_request", `${method} is not allowed there.`, { status: 405 }), { Allow: allowed.join(", ") })
      : fail(new ApiError("not_found", `No route for ${method} at that path.`));
  }
  const name = isMcp ? "POST /mcp" : `${method} ${found!.route.pattern}`;

  let auth;
  try { auth = await authenticate(opts.store, req.headers.authorization ?? req.headers.Authorization); }
  catch (e) { return fail(e, {}, { route: name }); }
  const log = { route: name, actor: auth.actor, keyName: auth.keyName };

  const ceiling = opts.rateLimitPerMinute ?? DEFAULT_LIMIT;
  const limited = rateLimit(auth.hash, ceiling, now.getTime());
  headers["X-RateLimit-Limit"] = String(ceiling);
  headers["X-RateLimit-Remaining"] = String(limited.remaining);
  if (!limited.ok) {
    return fail(new ApiError("rate_limited", "Too many requests. Slow down."), { "Retry-After": String(limited.retryAfter) }, log);
  }
  const touched = touchKey(opts.store, auth.hash, now);

  const announce = async (events: DomainEvent[]) => {
    if (!events.length || !opts.onEvents) return;
    // A webhook must never fail the request that caused it.
    try { await opts.onEvents(auth.uid, events); } catch (e) { opts.onError?.(e, requestId); }
  };

  try {
    if (isMcp) {
      const reply = await handleRpc(req.body as JsonRpcRequest, {
        store: opts.store, auth, now: () => now, enableSendTools: opts.mcpSendTools, onEvents: announce, onError: opts.onError,
      });
      // A notification gets an acknowledgement and no body.
      return { status: reply ? 200 : 202, headers, body: reply ?? undefined, log };
    }

    const key = req.headers["idempotency-key"] ?? req.headers["Idempotency-Key"];
    if (key && key.length > 200) throw new ApiError("invalid_request", "That Idempotency-Key is too long.");
    const out = await execute({
      store: opts.store, auth, now, requestId,
      idempotency: key && (method === "POST" || method === "PATCH") ? { key, route: `${method} ${tail}`, body: req.body ?? null } : undefined,
    }, async ctx => {
      const result = await found!.route.handler(ctx, found!.params, req);
      return { status: method === "POST" && !NOT_A_CREATION.test(tail) ? 201 : 200, body: shapeBody(result, ctx.ignored) };
    });
    await announce(out.events);
    return { status: out.status, headers: out.replayed ? { ...headers, "Idempotent-Replay": "true" } : headers, body: out.body, log };
  } catch (e) {
    return fail(e, {}, log);
  } finally {
    await touched;
  }
}

/** The website form: the only route a browser may call, and only from the site. */
async function publicForm(
  req: ApiRequest, method: string, opts: HandleOptions,
  c: { now: Date; requestId: string; headers: Record<string, string>; fail: (e: unknown, extra?: Record<string, string>, log?: ApiResponse["log"]) => ApiResponse },
): Promise<ApiResponse> {
  const log = { route: "POST /public/inquiries" };
  const cors = {
    "Access-Control-Allow-Origin": new URL(siteUrl()).origin,
    "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin",
  };
  if (method === "OPTIONS") return { status: 204, headers: { ...c.headers, ...cors }, body: undefined, log };
  if (method !== "POST") return c.fail(new ApiError("invalid_request", `${method} is not allowed there.`, { status: 405 }), { ...cors, Allow: "POST" }, log);

  // Five a minute from one address, and thirty a minute from everyone.
  const mine = rateLimit(`form:${req.ip ?? "unknown"}`, 5, c.now.getTime());
  const all = mine.ok ? rateLimit("form:*", 30, c.now.getTime()) : mine;
  if (!all.ok) return c.fail(new ApiError("rate_limited", "Too many requests. Try again in a minute."), { ...cors, "Retry-After": String(all.retryAfter) }, log);

  try {
    const events = await submitPublicInquiry({
      store: opts.store, uid: opts.publicInquiries?.uid, botCheck: opts.publicInquiries?.botCheck,
      now: c.now, requestId: c.requestId, ip: req.ip,
    }, req.body);
    if (events.length && opts.onEvents) {
      try { await opts.onEvents(opts.publicInquiries!.uid!, events); } catch (e) { opts.onError?.(e, c.requestId); }
    }
    return { status: 202, headers: { ...c.headers, ...cors }, body: THANKS, log };
  } catch (e) {
    return c.fail(e, cors, log);
  }
}

/** Lists come back as { data, next_cursor }; everything else as-is. */
export function shapeBody(result: unknown, ignored: string[] = []): unknown {
  if (ignored.length && result && typeof result === "object") result = { ...result, ignored_fields: ignored };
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

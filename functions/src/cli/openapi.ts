#!/usr/bin/env node
/* Generates docs/openapi.yaml from the router's own route table.

   The spec is generated rather than hand-written so it cannot drift
   from the code; `npm test` asserts that every route is described and
   that nothing is described that does not exist. */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { API_VERSION, BASE_PATH, listRoutes } from "../http/router";

interface Doc { summary: string; description?: string; params?: string[] }

/** One line per route, in the router's own notation. */
export const DOCS: Record<string, Doc> = {
  "GET /me": { summary: "Who this key belongs to, and what it may do" },
  "GET /clients": { summary: "List clients", params: ["search", "lead_source", "type", "has_email", "has_phone", "updated_since", "limit", "cursor"] },
  "POST /clients": { summary: "Add a client", description: "409 with the existing client's id if the email, phone or handle is already on file. Send allow_duplicate to override." },
  "GET /clients/:id": { summary: "One client, with gigs, invoices, lifetime paid and what is open" },
  "PATCH /clients/:id": { summary: "Change a client — including logging an email or phone when a referral replies" },
  "DELETE /clients/:id": { summary: "Soft-delete a client (admin)" },
  "POST /clients/:id/restore": { summary: "Restore a soft-deleted client (admin)" },
  "GET /clients/:id/communications": { summary: "That client's message history", params: ["limit", "cursor"] },
  "POST /clients/:id/communications": { summary: "Log a conversation with that client" },
  "GET /gigs": { summary: "List gigs and enquiries", params: ["status", "client_id", "date_from", "date_to", "search", "needs_approval", "updated_since", "limit", "cursor"] },
  "POST /gigs": { summary: "Create a gig", description: "Creating one as booked requires approved_by \"rohan\" or an admin key." },
  "GET /gigs/:id": { summary: "One gig, with client, money, contract and invoice state, messages and next actions" },
  "PATCH /gigs/:id": { summary: "Change a gig or move it along the pipeline", description: "Status transitions are validated. Booking needs approval; un-booking needs an admin key." },
  "DELETE /gigs/:id": { summary: "Soft-delete a gig (admin)" },
  "POST /gigs/:id/restore": { summary: "Restore a soft-deleted gig (admin)" },
  "POST /gigs/:id/expenses": { summary: "Add a cost to a gig" },
  "POST /inquiries": { summary: "Log an enquiry: find-or-create the client, open the gig, record the first message", description: "The main entry point for a forwarded text or DM. Fully idempotent." },
  "GET /availability": { summary: "Whether a date and time is free", params: ["date", "start", "end", "buffer_minutes"] },
  "GET /packages": { summary: "The rate card", params: ["active", "event_type"] },
  "POST /packages": { summary: "Add a package (admin)" },
  "PATCH /packages/:id": { summary: "Change a package (admin)" },
  "DELETE /packages/:id": { summary: "Soft-delete a package (admin)" },
  "POST /gigs/:id/quote": { summary: "Build and save a quote on a gig", description: "Returns lines, subtotal, deposit and balance. Anything off the rate card, discounted or unpriced comes back needs_approval with reasons, saved as a draft. Does not send." },
  "POST /gigs/:id/quote/send": { summary: "Send a quote (send scope + approval)" },
  "POST /gigs/:id/booking-bundle": { summary: "Prepare the contract and deposit invoice as drafts" },
  "POST /gigs/:id/booking-bundle/send": { summary: "Send the prepared bundle (send scope + approval)" },
  "GET /contracts": { summary: "List contracts", params: ["status", "client_id", "gig_id", "limit", "cursor"] },
  "POST /contracts": { summary: "Draw up a contract from a gig" },
  "GET /contracts/:id": { summary: "One contract" },
  "PATCH /contracts/:id": { summary: "Change an unsigned contract" },
  "POST /contracts/:id/send": { summary: "Send a contract for signature (send scope + approval)" },
  "GET /invoices": { summary: "List invoices", params: ["status", "client_id", "gig_id", "overdue", "updated_since", "limit", "cursor"] },
  "POST /invoices": { summary: "Raise an invoice" },
  "GET /invoices/:id": { summary: "One invoice" },
  "PATCH /invoices/:id": { summary: "Change an invoice's status, dates or notes" },
  "DELETE /invoices/:id": { summary: "Soft-delete an invoice with no payments (admin)" },
  "POST /invoices/:id/payments": { summary: "Record a payment or deposit" },
  "POST /invoices/:id/send": { summary: "Send an invoice (send scope + approval)" },
  "GET /needs-attention": { summary: "What actually needs Rohan, worst first", params: ["severity", "kind", "limit"] },
  "GET /follow-ups/due": { summary: "Follow-ups whose date has arrived, with full context", params: ["before"] },
  "GET /communications": { summary: "Message history", params: ["client_id", "gig_id", "since", "limit", "cursor"] },
  "POST /communications": { summary: "Log a conversation" },
  "GET /dashboard/summary": { summary: "Counts and money totals, computed from the same records the lists return" },
  "GET /audit-log": { summary: "Every write, append-only", params: ["since", "resource", "actor", "limit", "cursor"] },
  "GET /settings": { summary: "Business settings, including the one deposit rule" },
  "PATCH /settings": { summary: "Change settings (admin). Invoice and contract counters cannot be reset here." },
  "GET /export": { summary: "Full JSON export of the account (admin)" },
  "GET /webhooks": { summary: "Webhook subscriptions (admin)" },
  "POST /webhooks": { summary: "Subscribe to events (admin). The signing secret is shown once." },
  "DELETE /webhooks/:id": { summary: "Remove a subscription (admin)" },
  "POST /webhooks/:id/test": { summary: "Send a test event (admin)" },
  "GET /webhooks/deliveries": { summary: "Recent delivery attempts (admin)" },
};

const SCOPES: [RegExp, string][] = [
  [/^(DELETE|PATCH) \/settings/, "admin"],
  [/\/(webhooks|export)/, "admin"],
  [/^DELETE /, "admin"],
  [/\/(send)$/, "send"],
  [/^(POST|PATCH) /, "write"],
  [/^GET /, "read"],
];
const scopeFor = (route: string) => SCOPES.find(([re]) => re.test(route))?.[1] ?? "read";

const yamlString = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function buildSpec(): string {
  const routes = listRoutes().map(r => r.replace(`${BASE_PATH}`, ""));
  const byPath = new Map<string, { method: string; key: string }[]>();

  for (const full of routes) {
    const [method, pattern] = full.split(" ");
    const openapiPath = pattern.replace(/:(\w+)/g, "{$1}");
    const list = byPath.get(openapiPath) ?? [];
    list.push({ method: method.toLowerCase(), key: `${method} ${pattern}` });
    byPath.set(openapiPath, list);
  }

  const lines: string[] = [];
  lines.push("# GENERATED FILE — do not edit by hand.");
  lines.push("# Produced from the router's route table by `npm run openapi` in functions/.");
  lines.push("# A test asserts this file and the code describe exactly the same routes.");
  lines.push("openapi: 3.1.0");
  lines.push("info:");
  lines.push("  title: DJ ClientFlow API");
  lines.push(`  version: ${yamlString(API_VERSION)}`);
  lines.push("  description: |");
  lines.push("    Read and write one DJ's ClientFlow account: clients, gigs, quotes,");
  lines.push("    contracts, invoices, payments and follow-ups.");
  lines.push("");
  lines.push("    Authenticate with `Authorization: Bearer <api-key>`. Keys carry scopes:");
  lines.push("    `read`, `write`, `send` and `admin`. Preparing work needs `write`;");
  lines.push("    anything that reaches a client needs `send` AND approval; settings and");
  lines.push("    deletions need `admin`.");
  lines.push("");
  lines.push("    Timestamps are ISO 8601 in UTC. Event dates are local dates");
  lines.push("    (YYYY-MM-DD) in America/New_York and never shift.");
  lines.push("");
  lines.push("    Every POST accepts an `Idempotency-Key` header. The same key with the");
  lines.push("    same body within 24 hours replays the original response; with a");
  lines.push("    different body it is a 409.");
  lines.push("servers:");
  lines.push("  - url: https://YOUR-FUNCTION-URL");
  lines.push("    description: The address `firebase deploy` printed for the `api` function");
  lines.push("security:");
  lines.push("  - BearerKey: []");
  lines.push("components:");
  lines.push("  securitySchemes:");
  lines.push("    BearerKey:");
  lines.push("      type: http");
  lines.push("      scheme: bearer");
  lines.push("  parameters:");
  lines.push("    Limit:");
  lines.push("      { name: limit, in: query, schema: { type: integer, default: 50, maximum: 200 } }");
  lines.push("    Cursor:");
  lines.push("      { name: cursor, in: query, schema: { type: string }, description: From a previous response's next_cursor }");
  lines.push("  schemas:");
  lines.push("    Error:");
  lines.push("      type: object");
  lines.push("      properties:");
  lines.push("        error:");
  lines.push("          type: object");
  lines.push("          properties:");
  lines.push("            code: { type: string, enum: [invalid_request, unauthenticated, forbidden_scope, not_found, conflict, unprocessable, needs_approval, rate_limited, internal] }");
  lines.push("            message: { type: string }");
  lines.push("            fields: { type: object, additionalProperties: { type: string } }");
  lines.push("            request_id: { type: string }");
  lines.push("    Page:");
  lines.push("      type: object");
  lines.push("      properties:");
  lines.push("        data: { type: array, items: { type: object } }");
  lines.push("        next_cursor: { type: [string, 'null'] }");
  lines.push("paths:");

  // The unauthenticated routes, which are not in the table.
  lines.push("  /health:");
  lines.push("    get:");
  lines.push("      summary: Liveness, version and server time");
  lines.push("      security: []");
  lines.push("      responses:");
  lines.push('        "200": { description: The service is up }');

  for (const [path, methods] of [...byPath.entries()].sort()) {
    lines.push(`  ${BASE_PATH}${path}:`);
    const pathParams = [...path.matchAll(/\{(\w+)\}/g)].map(m => m[1]);
    if (pathParams.length) {
      lines.push("    parameters:");
      for (const p of pathParams) {
        lines.push(`      - { name: ${p}, in: path, required: true, schema: { type: string } }`);
      }
    }
    for (const { method, key } of methods) {
      const doc = DOCS[key];
      if (!doc) throw new Error(`No documentation for route ${key} — add it to DOCS in src/cli/openapi.ts`);
      lines.push(`    ${method}:`);
      lines.push(`      summary: ${yamlString(doc.summary)}`);
      if (doc.description) lines.push(`      description: ${yamlString(doc.description)}`);
      lines.push(`      x-required-scope: ${scopeFor(key)}`);
      if (method !== "get") lines.push("      x-idempotency: Accepts an Idempotency-Key header.");
      const query = (doc.params ?? []).filter(p => !pathParams.includes(p));
      if (query.length) {
        lines.push("      parameters:");
        for (const p of query) {
          if (p === "limit") { lines.push("        - $ref: '#/components/parameters/Limit'"); continue; }
          if (p === "cursor") { lines.push("        - $ref: '#/components/parameters/Cursor'"); continue; }
          lines.push(`        - { name: ${p}, in: query, schema: { type: string } }`);
        }
      }
      lines.push("      responses:");
      const ok = method === "post" && !/\/(send|restore|test)$/.test(key) ? "201" : "200";
      lines.push(`        "${ok}":`);
      lines.push("          description: Success");
      if (method === "get" && (doc.params ?? []).includes("cursor")) {
        lines.push("          content: { application/json: { schema: { $ref: '#/components/schemas/Page' } } }");
      }
      for (const [code, desc] of [
        ["400", "Validation failed; `fields` names what"],
        ["401", "No key, unknown key, or revoked key"],
        ["403", "The key lacks the required scope"],
        ["404", "No such record"],
        ["409", "Duplicate, or an Idempotency-Key reused with a different body"],
        ["422", "A business rule said no — including an approval gate"],
        ["429", "Rate limited; see Retry-After"],
      ] as const) {
        lines.push(`        "${code}": { description: ${yamlString(desc)}, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }`);
      }
    }
  }

  return lines.join("\n") + "\n";
}

/** Route keys the spec describes, for the drift test. */
export const documentedRoutes = () => Object.keys(DOCS).sort();
export const actualRoutes = () => listRoutes().map(r => r.replace(BASE_PATH, "")).sort();

if (require.main === module) {
  const out = resolve(__dirname, "../../../../docs/openapi.yaml");
  writeFileSync(out, buildSpec());
  console.log(`Wrote ${out} (${actualRoutes().length} routes).`);
}

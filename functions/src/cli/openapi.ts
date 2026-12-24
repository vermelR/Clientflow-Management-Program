#!/usr/bin/env node
/* Generates docs/openapi.yaml from the router's own route table.

   The spec is generated rather than hand-written so it cannot drift
   from the code; `npm test` asserts that every route is described and
   that nothing is described that does not exist. */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { API_VERSION, BASE_PATH, listRoutes } from "../http/router";
import * as S from "../schemas";

/** `query` and `body` are the validators the services themselves use, so
    the published fields and limits are the enforced ones. */
interface Doc { summary: string; description?: string; query?: z.ZodType; body?: z.ZodType }

/** One line per route, in the router's own notation. */
export const DOCS: Record<string, Doc> = {
  "GET /me": { summary: "Who this key belongs to, and what it may do" },
  "GET /clients": { summary: "List clients", query: S.clientsQuery },
  "POST /clients": { summary: "Add a client", description: "409 with the existing client's id if the email, phone or handle is already on file. Send allow_duplicate to override.", body: S.createClient },
  "GET /clients/:id": { summary: "One client, with gigs, invoices, lifetime paid and what is open" },
  "PATCH /clients/:id": { summary: "Change a client — including logging an email or phone when a referral replies", body: S.updateClient },
  "DELETE /clients/:id": { summary: "Soft-delete a client (admin)" },
  "POST /clients/:id/restore": { summary: "Restore a soft-deleted client (admin)" },
  "GET /clients/:id/communications": { summary: "That client's message history", query: S.communicationsQuery },
  "POST /clients/:id/communications": { summary: "Log a conversation with that client", body: S.createCommunication.omit({ client_id: true }) },
  "GET /gigs": { summary: "List gigs and enquiries", query: S.gigsQuery },
  "POST /gigs": { summary: "Create a gig", description: "Creating one as booked requires approved_by \"rohan\" or an admin key.", body: S.createGig },
  "GET /gigs/:id": { summary: "One gig, with client, money, contract and invoice state, messages and next actions" },
  "PATCH /gigs/:id": { summary: "Change a gig or move it along the pipeline", description: "Status transitions are validated. Booking needs approval; un-booking needs an admin key.", body: S.updateGig },
  "DELETE /gigs/:id": { summary: "Soft-delete a gig (admin)" },
  "POST /gigs/:id/restore": { summary: "Restore a soft-deleted gig (admin)" },
  "POST /gigs/:id/expenses": { summary: "Add a cost to a gig", body: S.createExpense },
  "POST /inquiries": { summary: "Log an enquiry: find-or-create the client, open the gig, record the first message", description: "The main entry point for a forwarded text or DM. Fully idempotent.", body: S.createInquiry },
  "GET /availability": { summary: "Whether a date and time is free", query: S.availabilityQuery },
  "GET /packages": { summary: "The rate card", query: S.packagesQuery },
  "POST /packages": { summary: "Add a package (admin)", body: S.createPackage },
  "PATCH /packages/:id": { summary: "Change a package (admin)", body: S.updatePackage },
  "DELETE /packages/:id": { summary: "Soft-delete a package (admin)" },
  "POST /gigs/:id/quote": { summary: "Build and save a quote on a gig", description: "Returns lines, subtotal, deposit and balance. Anything off the rate card, discounted or unpriced comes back needs_approval with reasons, saved as a draft. Does not send.", body: S.buildQuoteInput },
  "POST /gigs/:id/quote/send": { summary: "Send a quote (send scope + approval)", body: S.sendRequest },
  "POST /gigs/:id/booking-bundle": { summary: "Prepare the contract and the invoice as drafts", description: "The invoice carries the whole quote, with the deposit due stated on it. Asked again, it refreshes the same two drafts." },
  "POST /gigs/:id/booking-bundle/send": { summary: "Send the prepared bundle (send scope + approval)", body: S.sendRequest },
  "GET /contracts": { summary: "List contracts", query: S.contractsQuery },
  "POST /contracts": { summary: "Draw up a contract from a gig", body: S.createContract },
  "GET /contracts/:id": { summary: "One contract" },
  "PATCH /contracts/:id": { summary: "Change an unsigned contract", body: S.updateContract },
  "POST /contracts/:id/send": { summary: "Send a contract for signature (send scope + approval)", body: S.sendRequest },
  "GET /invoices": { summary: "List invoices", query: S.invoicesQuery },
  "POST /invoices": { summary: "Raise an invoice", body: S.createInvoice },
  "GET /invoices/:id": { summary: "One invoice" },
  "PATCH /invoices/:id": { summary: "Change an invoice", description: "Items, discounts and tax can change only while it is an unpaid draft. Moving a draft to sent goes through the send gate.", body: S.updateInvoice },
  "DELETE /invoices/:id": { summary: "Soft-delete an invoice with no payments (admin)" },
  "POST /invoices/:id/payments": { summary: "Record a payment or deposit", body: S.recordPayment },
  "POST /invoices/:id/send": { summary: "Send an invoice (send scope + approval)", body: S.sendRequest },
  "GET /needs-attention": { summary: "What actually needs Rohan, worst first", query: S.attentionQuery },
  "GET /follow-ups/due": { summary: "Follow-ups whose date has arrived, with full context", query: S.followUpsQuery },
  "GET /communications": { summary: "Message history", query: S.communicationsQuery },
  "POST /communications": { summary: "Log a conversation", body: S.createCommunication },
  "GET /dashboard/summary": { summary: "Counts and money totals, computed from the same records the lists return" },
  "GET /audit-log": { summary: "Every write, append-only", query: S.auditQuery },
  "GET /settings": { summary: "Business settings, including the one deposit rule" },
  "PATCH /settings": { summary: "Change settings (admin). Invoice and contract counters cannot be reset here.", body: S.updateSettings },
  "GET /export": { summary: "Full JSON export of the account (admin)" },
  "POST /packages/:id/restore": { summary: "Restore a soft-deleted package (admin)" },
  "POST /invoices/:id/restore": { summary: "Restore a soft-deleted invoice (admin)" },
  "GET /templates": { summary: "Message templates, with the variables each one uses" },
  "PATCH /templates/:id": { summary: "Reword a template (admin)", body: S.updateTemplate },
  "POST /templates/:id/preview": { summary: "Fill in a template for a client, gig, invoice or contract. Never sends.", body: S.previewTemplate },
  "GET /webhooks": { summary: "Webhook subscriptions (admin)" },
  "POST /webhooks": { summary: "Subscribe to events (admin). The signing secret is shown once.", body: S.createWebhook },
  "DELETE /webhooks/:id": { summary: "Remove a subscription (admin)" },
  "POST /webhooks/:id/test": { summary: "Send a test event (admin)" },
  "GET /webhooks/deliveries": { summary: "Recent delivery attempts (admin)" },
};

const SCOPES: [RegExp, string][] = [
  [/^(DELETE|PATCH) \/settings/, "admin"],
  [/\/(webhooks|export)/, "admin"],
  [/^DELETE /, "admin"],
  [/^PATCH \/templates/, "admin"],
  [/\/restore$/, "admin"],
  [/^(POST|PATCH) \/packages/, "admin"],
  [/\/preview$/, "read"],
  [/\/(send)$/, "send"],
  [/^(POST|PATCH) /, "write"],
  [/^GET /, "read"],
];
const scopeFor = (route: string) => SCOPES.find(([re]) => re.test(route))?.[1] ?? "read";

const yamlString = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const schemaOf = (schema: z.ZodType) => {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  return json;
};
// JSON is YAML, so a schema can sit on one line as it is.
const requestBody = (schema: z.ZodType) =>
  ["      requestBody:", `        content: { application/json: { schema: ${JSON.stringify(schemaOf(schema))} } }`];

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
  lines.push("    Unknown body fields are dropped and named back in `ignored_fields`.");
  lines.push("");
  lines.push("    Every POST and PATCH accepts an `Idempotency-Key` header. The same key with the");
  lines.push("    same body within 24 hours replays the original response; with a");
  lines.push("    different body it is a 409.");
  lines.push("servers:");
  lines.push("  - url: https://REGION-PROJECT.cloudfunctions.net");
  lines.push("    description: The address `firebase deploy` printed for the `api` function");
  lines.push("security:");
  lines.push("  - BearerKey: []");
  lines.push("components:");
  lines.push("  securitySchemes:");
  lines.push("    BearerKey:");
  lines.push("      type: http");
  lines.push("      scheme: bearer");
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

  // Three things outside the route table.
  lines.push("  /api/v1/health:", "    get:", "      summary: Liveness, version and server time", "      security: []",
    "      responses:", '        "200": { description: The service is up }');
  lines.push("  /api/v1/public/inquiries:", "    post:",
    "      summary: The website enquiry form. 404 unless switched on; see docs/DEPLOY.md",
    "      security: []", ...requestBody(S.publicInquiry), "      responses:",
    '        "202": { description: Received. The answer is the same whoever is asking. }',
    '        "429": { description: Too many from this address }');
  lines.push("  /api/v1/mcp:", "    post:", "      summary: The MCP endpoint, JSON-RPC 2.0. See docs/MCP.md",
    "      x-required-scope: read", "      responses:",
    '        "200": { description: A JSON-RPC response }', '        "202": { description: A notification was accepted }');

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
      if (method === "post" || method === "patch") lines.push("      x-idempotency: Accepts an Idempotency-Key header.");
      if (doc.query) {
        const q = schemaOf(doc.query) as { properties: Record<string, unknown>; required?: string[] };
        lines.push("      parameters:");
        for (const [name, schema] of Object.entries(q.properties)) {
          if (pathParams.includes(name) || (path.startsWith("/clients/{id}") && name === "client_id")) continue;
          lines.push(`        - { name: ${name}, in: query, required: ${(q.required ?? []).includes(name)}, schema: ${JSON.stringify(schema)} }`);
        }
      }
      if (doc.body) lines.push(...requestBody(doc.body));
      lines.push("      responses:");
      const ok = method === "post" && !/\/(send|restore|test|preview)$/.test(key) ? "201" : "200";
      lines.push(`        "${ok}":`);
      lines.push("          description: Success");
      if (method === "get" && /^GET \/(clients|gigs|invoices|contracts|packages|communications|audit-log|templates|webhooks|needs-attention|follow-ups\/due|webhooks\/deliveries|clients\/:id\/communications)$/.test(key)) {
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
  const out = resolve(__dirname, "../../../docs/openapi.yaml");
  writeFileSync(out, buildSpec());
  console.log(`Wrote ${out} (${actualRoutes().length} routes).`);
}

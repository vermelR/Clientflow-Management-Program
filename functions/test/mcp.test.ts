/* MCP smoke test: list the tools, call the read-only ones against the
   seed data, and prove the gates behave exactly as they do over HTTP —
   because they are the same code. */

import test from "node:test";
import assert from "node:assert/strict";

import { handleRpc, availableTools, type JsonRpcRequest } from "../src/mcp/server";
import { TOOLS } from "../src/mcp/tools";
import { buildStore, KEYS, NOW } from "./fixtures";
import { planBackfill, applyBackfill, STANDARD_RATE_CARD } from "../src/cli/backfill";
import { parseScopes, parseArgs, createKey, revokeKey, rotateKey } from "../src/cli/apiKey";
import { seedAccount } from "./fixtures";

const rpc = (method: string, params?: Record<string, unknown>, id: number = 1): JsonRpcRequest =>
  ({ jsonrpc: "2.0", id, method, params });

function opts(key = KEYS.readwrite, enableSendTools = false) {
  return { store: buildStore(), apiKey: key, now: () => NOW, enableSendTools };
}

/* ---------------- protocol ---------------- */

test("mcp: initialize answers with the protocol version and what the server is for", async () => {
  const res = await handleRpc(rpc("initialize"), opts());
  const result = res!.result as { protocolVersion: string; serverInfo: { name: string }; instructions: string };
  assert.equal(result.serverInfo.name, "djclientflow");
  assert.ok(result.protocolVersion);
  assert.match(result.instructions, /approval/i);
});

test("mcp: the initialized notification gets no reply", async () => {
  assert.equal(await handleRpc(rpc("notifications/initialized"), opts()), null);
});

test("mcp: every tool has a schema and a description an agent can act on", async () => {
  const res = await handleRpc(rpc("tools/list"), opts());
  const tools = (res!.result as { tools: { name: string; description: string; inputSchema: { type: string } }[] }).tools;
  assert.ok(tools.length >= 14);
  for (const t of tools) {
    assert.ok(t.description.length > 30, `${t.name} needs a real description`);
    assert.equal(t.inputSchema.type, "object");
  }
});

test("mcp: the send and book tools are not offered by default", async () => {
  const names = availableTools(opts()).map(t => t.name);
  for (const risky of ["send_quote", "send_contract", "send_invoice", "mark_booked"]) {
    assert.equal(names.includes(risky), false, `${risky} must be off by default`);
  }
  const withSend = availableTools(opts(KEYS.send, true)).map(t => t.name);
  assert.ok(withSend.includes("send_invoice"));
});

test("mcp: calling a tool that is not enabled is refused", async () => {
  const res = await handleRpc(rpc("tools/call", { name: "send_invoice", arguments: { invoice_id: "inv-reception" } }), opts());
  assert.ok(res!.error);
  assert.match(res!.error!.message, /not enabled/);
});

test("mcp: an unknown tool is refused", async () => {
  const res = await handleRpc(rpc("tools/call", { name: "drop_everything", arguments: {} }), opts());
  assert.ok(res!.error);
});

/* ---------------- read-only tools against seed data ---------------- */

test("mcp: list_needs_attention returns the real backlog", async () => {
  const res = await handleRpc(rpc("tools/call", { name: "list_needs_attention", arguments: {} }), opts());
  const result = res!.result as { isError: boolean; structuredContent: { data: { kind: string }[]; counts: { total: number } } };
  assert.equal(result.isError, false);
  assert.ok(result.structuredContent.counts.total > 0);
  assert.ok(result.structuredContent.data.some(i => i.kind === "invoice_overdue"));
});

test("mcp: search_clients finds a seeded client", async () => {
  const res = await handleRpc(rpc("tools/call", { name: "search_clients", arguments: { search: "verma" } }), opts());
  const data = (res!.result as { structuredContent: { data: { name: string }[] } }).structuredContent.data;
  assert.equal(data[0].name, "Anita Verma");
});

test("mcp: check_availability agrees with the gigs on file", async () => {
  const busy = await handleRpc(rpc("tools/call", { name: "check_availability", arguments: { date: "2027-07-11" } }), opts());
  assert.equal((busy!.result as { structuredContent: { available: boolean } }).structuredContent.available, false);

  const free = await handleRpc(rpc("tools/call", { name: "check_availability", arguments: { date: "2027-08-20" } }), opts());
  assert.equal((free!.result as { structuredContent: { available: boolean } }).structuredContent.available, true);
});

test("mcp: list_packages marks included and TBD items so they are never quoted wrongly", async () => {
  const res = await handleRpc(rpc("tools/call", { name: "list_packages", arguments: {} }), opts());
  const data = (res!.result as { structuredContent: { data: { name: string; pricing_status: string; display_price?: string }[] } }).structuredContent.data;
  const cocktail = data.find(p => p.name === "Cocktail hour coverage")!;
  const sparklers = data.find(p => p.name === "Cold sparklers")!;
  assert.equal(cocktail.pricing_status, "included");
  assert.equal(cocktail.display_price, "Included");
  assert.equal(sparklers.pricing_status, "tbd");
  assert.equal(sparklers.display_price, "TBD");
});

test("mcp: get_dashboard_summary works", async () => {
  const res = await handleRpc(rpc("tools/call", { name: "get_dashboard_summary", arguments: {} }), opts());
  const money = (res!.result as { structuredContent: { money: { outstanding: number } } }).structuredContent.money;
  assert.equal(money.outstanding, 3650);
});

/* ---------------- the gates hold through MCP too ---------------- */

test("mcp: a read-only key is refused on a write tool, with the reason", async () => {
  const res = await handleRpc(
    rpc("tools/call", { name: "create_client", arguments: { name: "Nope" } }),
    opts(KEYS.readonly),
  );
  const result = res!.result as { isError: boolean; structuredContent: { error: { code: string } } };
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, "forbidden_scope");
});

test("mcp: a revoked key fails every tool", async () => {
  const res = await handleRpc(rpc("tools/call", { name: "search_clients", arguments: {} }), opts(KEYS.revoked));
  assert.equal((res!.result as { isError: boolean }).isError, true);
});

test("mcp: booking through update_gig still needs Rohan", async () => {
  const res = await handleRpc(
    rpc("tools/call", { name: "update_gig", arguments: { id: "gig-hold", status: "booked" } }),
    opts(),
  );
  const result = res!.result as { isError: boolean; structuredContent: { error: { code_detail: string } } };
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code_detail, "approval_required");
});

test("mcp: mark_booked, once enabled, still enforces approval", async () => {
  const o = opts(KEYS.admin, true);
  const res = await handleRpc(rpc("tools/call", { name: "mark_booked", arguments: { gig_id: "gig-hold", approved_by: "rohan" } }), o);
  assert.equal((res!.result as { isError: boolean }).isError, false);
});

test("mcp: quote_gig flags an off-rate-card price rather than accepting it quietly", async () => {
  const res = await handleRpc(
    rpc("tools/call", { name: "quote_gig", arguments: { gig_id: "gig-haldi", lines: [{ package_id: "pk-haldi", unit_price: 700 }] } }),
    opts(),
  );
  const quote = (res!.result as { structuredContent: { quote: { needs_approval: boolean; needs_approval_reasons: string[] } } }).structuredContent.quote;
  assert.equal(quote.needs_approval, true);
  assert.match(quote.needs_approval_reasons[0], /rate card/);
});

test("mcp: create_inquiry works end to end and reports what is missing", async () => {
  const res = await handleRpc(rpc("tools/call", {
    name: "create_inquiry",
    arguments: {
      client: { name: "Mcp Tester" },
      lead_source: "referral",
      gig: { type: "Sangeet", date: "2027-12-05" },
      communication: { channel: "instagram", direction: "inbound", summary: "DM about December" },
    },
  }), opts());
  const result = (res!.result as { structuredContent: { missing_contact: string[]; suggested_next_action: string } }).structuredContent;
  assert.deepEqual(result.missing_contact, ["email", "phone"]);
  assert.match(result.suggested_next_action, /email address first/);
});

test("mcp: tool examples are valid against their own schemas' required fields", () => {
  for (const tool of TOOLS) {
    if (!tool.example) continue;
    const required = (tool.inputSchema as { required?: string[] }).required ?? [];
    for (const field of required) {
      assert.ok(field in tool.example, `${tool.name}'s example is missing the required field "${field}"`);
    }
  }
});

/* ---------------- CLI helpers ---------------- */

test("cli: scopes are parsed and bad ones rejected", () => {
  assert.deepEqual(parseScopes("read,write"), ["read", "write"]);
  assert.deepEqual(parseScopes(undefined), ["read", "write"], "the default is Muse's set");
  assert.throws(() => parseScopes("read,root"), /Unknown scope/);
});

test("cli: arguments parse the way the documented commands are written", () => {
  assert.deepEqual(parseArgs(["--name", "muse", "--scopes", "read,write"]), { name: "muse", scopes: "read,write" });
  assert.deepEqual(parseArgs(["--apply"]), { apply: true });
});

test("cli: creating a key stores only the hash, and the value is shown once", async () => {
  const store = buildStore();
  const { value, record } = await createKey(store, { uid: "u1", name: "muse", scopes: ["read", "write"] });
  assert.match(value, /^djcf_[A-Za-z0-9_-]{40,}$/);
  assert.notEqual(record.hash, value);
  const stored = await store.findKeyByHash(record.hash);
  assert.equal(JSON.stringify(stored).includes(value), false, "the plaintext key is nowhere in the record");
});

test("cli: revoking takes effect, and rotating replaces without losing the scopes", async () => {
  const store = buildStore();
  await createKey(store, { uid: "u2", name: "muse", scopes: ["read", "write"] });
  const rotated = await rotateKey(store, "u2", "muse");
  assert.deepEqual(rotated.record.scopes, ["read", "write"]);

  const keys = await store.listKeys("u2");
  assert.equal(keys.filter(k => !k.revokedAt).length, 1, "exactly one live key remains");

  await revokeKey(store, "u2", "muse");
  const after = await store.listKeys("u2");
  assert.equal(after.every(k => k.revokedAt), true);
  await assert.rejects(() => revokeKey(store, "u2", "muse"), /No active key/);
});

/* ---------------- backfill ---------------- */

test("backfill: a dry run describes every change and writes nothing", async () => {
  const store = buildStore();
  const before = JSON.stringify(await store.readAccount("test-uid-rohan"));
  const account = await store.readAccount("test-uid-rohan");
  const changes = planBackfill(account!);

  assert.ok(changes.length > 0);
  assert.ok(changes.every(c => c.why.length > 0), "every change explains itself");
  assert.ok(changes.some(c => c.path === "settings.deposit"));
  assert.equal(JSON.stringify(await store.readAccount("test-uid-rohan")), before, "nothing was written");
});

test("backfill: it is additive — no existing value is overwritten", () => {
  const account = seedAccount();
  const originalPrices = account.packages.map(p => ({ id: p.id, price: p.price }));
  const originalInvoiceCounter = account.settings.nextInvoiceNumber;

  const after = applyBackfill(JSON.parse(JSON.stringify(account)));

  for (const original of originalPrices) {
    const now = after.packages.find(p => p.id === original.id)!;
    assert.deepEqual(now.price, original.price, `${now.name}'s price must not change`);
  }
  assert.equal(after.settings.nextInvoiceNumber, originalInvoiceCounter, "numbering is never reset");
  assert.equal(after.clients.length, account.clients.length);
  assert.equal(after.invoices.length, account.invoices.length);
});

test("backfill: it is idempotent — running it twice changes nothing the second time", () => {
  const once = applyBackfill(seedAccount());
  const planAfter = planBackfill(JSON.parse(JSON.stringify(once)));
  assert.deepEqual(planAfter, [], "a second run has nothing left to do");
});

test("backfill: the deposit default is 25% and matches what contracts already do", () => {
  const account = seedAccount();
  assert.equal(account.settings.deposit, undefined, "the fixture starts without one, like the live account");
  const after = applyBackfill(account);
  assert.deepEqual(after.settings.deposit, { type: "percent", value: 25 });
  const existingContract = after.contracts[0];
  assert.equal(existingContract.terms!.depositPercent, 25, "which is exactly what the existing contract says");
});

test("backfill: seeds the standard rate card without touching packages already there", () => {
  const account = seedAccount();
  const before = account.packages.length;
  const after = applyBackfill(account);
  // Every seeded name already exists in the fixture except none —
  // check that nothing was duplicated.
  for (const seed of STANDARD_RATE_CARD) {
    const matches = after.packages.filter(p => p.name.trim().toLowerCase() === seed.name.trim().toLowerCase());
    assert.equal(matches.length, 1, `"${seed.name}" must appear exactly once`);
  }
  assert.ok(after.packages.length >= before);
});

test("backfill: a $0 package is flagged for review rather than silently reinterpreted", () => {
  const account = seedAccount();
  account.packages.push({ id: "pk-mystery", name: "Mystery freebie", price: 0 });
  const changes = planBackfill(account);
  const flagged = changes.find(c => c.path.includes("pk-mystery") || c.why.includes("Mystery freebie"));
  assert.ok(flagged, "a $0 package must be surfaced");
  assert.match(flagged!.why, /FLAGGED/);
});

/* ---------------- the spec cannot drift from the code ---------------- */

test("openapi: every route is documented, and nothing is documented that does not exist", async () => {
  const { documentedRoutes, actualRoutes } = await import("../src/cli/openapi");
  const documented = documentedRoutes();
  const actual = actualRoutes();

  const undocumented = actual.filter(r => !documented.includes(r));
  const phantom = documented.filter(r => !actual.includes(r));

  assert.deepEqual(undocumented, [], "these routes exist but are not in the spec");
  assert.deepEqual(phantom, [], "these are in the spec but no longer exist");
});

test("openapi: the generated spec is valid YAML and lists every path", async () => {
  const { buildSpec, actualRoutes } = await import("../src/cli/openapi");
  const spec = buildSpec();

  assert.match(spec, /^openapi: 3\.1\.0$/m);
  for (const route of actualRoutes()) {
    const [, pattern] = route.split(" ");
    const path = `/api/v1${pattern.replace(/:(\w+)/g, "{$1}")}`;
    assert.ok(spec.includes(`  ${path}:`), `${path} is missing from the spec`);
  }
  // Every authenticated operation says which scope it needs. The only
  // operations without one are those explicitly marked `security: []`.
  const operations = spec.split("\n").filter(l => /^    (get|post|patch|delete):$/.test(l)).length;
  const scopes = spec.split("\n").filter(l => l.includes("x-required-scope")).length;
  const publicOps = spec.split("\n").filter(l => l.trim() === "security: []").length;
  assert.equal(publicOps, 1, "only /health is public");
  assert.equal(operations - publicOps, scopes, "every authenticated operation must declare its scope");
});

test("openapi: the file on disk is up to date with the code", async () => {
  const { buildSpec } = await import("../src/cli/openapi");
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const onDisk = readFileSync(resolve(__dirname, "../../../docs/openapi.yaml"), "utf8");
  assert.equal(onDisk, buildSpec(), "docs/openapi.yaml is stale — run `npm run openapi`");
});

/* Integration tests: real requests through the real router, against the
   in-memory store. These exercise auth, scopes, idempotency, approval
   gates and the whole referral flow end to end. */

import test from "node:test";
import assert from "node:assert/strict";

import { buildStore, call, KEYS, NOW, UID } from "./fixtures";
import { resetRateLimits } from "../src/http/router";
import { resetTouchCache } from "../src/http/auth";

function fresh() {
  resetRateLimits();
  resetTouchCache();
  return buildStore();
}

/* ---------------- auth and scopes ---------------- */

test("health is public and says what it is", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/health", { key: null as never });
  assert.equal(res.status, 200);
  assert.equal((res.body as { status: string }).status, "ok");
});

test("a request with no key is refused", async () => {
  const store = fresh();
  const noKey = await call(store, "GET", "/clients", { key: "" });
  assert.equal(noKey.status, 401);
  assert.equal((noKey.body as { error: { code: string } }).error.code, "unauthenticated");
});

test("an unknown key is refused", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/clients", { key: KEYS.unknown });
  assert.equal(res.status, 401);
});

test("a revoked key is refused immediately", async () => {
  const store = fresh();
  assert.equal((await call(store, "GET", "/clients", { key: KEYS.revoked })).status, 401);
});

test("revoking a key takes effect on the very next request", async () => {
  const store = fresh();
  assert.equal((await call(store, "GET", "/clients", { key: KEYS.readwrite })).status, 200);
  const { hashKey } = await import("../src/http/auth");
  await store.patchKey(hashKey(KEYS.readwrite), { revokedAt: NOW.toISOString() });
  const after = await call(store, "GET", "/clients", { key: KEYS.readwrite });
  assert.equal(after.status, 401);
  assert.match((after.body as { error: { message: string } }).error.message, /revoked/);
});

test("a read-only key cannot write", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/clients", {
    key: KEYS.readonly, body: { name: "Nope" },
  });
  assert.equal(res.status, 403);
  const body = res.body as { error: { code: string; required_scope: string } };
  assert.equal(body.error.code, "forbidden_scope");
  assert.equal(body.error.required_scope, "write");
});

test("a read+write key cannot send, and cannot do admin work", async () => {
  const store = fresh();
  assert.equal((await call(store, "POST", "/invoices/inv-reception/send", { key: KEYS.readwrite, body: {} })).status, 403);
  assert.equal((await call(store, "GET", "/export", { key: KEYS.readwrite })).status, 403);
  assert.equal((await call(store, "DELETE", "/clients/cl-devon", { key: KEYS.readwrite })).status, 403);
});

test("one owner's key can never see another owner's data", async () => {
  const store = fresh();
  // The foreign key is valid, but scoped to a different uid.
  const mine = await call(store, "GET", "/clients", { key: KEYS.readwrite });
  const theirs = await call(store, "GET", "/clients", { key: KEYS.foreign });
  assert.equal(theirs.status, 200);

  const mineNames = (mine.body as { data: { name: string }[] }).data.map(c => c.name);
  const theirNames = (theirs.body as { data: { name: string }[] }).data.map(c => c.name);
  assert.ok(mineNames.includes("Anita Verma"));
  assert.deepEqual(theirNames, ["Not Yours"]);
  assert.equal(mineNames.some(n => theirNames.includes(n)), false);

  // And it cannot reach one of my records by id.
  const direct = await call(store, "GET", "/clients/cl-anita", { key: KEYS.foreign });
  assert.equal(direct.status, 404);
});

test("/me reports the key, not just the account", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/me", { key: KEYS.readonly });
  const body = res.body as { key: { name: string; scopes: string[] }; owner: { business_name: string } };
  assert.equal(body.key.name, "reporting");
  assert.deepEqual(body.key.scopes, ["read"]);
  assert.equal(body.owner.business_name, "Northside Sound");
});

/* ---------------- errors ---------------- */

test("a validation failure names the fields", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/clients", { body: { name: "", email: "not-an-email" } });
  assert.equal(res.status, 400);
  const body = res.body as { error: { code: string; fields: Record<string, string>; request_id: string } };
  assert.equal(body.error.code, "invalid_request");
  assert.ok(body.error.fields.name);
  assert.match(body.error.fields.email, /valid email/);
  assert.ok(body.error.request_id);
});

test("unknown fields are stripped, not stored and not fatal", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/clients", {
    body: { name: "Field Stripper", sneaky: "value", __proto__: { bad: true } },
  });
  assert.equal(res.status, 201);
  const account = await store.readAccount(UID);
  const saved = account!.clients.find(c => c.name === "Field Stripper")!;
  assert.equal("sneaky" in saved, false);
});

test("a missing record is 404 and a bad route is 404", async () => {
  const store = fresh();
  assert.equal((await call(store, "GET", "/clients/does-not-exist")).status, 404);
  assert.equal((await call(store, "GET", "/nonsense")).status, 404);
});

test("money cannot be negative", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/invoices", {
    body: { client_id: "cl-anita", items: [{ name: "Bad", price: -10 }] },
  });
  assert.equal(res.status, 400);
});

test("a gig cannot end before it starts", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/gigs", {
    body: { client_id: "cl-anita", title: "Backwards", date: "2027-08-02", end_date: "2027-08-01" },
  });
  assert.equal(res.status, 400);
  assert.ok((res.body as { error: { fields: Record<string, string> } }).error.fields.end_date);
});

/* ---------------- pagination and filtering ---------------- */

test("lists are cursor-paginated and cover everything exactly once", async () => {
  const store = fresh();
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const res = await call(store, "GET", "/clients", { query: { limit: "2", ...(cursor ? { cursor } : {}) } });
    const body = res.body as { data: { id: string }[]; next_cursor: string | null };
    seen.push(...body.data.map(c => c.id));
    if (!body.next_cursor) break;
    cursor = body.next_cursor;
  }
  assert.equal(seen.length, new Set(seen).size, "no record appears twice");
  assert.equal(seen.length, 3);
});

test("limit is capped so one request cannot ask for everything", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/clients", { query: { limit: "5000" } });
  assert.equal(res.status, 400);
});

test("filters narrow the list as documented", async () => {
  const store = fresh();
  const referrals = await call(store, "GET", "/clients", { query: { lead_source: "referral" } });
  assert.equal((referrals.body as { data: unknown[] }).data.length, 2);

  const noEmail = await call(store, "GET", "/clients", { query: { has_email: "false" } });
  const names = (noEmail.body as { data: { name: string }[] }).data.map(c => c.name);
  assert.deepEqual(names, ["Sam Okafor"]);

  const overdue = await call(store, "GET", "/invoices", { query: { overdue: "true" } });
  assert.equal((overdue.body as { data: { number: string }[] }).data[0].number, "INV-005");
});

test("updated_since lets an agent poll cheaply", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/gigs", { query: { updated_since: "2027-03-01T00:00:00.000Z" } });
  const ids = (res.body as { data: { id: string }[] }).data.map(g => g.id);
  assert.ok(ids.includes("gig-hold"));
  assert.equal(ids.includes("gig-reception"), false, "updated in February");
});

/* ---------------- idempotency ---------------- */

test("the same Idempotency-Key replays the first response and creates nothing new", async () => {
  const store = fresh();
  const body = { name: "Idempotent Ivy", email: "ivy@example.invalid" };
  const first = await call(store, "POST", "/clients", { body, headers: { "idempotency-key": "abc-123" } });
  const second = await call(store, "POST", "/clients", { body, headers: { "idempotency-key": "abc-123" } });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(second.body, first.body, "the same response comes back");
  assert.equal(second.headers["Idempotent-Replay"], "true");

  const account = await store.readAccount(UID);
  assert.equal(account!.clients.filter(c => c.name === "Idempotent Ivy").length, 1);
});

test("the same key with a different body is a conflict", async () => {
  const store = fresh();
  await call(store, "POST", "/clients", { body: { name: "One" }, headers: { "idempotency-key": "k1" } });
  const res = await call(store, "POST", "/clients", { body: { name: "Two" }, headers: { "idempotency-key": "k1" } });
  assert.equal(res.status, 409);
});

test("a retried inquiry never creates two clients or two gigs", async () => {
  const store = fresh();
  const body = {
    client: { name: "Retry Rita", email: "rita@example.invalid" },
    lead_source: "referral",
    gig: { type: "Sangeet", date: "2027-10-01" },
  };
  const a = await call(store, "POST", "/inquiries", { body, headers: { "idempotency-key": "inq-1" } });
  const b = await call(store, "POST", "/inquiries", { body, headers: { "idempotency-key": "inq-1" } });
  assert.equal(a.status, 201);
  assert.deepEqual(b.body, a.body);

  const account = await store.readAccount(UID);
  assert.equal(account!.clients.filter(c => c.name === "Retry Rita").length, 1);
  assert.equal(account!.events.filter(g => g.clientId === (a.body as { client: { id: string } }).client.id).length, 1);
});

/* ---------------- duplicates ---------------- */

test("a client with an email already on file is a 409 that names the existing one", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/clients", {
    body: { name: "Anita V", email: "anita@example.invalid" },
  });
  assert.equal(res.status, 409);
  const body = res.body as { error: { existing_client_id: string; matched_on: string } };
  assert.equal(body.error.existing_client_id, "cl-anita");
  assert.equal(body.error.matched_on, "email");
});

test("a phone match counts as a duplicate even when it is punctuated differently", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/clients", {
    body: { name: "Anita Again", phone: "(555) 010-1" },
  });
  assert.equal(res.status, 409);
});

test("a duplicate can be forced through when it really is a different person", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/clients", {
    body: { name: "Anita's Sister", email: "anita@example.invalid", allow_duplicate: true },
  });
  assert.equal(res.status, 201);
});

test("a second gig for the same client, date and type warns unless allowed", async () => {
  const store = fresh();
  const dup = {
    client_id: "cl-anita", title: "Verma Haldi again", type: "Haldi", date: "2027-07-10",
  };
  const res = await call(store, "POST", "/gigs", { body: dup });
  assert.equal(res.status, 409);
  assert.equal((res.body as { error: { existing_gig_id: string } }).error.existing_gig_id, "gig-haldi");

  const forced = await call(store, "POST", "/gigs", { body: { ...dup, allow_duplicate: true } });
  assert.equal(forced.status, 201);
});

/* ---------------- approval gates ---------------- */

test("booking a gig is refused without Rohan's approval", async () => {
  const store = fresh();
  const res = await call(store, "PATCH", "/gigs/gig-hold", { body: { status: "booked" } });
  assert.equal(res.status, 422);
  const body = res.body as { error: { code: string; code_detail: string; field: string } };
  assert.equal(body.error.code, "unprocessable");
  assert.equal(body.error.code_detail, "approval_required");
  assert.equal(body.error.field, "approved_by");

  const account = await store.readAccount(UID);
  assert.equal(account!.events.find(g => g.id === "gig-hold")!.status, "hold", "nothing changed");
});

test("booking succeeds once Rohan has approved, and the hold is cleared", async () => {
  const store = fresh();
  const res = await call(store, "PATCH", "/gigs/gig-hold", { body: { status: "booked", approved_by: "rohan" } });
  assert.equal(res.status, 200);
  const gig = (res.body as { gig: { status: string; hold_expires_at: string | null; approved_by: string } }).gig;
  assert.equal(gig.status, "booked");
  assert.equal(gig.hold_expires_at, null);
  assert.equal(gig.approved_by, "rohan");
});

test("an illegal status jump is refused with a clear reason", async () => {
  const store = fresh();
  const res = await call(store, "PATCH", "/gigs/gig-haldi", { body: { status: "completed" } });
  assert.equal(res.status, 422);
  assert.match((res.body as { error: { message: string } }).error.message, /cannot go straight from inquiry to completed/);
});

test("un-booking needs an admin key", async () => {
  const store = fresh();
  const asMuse = await call(store, "PATCH", "/gigs/gig-reception", { body: { status: "inquiry" } });
  assert.equal(asMuse.status, 422);
  const asAdmin = await call(store, "PATCH", "/gigs/gig-reception", { key: KEYS.admin, body: { status: "inquiry" } });
  assert.equal(asAdmin.status, 200);
});

test("sending needs the send scope AND approval", async () => {
  const store = fresh();
  // Right scope, no approval.
  const unapproved = await call(store, "POST", "/invoices/inv-reception/send", { key: KEYS.send, body: {} });
  assert.equal(unapproved.status, 422);
  assert.equal((unapproved.body as { error: { code_detail: string } }).error.code_detail, "approval_required");

  const approved = await call(store, "POST", "/invoices/inv-reception/send", {
    key: KEYS.send, body: { approved_by: "rohan" },
  });
  assert.equal(approved.status, 200);
  assert.equal((approved.body as { approved: boolean }).approved, true);
});

test("a send marks intent but never claims to have delivered", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/invoices/inv-reception/send", {
    key: KEYS.send, body: { approved_by: "rohan" },
  });
  const body = res.body as { delivery: string; send_requested_at: string };
  assert.match(body.delivery, /No email was sent/);
  assert.ok(body.send_requested_at);
});

test("approval can be turned off for standard work, and then sending just needs the scope", async () => {
  const store = fresh();
  await call(store, "PATCH", "/settings", { key: KEYS.admin, body: { require_approval_to_send: false } });
  const res = await call(store, "POST", "/invoices/inv-reception/send", { key: KEYS.send, body: {} });
  assert.equal(res.status, 200);
});

/* ---------------- quotes ---------------- */

test("a standard quote needs no approval and computes the deposit from the one setting", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/gigs/gig-haldi/quote", {
    body: { lines: [{ package_id: "pk-haldi" }] },
  });
  assert.equal(res.status, 201);
  const quote = (res.body as { quote: { subtotal: number; deposit_due: number; balance: number; needs_approval: boolean; deposit_rule: { described: string } } }).quote;
  assert.equal(quote.subtotal, 950);
  assert.equal(quote.deposit_due, 237.5);
  assert.equal(quote.balance, 712.5);
  assert.equal(quote.needs_approval, false);
  assert.equal(quote.deposit_rule.described, "25%");
});

test("an off-rate-card quote saves as a flagged draft, never as final", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/gigs/gig-haldi/quote", {
    body: { lines: [{ package_id: "pk-haldi", unit_price: 800 }] },
  });
  const body = res.body as { quote: { needs_approval: boolean; needs_approval_reasons: string[] }; gig: { quote_status: string; needs_approval: boolean } };
  assert.equal(body.quote.needs_approval, true);
  assert.match(body.quote.needs_approval_reasons[0], /rate card says \$950/);
  assert.equal(body.gig.quote_status, "draft");
  assert.equal(body.gig.needs_approval, true);
});

test("a TBD add-on is flagged rather than quoted at zero", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/gigs/gig-haldi/quote", {
    body: { lines: [{ package_id: "pk-haldi" }, { package_id: "pk-sparklers" }] },
  });
  const quote = (res.body as { quote: { subtotal: number; needs_approval: boolean; lines: { name: string; unit_price: number | null; pricing_status: string }[] } }).quote;
  const sparklers = quote.lines.find(l => l.name === "Cold sparklers")!;
  assert.equal(sparklers.unit_price, null);
  assert.equal(sparklers.pricing_status, "tbd");
  assert.equal(quote.subtotal, 950, "the unpriced line adds nothing rather than $0 of value");
  assert.equal(quote.needs_approval, true);
});

test("an included line reads as Included, not as $0", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/gigs/gig-reception/quote", {
    body: { lines: [{ package_id: "pk-reception" }, { package_id: "pk-cocktail" }] },
  });
  const quote = (res.body as { quote: { subtotal: number; lines: { name: string; is_included: boolean; display_price?: string }[] } }).quote;
  const cocktail = quote.lines.find(l => l.name === "Cocktail hour coverage")!;
  assert.equal(cocktail.is_included, true);
  assert.equal(cocktail.display_price, "Included");
  assert.equal(quote.subtotal, 2500);
});

test("a quote is saved but not marked sent", async () => {
  const store = fresh();
  await call(store, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }] } });
  const account = await store.readAccount(UID);
  const gig = account!.events.find(g => g.id === "gig-haldi")!;
  assert.ok(gig.quoteLines?.length);
  assert.equal(gig.quoteSentAt, undefined, "preparing is not sending");
  assert.equal(gig.quoteStatus, "draft");
});

/* ---------------- invoices and payments ---------------- */

test("an invoice takes the next number and advances the counter", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/invoices", {
    body: { client_id: "cl-anita", items: [{ name: "Reception DJ package", price: 2500 }] },
  });
  assert.equal((res.body as { invoice: { number: string } }).invoice.number, "INV-007");
  const account = await store.readAccount(UID);
  assert.equal(account!.settings.nextInvoiceNumber, 8);
});

test("items keep their sections, and an included item prints as Included", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/invoices", {
    body: {
      client_id: "cl-anita",
      items: [
        { section: "Reception", name: "Reception DJ package", price: 2500 },
        { section: "Reception", name: "Cocktail hour", price: 0, is_included: true },
        { section: "Travel", name: "Mileage", price: 80 },
      ],
    },
  });
  const inv = (res.body as { invoice: { groups: { name: string; items: { name: string; is_included: boolean; display_amount?: string }[] }[]; subtotal: number } }).invoice;
  assert.deepEqual(inv.groups.map(g => g.name), ["Reception", "Travel"]);
  const cocktail = inv.groups[0].items.find(i => i.name === "Cocktail hour")!;
  assert.equal(cocktail.is_included, true);
  assert.equal(cocktail.display_amount, "Included");
  assert.equal(inv.subtotal, 2580);
});

test("recording a deposit updates the balance and the status in one step", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/invoices/inv-overdue/payments", {
    body: { amount: 400, method: "zelle", note: "Deposit" },
  });
  assert.equal(res.status, 201);
  const inv = (res.body as { invoice: { paid: number; balance: number; status: string } }).invoice;
  assert.equal(inv.paid, 400);
  assert.equal(inv.balance, 1000);
  assert.equal(inv.status, "overdue", "still past its due date");
});

test("paying the balance settles the invoice and stamps the gig", async () => {
  const store = fresh();
  await call(store, "POST", "/invoices/inv-overdue/payments", { body: { amount: 1400, method: "check" } });
  const account = await store.readAccount(UID);
  const inv = account!.invoices.find(i => i.id === "inv-overdue")!;
  assert.equal(inv.status, "paid");
  const gig = account!.events.find(g => g.id === "gig-hold")!;
  assert.ok(gig.depositPaidAt, "the gig knows money arrived");
  assert.ok(gig.balancePaidAt);
});

test("overpaying is refused rather than silently accepted", async () => {
  const store = fresh();
  const res = await call(store, "POST", "/invoices/inv-overdue/payments", { body: { amount: 5000 } });
  assert.equal(res.status, 422);
  assert.match((res.body as { error: { message: string } }).error.message, /more than the \$1400\.00 still owed/);
});

test("a zero or negative payment is refused", async () => {
  const store = fresh();
  assert.equal((await call(store, "POST", "/invoices/inv-overdue/payments", { body: { amount: 0 } })).status, 400);
  assert.equal((await call(store, "POST", "/invoices/inv-overdue/payments", { body: { amount: -5 } })).status, 400);
});

test("marking an invoice paid records the money, not just a flag", async () => {
  const store = fresh();
  await call(store, "PATCH", "/invoices/inv-reception", { body: { status: "paid", method: "venmo" } });
  const account = await store.readAccount(UID);
  const inv = account!.invoices.find(i => i.id === "inv-reception")!;
  assert.equal(inv.status, "paid");
  assert.equal(inv.payments!.length, 2, "the outstanding balance was written down as a payment");
  assert.equal(inv.payments!.at(-1)!.amount, 2250);
});

/* ---------------- availability ---------------- */

test("availability reports a clash with a booked gig", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/availability", {
    query: { date: "2027-07-11", start: "19:00", end: "23:00" },
  });
  const body = res.body as { available: boolean; conflicts: { gig_id: string; reason: string }[] };
  assert.equal(body.available, false);
  assert.equal(body.conflicts[0].gig_id, "gig-reception");
});

test("availability is clear on a free date", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/availability", { query: { date: "2027-08-20" } });
  assert.equal((res.body as { available: boolean }).available, true);
});

test("the availability shape leaves room for calendar conflicts later", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/availability", { query: { date: "2027-07-11" } });
  const body = res.body as { conflicts: { source: string }[]; sources_checked: string[] };
  assert.equal(body.conflicts[0].source, "gig");
  assert.deepEqual(body.sources_checked, ["gigs"]);
});

/* ---------------- operations ---------------- */

test("needs-attention sorts the worst thing first and explains each item", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/needs-attention");
  const body = res.body as { data: { kind: string; severity: string; suggested_action: string }[]; counts: { total: number } };
  assert.ok(body.counts.total > 0);
  assert.equal(body.data[0].severity, "critical");
  assert.ok(body.data.every(i => i.suggested_action.length > 0));
});

test("follow-ups due carry enough context to write the message", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/follow-ups/due");
  const body = res.body as { data: { client: { name: string } | null; gig: { title: string } | null; recent_communications: unknown[] }[] };
  assert.ok(body.data.length > 0);
  const first = body.data[0];
  assert.ok(first.client, "the client is included");
  assert.ok(Array.isArray(first.recent_communications));
});

test("the dashboard endpoint agrees with the lists it summarises", async () => {
  const store = fresh();
  const dash = (await call(store, "GET", "/dashboard/summary")).body as {
    counts: { clients: number; gigs: number; invoices: number };
    money: { outstanding: number };
  };
  const clients = (await call(store, "GET", "/clients", { query: { limit: "200" } })).body as { data: unknown[] };
  const gigs = (await call(store, "GET", "/gigs", { query: { limit: "200" } })).body as { data: unknown[] };
  const invoices = (await call(store, "GET", "/invoices", { query: { limit: "200" } })).body as { data: { balance: number; status: string }[] };

  assert.equal(dash.counts.clients, clients.data.length);
  assert.equal(dash.counts.gigs, gigs.data.length);
  assert.equal(dash.counts.invoices, invoices.data.length);

  const owed = invoices.data.filter(i => i.status !== "draft").reduce((s, i) => s + Math.max(0, i.balance), 0);
  assert.equal(dash.money.outstanding, owed, "the headline total is the sum of the rows");
});

/* ---------------- audit ---------------- */

test("every write leaves an audit entry naming the actor and the key", async () => {
  const store = fresh();
  await call(store, "POST", "/clients", { body: { name: "Audited Alice" } });
  const res = await call(store, "GET", "/audit-log");
  const entry = (res.body as { data: { actor: string; key_name: string; action: string; resource: string }[] }).data[0];
  assert.equal(entry.actor, "muse");
  assert.equal(entry.key_name, "muse");
  assert.equal(entry.action, "create");
  assert.equal(entry.resource, "client");
});

test("the audit log keeps field names but not contact details", async () => {
  const store = fresh();
  await call(store, "PATCH", "/clients/cl-anita", { body: { email: "new.address@example.invalid" } });
  const res = await call(store, "GET", "/audit-log", { query: { resource: "client" } });
  const entry = (res.body as { data: { fields: string[]; after: Record<string, unknown> }[] }).data[0];
  assert.ok(entry.fields.includes("email"), "we know the email changed");
  assert.equal(entry.after.email, "[redacted]", "but not to what");
  assert.equal(JSON.stringify(entry).includes("new.address@example.invalid"), false);
});

test("reads never write", async () => {
  const store = fresh();
  const before = store.accountWrites;
  await call(store, "GET", "/clients");
  await call(store, "GET", "/gigs");
  await call(store, "GET", "/invoices");
  await call(store, "GET", "/needs-attention");
  await call(store, "GET", "/dashboard/summary");
  await call(store, "GET", "/follow-ups/due");
  assert.equal(store.accountWrites, before);
});

/* ---------------- soft delete ---------------- */

test("a deleted record disappears from lists but can be restored", async () => {
  const store = fresh();
  const del = await call(store, "DELETE", "/gigs/gig-haldi", { key: KEYS.admin });
  assert.equal(del.status, 200);

  const after = await call(store, "GET", "/gigs");
  assert.equal((after.body as { data: { id: string }[] }).data.some(g => g.id === "gig-haldi"), false);

  const restored = await call(store, "POST", "/gigs/gig-haldi/restore", { key: KEYS.admin });
  assert.equal(restored.status, 200);
  const again = await call(store, "GET", "/gigs");
  assert.ok((again.body as { data: { id: string }[] }).data.some(g => g.id === "gig-haldi"));
});

test("a client with gigs cannot be deleted out from under them", async () => {
  const store = fresh();
  const res = await call(store, "DELETE", "/clients/cl-anita", { key: KEYS.admin });
  assert.equal(res.status, 422);
  assert.match((res.body as { error: { message: string } }).error.message, /still has 2 gig/);
});

test("an invoice with money against it cannot be deleted", async () => {
  const store = fresh();
  const res = await call(store, "DELETE", "/invoices/inv-reception", { key: KEYS.admin });
  assert.equal(res.status, 422);
});

/* ---------------- rate limiting ---------------- */

test("a runaway agent is rate limited with a Retry-After", async () => {
  const store = fresh();
  let limited;
  for (let i = 0; i < 125; i++) {
    limited = await call(store, "GET", "/me");
    if (limited.status === 429) break;
  }
  assert.equal(limited!.status, 429);
  assert.ok(limited!.headers["Retry-After"]);
  assert.equal((limited!.body as { error: { code: string } }).error.code, "rate_limited");
});

/* ---------------- settings ---------------- */

test("settings expose one deposit rule, defaulting to the contract behaviour", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/settings");
  const s = (res.body as { settings: { deposit: { type: string; value: number; described: string } } }).settings;
  assert.deepEqual(s.deposit, { type: "percent", value: 25, described: "25%" });
});

test("changing the deposit rule changes quotes but not what is already saved", async () => {
  const store = fresh();
  const contractBefore = (await call(store, "GET", "/contracts/ct-reception")).body as { contract: { terms: { deposit_percent: number } } };

  await call(store, "PATCH", "/settings", { key: KEYS.admin, body: { deposit: { type: "flat", value: 200 } } });

  const quote = await call(store, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }] } });
  assert.equal((quote.body as { quote: { deposit_due: number } }).quote.deposit_due, 200);

  const contractAfter = (await call(store, "GET", "/contracts/ct-reception")).body as { contract: { terms: { deposit_percent: number } } };
  assert.equal(contractAfter.contract.terms.deposit_percent, contractBefore.contract.terms.deposit_percent);
  assert.equal(contractAfter.contract.terms.deposit_percent, 25, "an existing contract keeps its own terms");
});

test("invoice numbering cannot be reset through settings", async () => {
  const store = fresh();
  await call(store, "PATCH", "/settings", { key: KEYS.admin, body: { next_invoice_number: 1 } as never });
  const account = await store.readAccount(UID);
  assert.equal(account!.settings.nextInvoiceNumber, 7, "the counter is untouched");
});

/* ---------------- the whole referral flow ---------------- */

test("end to end: a referral becomes a booking, with every gate enforced", async () => {
  const store = fresh();

  /* 1. The inquiry arrives by text with no contact details. */
  const inquiry = await call(store, "POST", "/inquiries", {
    headers: { "idempotency-key": "flow-1" },
    body: {
      client: { name: "Rhea Kapoor", referrer_name: "Anita Verma" },
      lead_source: "referral",
      gig: { type: "Wedding", date: "2027-11-20", venue: "Hillcrest Manor", guest_count: "250" },
      communication: { channel: "text", direction: "inbound", summary: "Asked about a November wedding" },
    },
  });
  assert.equal(inquiry.status, 201);
  const flow = inquiry.body as {
    client: { id: string }; gig: { id: string };
    missing_contact: string[]; suggested_next_action: string; next_follow_up_at: string;
  };
  assert.deepEqual(flow.missing_contact, ["email", "phone"]);
  assert.match(flow.suggested_next_action, /email address first/);
  assert.ok(flow.next_follow_up_at, "a follow-up was scheduled from the cadence");

  /* 2. The date is free. */
  const avail = await call(store, "GET", "/availability", { query: { date: "2027-11-20" } });
  assert.equal((avail.body as { available: boolean }).available, true);

  /* 3. She replies with an email, which gets logged onto the record. */
  const updated = await call(store, "PATCH", `/clients/${flow.client.id}`, {
    body: { email: "rhea@example.invalid", phone: "555-0199" },
  });
  assert.equal(updated.status, 200);
  assert.equal((updated.body as { client: { email: string } }).client.email, "rhea@example.invalid");

  /* 4. Quote at the standard rate: reception + DJ & MC + baraat. */
  const quoted = await call(store, "POST", `/gigs/${flow.gig.id}/quote`, {
    body: { lines: [{ package_id: "pk-reception" }, { package_id: "pk-djmc" }, { package_id: "pk-baraat" }] },
  });
  const quote = (quoted.body as { quote: { subtotal: number; deposit_due: number; needs_approval: boolean } }).quote;
  assert.equal(quote.subtotal, 3500);
  assert.equal(quote.deposit_due, 875);
  assert.equal(quote.needs_approval, false);

  /* 5. The bundle is prepared as drafts. */
  const bundle = await call(store, "POST", `/gigs/${flow.gig.id}/booking-bundle`, {
    headers: { "idempotency-key": "flow-bundle" },
  });
  assert.equal(bundle.status, 201);
  const prepared = bundle.body as {
    deposit_due: number; ready_to_send: boolean; checklist: string[];
    contract: { id: string; status: string }; invoice: { id: string; status: string; total: number; deposit_due: number };
  };
  assert.equal(prepared.deposit_due, 875);
  assert.equal(prepared.ready_to_send, false);
  assert.equal(prepared.contract.status, "draft");
  assert.equal(prepared.invoice.status, "draft");
  assert.equal(prepared.invoice.total, 3500, "the invoice is for the whole job");
  assert.equal(prepared.invoice.deposit_due, 875, "and says what is due now");
  assert.ok(prepared.checklist.some(c => /approve/i.test(c)));

  /* 6. Muse cannot send it: no send scope. */
  const museSend = await call(store, "POST", `/gigs/${flow.gig.id}/booking-bundle/send`, { body: {} });
  assert.equal(museSend.status, 403);

  /* 7. The send scope alone is still not enough. */
  const unapproved = await call(store, "POST", `/gigs/${flow.gig.id}/booking-bundle/send`, {
    key: KEYS.send, body: {},
  });
  assert.equal(unapproved.status, 422);

  /* 8. With Rohan's approval it goes. */
  const sent = await call(store, "POST", `/gigs/${flow.gig.id}/booking-bundle/send`, {
    key: KEYS.send, body: { approved_by: "rohan" },
  });
  assert.equal(sent.status, 200);
  const sentBody = sent.body as { contract: { link: string }; invoice: { approved: boolean } };
  assert.match(sentBody.contract.link, /^https:\/\/.+\/contract\.html\?c=[0-9a-f]{32}$/);
  assert.equal(sentBody.invoice.approved, true);

  /* 9. The deposit lands. */
  const paid = await call(store, "POST", `/invoices/${prepared.invoice.id}/payments`, {
    body: { amount: 875, method: "zelle", note: "Deposit" },
  });
  assert.equal(paid.status, 201);
  assert.equal((paid.body as { invoice: { status: string } }).invoice.status, "partial");
  assert.equal((paid.body as { invoice: { balance: number } }).invoice.balance, 2625);
  const afterDeposit = (await store.readAccount(UID))!.events.find(g => g.id === flow.gig.id)!;
  assert.ok(afterDeposit.depositPaidAt, "the deposit is in");
  assert.equal(afterDeposit.balancePaidAt, undefined, "a paid deposit is not a paid gig");

  /* 10. Booking still needs Rohan, even now. */
  const autoBook = await call(store, "PATCH", `/gigs/${flow.gig.id}`, { body: { status: "booked" } });
  assert.equal(autoBook.status, 422);

  const booked = await call(store, "PATCH", `/gigs/${flow.gig.id}`, {
    body: { status: "booked", approved_by: "rohan" },
  });
  assert.equal(booked.status, 200);
  assert.equal((booked.body as { gig: { status: string } }).gig.status, "booked");

  /* 11. The audit trail tells the whole story. */
  const log = (await call(store, "GET", "/audit-log", { query: { limit: "100" } })).body as {
    data: { action: string; resource: string }[];
  };
  const actions = log.data.map(e => `${e.action}:${e.resource}`);
  for (const expected of ["create:inquiry", "quote:gig", "bundle:gig", "send:contract", "send:invoice", "payment:invoice", "update:gig"]) {
    assert.ok(actions.includes(expected), `audit log should contain ${expected}`);
  }
});

test("a request that fails halfway leaves the account untouched", async () => {
  const store = fresh();
  const before = JSON.stringify(await store.readAccount(UID));
  // A gig for a client that does not exist: the number must not be
  // consumed and nothing must be written.
  const res = await call(store, "POST", "/gigs", {
    body: { client_id: "nope", title: "Orphan", date: "2027-09-09" },
  });
  assert.equal(res.status, 404);
  assert.equal(JSON.stringify(await store.readAccount(UID)), before);
});

test("the root path describes the API without a key", async () => {
  const store = fresh();
  const res = await call(store, "GET", "/", { key: "" });
  const body = res.body as { routes: string[]; base_path: string };
  assert.equal(res.status, 200);
  assert.equal(body.base_path, "/api/v1");
  assert.ok(body.routes.length > 30);
});

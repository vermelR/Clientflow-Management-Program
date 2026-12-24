/* One test for each way this API was found to get money, approval,
   dates or retries wrong, plus the parts that had no test at all. */

import test from "node:test";
import assert from "node:assert/strict";

import { buildStore, call as rawCall, KEYS, NOW, UID, type CallOptions } from "./fixtures";
import { handle, resetRateLimits } from "../src/http/router";
import { handleRpc } from "../src/mcp/server";
import { buildQuote, findConflicts } from "../src/domain";
import { FirestoreStore } from "../src/firestoreStore";
import { changeEvents, recordSignature, sweepEvents } from "../src/jobs";
import { dispatch, isPublicHost, MAX_FAILURES, retryDue, RETRY_MINUTES, setDeliverer, signPayload, verifySignature } from "../src/services/webhooks";
import { setCalendarProvider, type CalendarBusy } from "../src/integrations/calendar";
import { asManualPayment } from "../src/integrations/payments";
import { toDollars } from "../src/money";
import type { MemoryStore } from "../src/store";
import type { Account, Gig } from "../src/types";

/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
const fresh = () => { resetRateLimits(); return buildStore(); };
const call = async (s: MemoryStore, m: string, p: string, o?: CallOptions) =>
  (await rawCall(s, m, p, o)) as { status: number; body: any; headers: Record<string, string> };
const account = async (s: MemoryStore) => (await s.readAccount(UID))!;
const ok = { approved_by: "rohan" };

/* ---------------- money ---------------- */

test("quote: marking a paid package as included is flagged, not waved through", () => {
  const { packages } = { packages: [{ id: "p", name: "Reception", price: 2500 }] };
  const q = buildQuote([{ packageId: "p", isIncluded: true }], packages, {});
  assert.equal(q.needsApproval, true);
  assert.match(q.reasons[0], /made free but the rate card says \$2500/);
});

test("quote: an included extra on its own is not a free service", async () => {
  const s = fresh();
  const res = await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-cocktail" }] } });
  assert.equal(res.body.quote.needs_approval, true);
  assert.equal(res.body.quote.lines[0].is_included, false);
});

test("quote: a line that is not on the rate card is flagged", async () => {
  const s = fresh();
  const res = await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ name: "Fog machine", unit_price: 90 }] } });
  assert.match(res.body.quote.needs_approval_reasons[0], /not on the rate card/);
});

test("quote and bundle: tax and discount reach the invoice, the contract and the deposit alike", async () => {
  const s = fresh();
  await call(s, "PATCH", "/settings", { key: KEYS.admin, body: { tax_rate: 10 } });
  const q = (await call(s, "POST", "/gigs/gig-haldi/quote", {
    body: { lines: [{ package_id: "pk-reception" }, { package_id: "pk-cocktail" }], discount: 250 },
  })).body.quote;
  assert.deepEqual([q.subtotal, q.tax, q.discount, q.total, q.deposit_due, q.balance], [2500, 250, 250, 2500, 625, 1875]);

  const b = (await call(s, "POST", "/gigs/gig-haldi/booking-bundle")).body;
  assert.equal(b.invoice.total, 2500);
  assert.equal(b.invoice.deposit_due, 625);
  assert.equal(b.contract.terms.fee, 2500);
  assert.equal(b.invoice.items.find((i: any) => i.name === "Cocktail hour coverage").display_price, "Included");
  assert.match(b.invoice.notes, /Deposit due now to secure the date: \$625\.00/);
  assert.ok(b.checklist.some((c: string) => /discount of \$250\.00/.test(c)));
});

test("quote: a discount bigger than the quote is refused", async () => {
  const s = fresh();
  const res = await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }], discount: 1000 } });
  assert.equal(res.status, 422);
});

test("bundle: asking twice refreshes the same drafts instead of burning new numbers", async () => {
  const s = fresh();
  await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }] } });
  const a = (await call(s, "POST", "/gigs/gig-haldi/booking-bundle")).body;
  await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }, { package_id: "pk-djmc" }] } });
  const b = (await call(s, "POST", "/gigs/gig-haldi/booking-bundle")).body;
  assert.deepEqual([b.invoice.number, b.contract.number], [a.invoice.number, a.contract.number]);
  assert.deepEqual([b.invoice.total, b.contract.terms.fee, b.deposit_due], [1450, 1450, 362.5]);
  assert.match(b.contract.sections[2].body, /\$1,450\.00/, "the wording follows the new fee");
  assert.equal((await account(s)).settings.nextInvoiceNumber, 8);

  await call(s, "POST", "/gigs/gig-haldi/booking-bundle/send", { key: KEYS.send, body: ok });
  assert.equal((await call(s, "POST", "/gigs/gig-haldi/booking-bundle")).status, 409, "once sent it is not quietly rewritten");
});

test("bundle: a line with no price stops it, even with approval", async () => {
  const s = fresh();
  await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }, { package_id: "pk-sparklers" }] } });
  assert.equal((await call(s, "POST", "/gigs/gig-haldi/booking-bundle")).body.error.code_detail, "pricing_tbd");
  const send = await call(s, "POST", "/gigs/gig-haldi/quote/send", { key: KEYS.admin, body: ok });
  assert.equal(send.body.error.code_detail, "pricing_tbd");
});

test("invoice: a forgotten price is an error, not a free item", async () => {
  const s = fresh();
  const res = await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", items: [{ name: "Reception DJ package" }] } });
  assert.equal(res.status, 422);
  assert.equal((await account(s)).settings.nextInvoiceNumber, 7, "and no number was used");
});

test("invoice: from_quote copies the quote, and package_id takes the rate card's price", async () => {
  const s = fresh();
  await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }], discount: 50 } });
  const inv = (await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", gig_id: "gig-haldi", from_quote: true } })).body.invoice;
  assert.deepEqual([inv.total, inv.discount_total, inv.needs_approval], [900, 50, true]);
  const card = (await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", items: [{ package_id: "pk-djmc" }] } })).body.invoice;
  assert.deepEqual([card.total, card.needs_approval], [500, false]);
});

test("invoice: a number already in use is stepped over", async () => {
  const s = fresh();
  await s.updateAccount(UID, a => { a.settings.nextInvoiceNumber = 5; });
  const inv = (await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", items: [{ package_id: "pk-djmc" }] } })).body.invoice;
  assert.equal(inv.number, "INV-007");
});

test("invoice: the deposit agreed when it was raised survives a change of rule", async () => {
  const s = fresh();
  const inv = (await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", items: [{ package_id: "pk-haldi" }] } })).body.invoice;
  await call(s, "PATCH", "/settings", { key: KEYS.admin, body: { deposit: { type: "flat", value: 200 } } });
  assert.equal((await call(s, "GET", `/invoices/${inv.id}`)).body.invoice.deposit_due, 237.5);
});

test("invoice: records cannot be mixed between clients", async () => {
  const s = fresh();
  const wrong = await call(s, "POST", "/invoices", { body: { client_id: "cl-devon", gig_id: "gig-haldi", items: [{ package_id: "pk-djmc" }] } });
  assert.equal(wrong.status, 422);
  const comm = await call(s, "POST", "/communications", { body: { client_id: "cl-devon", gig_id: "gig-haldi", channel: "text", direction: "inbound", summary: "x" } });
  assert.equal(comm.status, 422);
});

test("payment: one cent too many is still too many", async () => {
  const s = fresh();
  assert.equal((await call(s, "POST", "/invoices/inv-overdue/payments", { body: { amount: 1400.01 } })).status, 422);
});

test("settings: zero is a real answer, and a deposit over 100% is not", async () => {
  const s = fresh();
  const res = await call(s, "PATCH", "/settings", { key: KEYS.admin, body: { cancel_percent: 0, overtime_rate: 0, default_due_days: 0 } });
  assert.deepEqual([res.body.settings.cancel_percent, res.body.settings.overtime_rate, res.body.settings.default_due_days], [0, 0, 0]);
  assert.equal((await call(s, "PATCH", "/settings", { key: KEYS.admin, body: { deposit: { type: "percent", value: 250 } } })).status, 400);
});

/* ---------------- approval ---------------- */

test("approval: a fee off the rate card is flagged until Rohan says yes, and flagged again if it moves", async () => {
  const s = fresh();
  const patch = async (body: object) => (await call(s, "PATCH", "/gigs/gig-haldi", { body })).body.gig;
  assert.equal((await patch({ fee: 700 })).needs_approval, true);
  assert.equal((await patch({ approved_by: "rohan" })).needs_approval, false);
  assert.equal((await patch({ notes: "unrelated" })).needs_approval, false);
  assert.equal((await patch({ fee: 650 })).needs_approval, true);
  assert.equal((await patch({ fee: 950 })).needs_approval, false, "back on the rate card");
});

test("approval: a write key cannot send an invoice by editing its status", async () => {
  const s = fresh();
  const inv = (await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", items: [{ package_id: "pk-djmc" }] } })).body.invoice;
  assert.equal((await call(s, "PATCH", `/invoices/${inv.id}`, { body: { status: "sent" } })).status, 403);
  assert.equal((await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", status: "sent", items: [{ package_id: "pk-djmc" }] } })).status, 403);
  assert.equal((await call(s, "GET", `/invoices/${inv.id}`)).body.invoice.status, "draft");
});

test("approval: with the toggle off, only an exact rate-card match goes without asking", async () => {
  const s = fresh();
  await call(s, "PATCH", "/settings", { key: KEYS.admin, body: { require_approval_to_send: false } });
  const make = async (items: object[]) => (await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", items } })).body.invoice.id;
  const good = await make([{ package_id: "pk-reception" }, { package_id: "pk-cocktail" }]);
  const cheap = await make([{ package_id: "pk-reception", price: 2000 }]);
  assert.equal((await call(s, "POST", `/invoices/${good}/send`, { key: KEYS.send, body: {} })).status, 200);
  const no = await call(s, "POST", `/invoices/${cheap}/send`, { key: KEYS.send, body: {} });
  assert.equal(no.status, 422);
  assert.match(no.body.error.needs_approval_reasons[0], /not its rate-card price/);
});

test("approval: nonstandard contract terms are flagged", async () => {
  const s = fresh();
  const make = async (body: object) => (await call(s, "POST", "/contracts", { body: { gig_id: "gig-haldi", ...body } })).body.contract;
  assert.equal((await make({})).needs_approval, false);
  const odd = await make({ cancel_percent: 0 });
  assert.match(odd.needs_approval_reasons.join(), /nonstandard terms: cancellation fee/);
});

test("approval: cancelling a booking needs it too", async () => {
  const s = fresh();
  assert.equal((await call(s, "PATCH", "/gigs/gig-reception", { body: { status: "cancelled" } })).status, 422);
  assert.equal((await call(s, "PATCH", "/gigs/gig-reception", { body: { status: "cancelled", ...ok } })).status, 200);
});

/* ---------------- what the client sees ---------------- */

test("contract: it carries the account's own wording and the link opens on it", async () => {
  const s = fresh();
  await call(s, "PATCH", "/settings", { key: KEYS.admin, body: { deposit: { type: "flat", value: 200 } } });
  const ct = (await call(s, "POST", "/contracts", { body: { gig_id: "gig-haldi" } })).body.contract;
  assert.equal(ct.title, "DJ Services Agreement");
  assert.match(ct.sections[0].body, /Northside Sound and Anita Verma agree/);
  assert.match(ct.sections[2].body, /A deposit of \$200\.00 secures/, "a flat deposit is an amount, not 0%");

  const sent = (await call(s, "POST", `/contracts/${ct.id}/send`, { key: KEYS.send, body: ok })).body;
  const page = s.publicDocs.get(`contracts/${sent.signing_link.split("c=")[1]}`) as any;
  assert.equal(page.clientSigned, false, "the rules need this before the client may sign");
  assert.deepEqual(page.contract.sections, ct.sections);
  assert.equal(sent.email_sent, false);
  assert.equal(JSON.stringify(page).includes("anita@"), false, "no contact details on a forwardable page");
});

test("contract: with no template there is nothing to sign, so it cannot be sent", async () => {
  const s = fresh();
  await s.updateAccount(UID, a => { delete a.settings.contractTemplate; });
  const made = (await call(s, "POST", "/contracts", { body: { gig_id: "gig-haldi" } })).body;
  assert.match(made.warning, /no contract template/);
  assert.equal((await call(s, "POST", `/contracts/${made.contract.id}/send`, { key: KEYS.send, body: ok })).status, 422);
});

test("live pages: a payment shows on a shared invoice, and a deleted one goes dark", async () => {
  const s = fresh();
  const link = (await call(s, "POST", "/invoices/inv-overdue/send", { key: KEYS.send, body: ok })).body.link;
  const page = () => s.publicDocs.get(`shared/${link.split("q=")[1]}`) as any;
  assert.equal(page().doc.balance, 1400);
  await call(s, "POST", "/invoices/inv-overdue/payments", { body: { amount: 400 } });
  assert.equal(page().doc.balance, 1000);
  await s.updateAccount(UID, a => { a.invoices.find(i => i.id === "inv-overdue")!.payments = []; });
  await call(s, "DELETE", "/invoices/inv-overdue", { key: KEYS.admin });
  assert.equal(page().revoked, true);
});

test("live pages: requoting takes the old quote down until the new one is approved", async () => {
  const s = fresh();
  const lines = [{ package_id: "pk-haldi" }];
  await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines } });
  const { link } = (await call(s, "POST", "/gigs/gig-haldi/quote/send", { key: KEYS.send, body: ok })).body;
  const page = () => s.publicDocs.get(`shared/${link.split("q=")[1]}`) as any;
  assert.equal(page().doc.total, 950);
  await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines, discount: 100 } });
  assert.equal(page().revoked, true, "a write key must not change what a client sees");
  await call(s, "POST", "/gigs/gig-haldi/quote/send", { key: KEYS.send, body: ok });
  assert.equal(page().doc.total, 850);
});

test("live pages: a shared invoice cannot be edited with a write key alone", async () => {
  const s = fresh();
  await call(s, "POST", "/invoices/inv-overdue/send", { key: KEYS.send, body: ok });
  assert.equal((await call(s, "PATCH", "/invoices/inv-overdue", { body: { notes: "Pay this other account" } })).status, 403);
});

/* ---------------- dates ---------------- */

test("timestamps: any offset is understood and stored as UTC; none is refused", async () => {
  const s = fresh();
  const res = await call(s, "PATCH", "/gigs/gig-haldi", { body: { load_in_at: "2027-07-10T08:00:00-04:00" } });
  assert.equal(res.body.gig.load_in_at, "2027-07-10T12:00:00.000Z");
  assert.equal((await call(s, "PATCH", "/gigs/gig-haldi", { body: { load_in_at: "2027-07-10T08:00:00" } })).status, 400);
  const polled = await call(s, "GET", "/gigs", { query: { updated_since: "2027-03-15T11:59:00-04:00" } });
  assert.deepEqual(polled.body.data.map((g: any) => g.id), ["gig-haldi"]);
});

test("gig times: past midnight is normal, a backwards afternoon is a typo", async () => {
  const s = fresh();
  const make = (start_time: string, end_time: string) => call(s, "POST", "/gigs", {
    body: { client_id: "cl-anita", title: "T", type: start_time, date: "2027-10-10", start_time, end_time },
  });
  assert.equal((await make("19:00", "01:00")).status, 201);
  assert.equal((await make("15:00", "14:00")).status, 400);
  assert.equal((await make("15:00", "15:00")).status, 400);
  assert.equal((await call(s, "PATCH", "/gigs/gig-haldi", { body: { end_time: "09:00" } })).status, 422, "checked against the start on file");
});

test("availability: a gig that runs past midnight blocks the small hours of the next day", () => {
  const g = { id: "g", clientId: "c", title: "Late", status: "booked", date: "2027-06-12", startTime: "20:00", endTime: "02:00" } as Gig;
  assert.equal(findConflicts([g], "2027-06-13", "01:00", "03:00")[0]?.reason, "overlapping_times");
  assert.equal(findConflicts([g], "2027-06-13", "10:00", "14:00").length, 0);
  assert.equal(findConflicts([{ ...g, setupAt: "2027-06-12T20:00:00.000Z" }], "2027-06-12", "14:00", "17:00")[0]?.reason, "within_buffer", "he is setting up from 4pm");
});

test("availability: connected calendars are merged into the same list", async () => {
  const s = fresh();
  const busy: CalendarBusy[] = [
    { id: "1", title: "Dentist", start: "2027-08-20T15:00:00.000Z", end: "2027-08-20T16:00:00.000Z" },
    { id: "2", title: "Earlier", start: "2027-08-20T10:00:00.000Z", end: "2027-08-20T11:00:00.000Z" },
  ];
  setCalendarProvider({
    listBusy: async () => busy, createEvent: async () => ({ id: "x" }), updateEvent: async () => {}, deleteEvent: async () => {},
  });
  try {
    const res = await call(s, "GET", "/availability", { query: { date: "2027-08-20", start: "11:30", end: "14:00" } });
    assert.deepEqual(res.body.conflicts.map((c: any) => [c.source, c.title]), [["calendar", "Dentist"]]);
    assert.deepEqual(res.body.sources_checked, ["gigs", "calendar"]);
  } finally { setCalendarProvider(null); }
});

test("inquiry: no date means no date, not today, and it cannot be held", async () => {
  const s = fresh();
  const body = { client: { name: "Undated Una", email: "una@example.invalid" }, lead_source: "text", gig: { type: "Wedding" } };
  const { gig } = (await call(s, "POST", "/inquiries", { body })).body;
  assert.equal(gig.date_tbd, true);
  assert.equal((await call(s, "PATCH", `/gigs/${gig.id}`, { body: { status: "hold" } })).body.error.code_detail, "date_tbd");
  const again = await call(s, "POST", "/inquiries", { body });
  assert.deepEqual([again.status, again.body.error.existing_gig_id], [409, gig.id]);
  const dated = (await call(s, "PATCH", `/gigs/${gig.id}`, { body: { date: "2027-12-01", status: "hold" } })).body.gig;
  assert.deepEqual([dated.date_tbd, dated.status], [false, "hold"]);
});

test("clients: +1 in front of a phone number is the same phone", async () => {
  const s = fresh();
  await call(s, "POST", "/clients", { body: { name: "A", phone: "+1 (212) 555-0142" } });
  assert.equal((await call(s, "POST", "/clients", { body: { name: "B", phone: "212-555-0142" } })).status, 409);
});

/* ---------------- retries and failures ---------------- */

test("idempotency: twins racing each other do the work once", async () => {
  const s = fresh();
  const o = { body: { name: "Twin" }, headers: { "idempotency-key": "race" } };
  const all = await Promise.all([1, 2, 3, 4].map(() => call(s, "POST", "/clients", o)));
  assert.equal(new Set(all.map(r => r.body.client.id)).size, 1);
  assert.equal((await account(s)).clients.filter(c => c.name === "Twin").length, 1);
});

test("idempotency: key order in the body does not matter, and a failure can be retried", async () => {
  const s = fresh();
  const headers = { "idempotency-key": "k/with/slashes" };
  assert.equal((await call(s, "POST", "/gigs", { headers, body: { client_id: "nope", title: "x", date: "2027-09-09" } })).status, 404);
  const a = await call(s, "POST", "/gigs", { headers, body: { client_id: "cl-devon", title: "x", date: "2027-09-09" } });
  const b = await call(s, "POST", "/gigs", { headers, body: { date: "2027-09-09", title: "x", client_id: "cl-devon" } });
  assert.deepEqual([a.status, b.headers["Idempotent-Replay"], b.body.gig.id], [201, "true", a.body.gig.id]);
});

test("idempotency: it works through MCP as advertised", async () => {
  const s = fresh();
  const send = () => handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_inquiry", arguments: {
    client: { name: "Mia" }, lead_source: "text", gig: { type: "Party", date: "2027-12-12" }, idempotency_key: "m1",
  } } }, { store: s, apiKey: KEYS.readwrite, now: () => NOW });
  const [a, b] = [await send(), await send()] as any[];
  assert.equal(b.result.isError, false);
  assert.equal(a.result.structuredContent.gig.id, b.result.structuredContent.gig.id);
});

test("a send that fails halfway leaves no half-sent bundle", async () => {
  const s = fresh();
  await call(s, "POST", "/gigs/gig-haldi/quote", { body: { lines: [{ package_id: "pk-haldi" }] } });
  const b = (await call(s, "POST", "/gigs/gig-haldi/booking-bundle")).body;
  await s.updateAccount(UID, a => { a.invoices.find(i => i.id === b.invoice.id)!.deletedAt = "2027-03-15T00:00:00Z"; });
  const comms = (s.communications.get(UID) ?? []).length;
  assert.equal((await call(s, "POST", "/gigs/gig-haldi/booking-bundle/send", { key: KEYS.send, body: ok })).status, 422);
  assert.equal((await account(s)).contracts.find(c => c.id === b.contract.id)!.sentAt, undefined);
  assert.equal((s.communications.get(UID) ?? []).length, comms);
  assert.equal(s.publicDocs.size, 0);
});

test("ignored fields are named in the answer", async () => {
  const s = fresh();
  const res = await call(s, "POST", "/invoices", { body: { client_id: "cl-anita", colour: "red", items: [{ package_id: "pk-djmc", cost: 5 }] } });
  assert.deepEqual(res.body.ignored_fields, ["colour", "items[0].cost"]);
});

test("queries: nonsense filters are refused rather than quietly ignored", async () => {
  const s = fresh();
  for (const [path, query] of [["/gigs", { status: "bookd" }], ["/needs-attention", { limit: "lots" }], ["/clients", { has_email: "maybe" }], ["/follow-ups/due", { before: "soon" }]] as const) {
    assert.equal((await call(s, "GET", path, { query })).status, 400, path);
  }
  assert.equal((await call(s, "GET", "/clients/%E0%A4%A")).status, 404, "a malformed path is not a crash");
});

test("routing: the function's own name may or may not be in the path, and errors are reported", async () => {
  const s = fresh();
  const seen: unknown[] = [];
  const get = (path: string) => handle({ method: "GET", path, headers: { authorization: `Bearer ${KEYS.readwrite}` }, query: {} },
    { store: s, now: () => NOW, onError: e => seen.push(e) });
  assert.equal((await get("/v1/me")).status, 200);
  assert.deepEqual((await get("/api/v1/clients/cl-anita")).log, { route: "GET /clients/:id", actor: "muse", keyName: "muse" });
  assert.equal((await get("/api/v1xyz")).status, 404);
  assert.equal((await handle({ method: "PUT", path: "/api/v1/clients", headers: {}, query: {} }, { store: s })).status, 405);
  s.listCommunications = async () => { throw new Error("index missing"); };
  const broken = await get("/api/v1/communications");
  assert.equal(broken.status, 500);
  assert.equal(JSON.stringify(broken.body).includes("index missing"), false);
  assert.equal(seen.length, 1);
});

test("export: nothing is left out, including deleted records", async () => {
  const s = fresh();
  for (let i = 0; i < 520; i++) {
    await s.putCommunication(UID, { id: `c${i}`, clientId: "cl-anita", channel: "text", direction: "inbound", summary: "x", occurredAt: "2027-01-01T00:00:00.000Z", actor: "muse", createdAt: "2027-01-01T00:00:00.000Z" });
  }
  await call(s, "DELETE", "/gigs/gig-haldi", { key: KEYS.admin });
  const out = (await call(s, "GET", "/export", { key: KEYS.admin })).body;
  assert.equal(out.communications.length, 520);
  assert.ok(out.gigs.some((g: any) => g.id === "gig-haldi" && g.deleted_at));
  assert.equal(out.account.settings.nextInvoiceNumber, 7);
});

test("schema guard: an account in a newer layout is refused, not written to", async () => {
  const snap = { exists: true, data: () => ({ schema: 3 }), updateTime: undefined };
  const db = { collection: () => ({ doc: () => ({ get: async () => snap }) }) };
  await assert.rejects(new FirestoreStore(db as never).readVersioned("u"), /newer storage layout/);
});

/* ---------------- webhooks and jobs ---------------- */

const hook = async (s: MemoryStore, events: string[]) =>
  (await call(s, "POST", "/webhooks", { key: KEYS.admin, body: { url: "https://hooks.example.com/x", events } })).body;

test("webhooks: a failure is retried later with the same bytes, then given up on", async () => {
  const s = fresh();
  const { secret } = await hook(s, ["invoice.paid"]);
  const got: { body: string; sig: string }[] = [];
  let status = 500;
  setDeliverer(async (_u, body, h) => { got.push({ body, sig: h["X-ClientFlow-Signature"] }); return { status }; });
  try {
    const event = { id: "e1", type: "invoice.paid", occurredAt: NOW.toISOString(), resource: { type: "invoice", id: "i" }, data: {} };
    await dispatch(s, UID, [event], NOW);
    await dispatch(s, UID, [event], NOW);
    assert.equal(got.length, 1, "the same event is delivered once");
    assert.equal(verifySignature(secret, got[0].body, got[0].sig, NOW), true);

    assert.deepEqual(await retryDue(s, NOW), { delivered: 0, failed: 0 }, "not yet due");
    status = 200;
    assert.deepEqual(await retryDue(s, new Date(NOW.getTime() + RETRY_MINUTES[0] * 60000)), { delivered: 1, failed: 0 });
    assert.equal(got[1].body, got[0].body);
    assert.equal((await s.listWebhooks(UID))[0].failureCount, 0, "a success clears the count");
  } finally { setDeliverer(null); }
});

test("webhooks: an endpoint that never answers is switched off", async () => {
  const s = fresh();
  await hook(s, ["invoice.paid"]);
  setDeliverer(async () => { throw new Error("refused"); });
  try {
    for (let i = 0; i < MAX_FAILURES; i++) {
      await dispatch(s, UID, [{ id: `e${i}`, type: "invoice.paid", occurredAt: "", resource: { type: "invoice", id: "i" }, data: {} }], NOW);
    }
    const [sub] = await s.listWebhooks(UID);
    assert.equal(sub.active, false);
    assert.ok(sub.disabledAt);
  } finally { setDeliverer(null); }
});

test("webhooks: they cannot be pointed inside the network", async () => {
  const s = fresh();
  for (const url of ["https://localhost/x", "https://169.254.169.254/latest", "https://metadata.google.internal/x", "https://10.0.0.4/x", "https://[::1]/x"]) {
    assert.equal(isPublicHost(url), false, url);
    assert.equal((await call(s, "POST", "/webhooks", { key: KEYS.admin, body: { url, events: ["invoice.paid"] } })).status, 400, url);
  }
  assert.equal(isPublicHost("https://hooks.example.com/x"), true);
  assert.match(signPayload("s", "{}", NOW), /^t=\d+,v1=[0-9a-f]{64}$/);
});

test("sweep: running it twice announces nothing twice, and a new due date is news again", async () => {
  const s = fresh();
  await hook(s, ["invoice.overdue", "hold.expiring", "follow_up.due"]);
  let sent: string[] = [];
  setDeliverer(async (_u, _b, h) => { sent.push(h["X-ClientFlow-Event"]); return { status: 200 }; });
  try {
    const run = async (day: number) => { sent = []; const at = new Date(NOW.getTime() + day * 86400000); await dispatch(s, UID, sweepEvents(await account(s), at), at); return sent.sort(); };
    assert.deepEqual(await run(0), ["follow_up.due", "hold.expiring", "invoice.overdue"]);
    assert.deepEqual(await run(0), []);
    assert.deepEqual(await run(1), []);
    await s.updateAccount(UID, a => { a.events.find(g => g.id === "gig-haldi")!.nextFollowUpAt = "2027-03-15T00:00:00.000Z"; });
    assert.deepEqual(await run(2), ["follow_up.due"]);
  } finally { setDeliverer(null); }
});

test("app changes: a save in the app produces the same events the API would", async () => {
  const before = await account(fresh());
  const after: Account = structuredClone(before);
  after.events.find(g => g.id === "gig-hold")!.status = "booked";
  after.events.push({ id: "new", clientId: "cl-devon", title: "New", status: "inquiry", date: "2027-09-01" });
  after.invoices[0].payments = [{ id: "p", date: "2027-03-15", amount: 1400 }];
  after.contracts[0].client = { kind: "typed", name: "A", signedAt: "2027-03-15T00:00:00Z" };
  after.clients[2].email = "sam@example.invalid";
  const types = changeEvents(before, after, "chg", NOW).map(e => `${e.type} ${e.resource.id}`).sort();
  assert.deepEqual(types, [
    "client.contact_updated cl-nameonly", "contract.signed ct-reception", "gig.status_changed gig-hold",
    "gig.status_changed new", "inquiry.created new", "invoice.paid inv-overdue",
  ]);
  assert.deepEqual(changeEvents(null, after, "chg", NOW), [], "importing old records is not news");
  assert.equal(JSON.stringify(changeEvents(before, after, "chg", NOW)).includes("sam@"), false);
});

test("signing: a client's signature reaches the account once, and only their own contract", async () => {
  const s = fresh();
  const id = "a".repeat(32);
  const page = { ownerUid: UID, clientSigned: true, clientSignature: { kind: "typed", name: "Anita Verma", signedAt: "2027-03-15T10:00:00.000Z" } };
  assert.equal(await recordSignature(s, "b".repeat(32), page, NOW), null, "an unknown link");
  const done = await recordSignature(s, id, page, NOW);
  assert.equal(done?.events[0].type, "contract.signed");
  assert.equal((await account(s)).contracts[0].client?.name, "Anita Verma");
  assert.equal(await recordSignature(s, id, page, NOW), null, "already recorded");
  assert.equal((await call(s, "PATCH", "/contracts/ct-reception", { key: KEYS.admin, body: { fee: 1 } })).status, 422, "signed is final");
});

/* ---------------- the website form ---------------- */

const form = (s: MemoryStore, body: object, over: object = {}, ip = "203.0.113.9") => handle(
  { method: "POST", path: "/api/v1/public/inquiries", headers: {}, query: {}, body, ip },
  { store: s, now: () => NOW, publicInquiries: { uid: UID }, ...over },
) as Promise<{ status: number; body: any; headers: Record<string, string> }>;
const enquiry = { name: "Web Wendy", email: "wendy@example.invalid", event_type: "Wedding", date: "2027-12-18", message: "Hi" };

test("website form: off until both switches are on", async () => {
  const s = fresh();
  assert.equal((await form(s, enquiry)).status, 404);
  await s.updateAccount(UID, a => { a.settings.publicInquiriesEnabled = true; });
  assert.equal((await form(s, enquiry, { publicInquiries: {} })).status, 404);
  assert.equal((await form(s, enquiry)).status, 202);
  const gig = (await account(s)).events.at(-1)!;
  assert.deepEqual([gig.leadSource, gig.status], ["website", "inquiry"]);
});

test("website form: every answer looks the same, and a stranger changes no existing client", async () => {
  const s = fresh();
  await s.updateAccount(UID, a => { a.settings.publicInquiriesEnabled = true; });
  const fresh1 = await form(s, enquiry);
  const repeat = await form(s, enquiry);
  const known = await form(s, { ...enquiry, name: "Someone Else", email: "anita@example.invalid", phone: "212-555-0100" });
  const bot = await form(s, { ...enquiry, email: "bot@example.invalid", website: "http://spam" });
  for (const r of [repeat, known, bot]) assert.deepEqual([r.status, r.body], [fresh1.status, fresh1.body]);
  const a = await account(s);
  assert.equal(a.clients.find(c => c.id === "cl-anita")!.phone, "555-0101");
  assert.equal(a.clients.some(c => c.email === "bot@example.invalid"), false);
  assert.equal((await form(s, enquiry)).status, 202);
  assert.equal((await form(s, enquiry)).status, 429, "five a minute from one address");
  assert.equal((await form(s, enquiry, { publicInquiries: { uid: UID, botCheck: async () => false } }, "203.0.113.10")).status, 403);
});

/* ---------------- templates ---------------- */

test("templates: the first reply asks for email first, phone second, and nothing is sent", async () => {
  const s = fresh();
  const res = (await call(s, "POST", "/templates/first_reply/preview", { body: { gig_id: "gig-referral" } })).body;
  assert.match(res.body, /Hi Sam[\s\S]*best email address[\s\S]*phone number/);
  assert.deepEqual([res.sent, res.ready, res.to], [false, false, null]);
  const bundle = (await call(s, "POST", "/templates/contract_invoice/preview", { body: { gig_id: "gig-haldi" } })).body;
  assert.ok(bundle.missing_variables.includes("contract_link"), "a hole is reported, not hidden");
  assert.equal((await call(s, "PATCH", "/templates/quote", { body: { subject: "x", body: "y" } })).status, 403);
  assert.equal((await call(s, "PATCH", "/templates/quote", { key: KEYS.admin, body: { subject: "Yo {{client_first_name}}", body: "y" } })).status, 200);
  assert.equal((await call(s, "POST", "/templates/quote/preview", { body: { client_id: "cl-devon" } })).body.subject, "Yo Devon");
  assert.equal((await call(s, "POST", "/templates/constructor/preview", { body: {} })).status, 404);
});

test("payments: a processor's payment goes through the same door as a manual one", async () => {
  const s = fresh();
  const body = asManualPayment({ externalRef: "ch_1", invoiceId: "inv-overdue", amountCents: 140000, receivedAt: "2027-03-15T10:00:00Z" }, "Fake");
  const res = await call(s, "POST", "/invoices/inv-overdue/payments", { body, headers: { "idempotency-key": "ch_1" } });
  assert.equal(res.body.invoice.status, "paid");
  assert.equal(toDollars(140000), 1400);
});

/* ---------------- MCP over HTTP ---------------- */

test("mcp over http: same key, same limits, no body for a notification", async () => {
  const s = fresh();
  const post = (body: object, key = KEYS.readwrite) => call(s, "POST", "/mcp", { body, key });
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, KEYS.unknown)).status, 401);
  assert.deepEqual([(await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status], [202]);
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.body.result.protocolVersion, "2025-03-26");
  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list.body.result.tools.some((t: any) => t.name.startsWith("send_")), false);
  const bad = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_gig", arguments: { gig: "x" } } });
  assert.match(bad.body.error.message, /id is required; gig is not a known argument/);
  assert.equal((await call(s, "GET", "/mcp")).status, 405);
});

/* Unit tests for the rules that decide money, status and access.
   No store, no HTTP — just the pure functions. */

import test from "node:test";
import assert from "node:assert/strict";

import { toCents, toDollars, percentOfCents, addCents } from "../src/money";
import {
  buildQuote, checkTransition, computeDashboard, computeNeedsAttention,
  depositCents, depositRule, findConflicts, gigDays, invoiceBalanceCents,
  invoicePaidCents, invoiceStatus, invoiceSubtotalCents, invoiceTotalCents,
  itemAmountCents, nextNumber, DEFAULT_DEPOSIT,
} from "../src/domain";
import { addDaysLocal, daysBetweenLocal, minutesOfDay, todayLocal, isLocalDate } from "../src/time";
import { hashKey, hashesEqual, parseBearer } from "../src/http/auth";
import { signPayload, verifySignature } from "../src/services/webhooks";
import { paginate } from "../src/store";
import { seedAccount, NOW, TODAY } from "./fixtures";
import type { Gig, Invoice } from "../src/types";

/* ---------------- money ---------------- */

test("money: dollars convert to cents and back without drift", () => {
  assert.equal(toCents(2500), 250000);
  assert.equal(toCents(0.1), 10);
  assert.equal(toCents(237.5), 23750);
  assert.equal(toDollars(23750), 237.5);
  // The classic float trap: 0.1 + 0.2 must not become 0.30000000000000004.
  assert.equal(toDollars(addCents(toCents(0.1), toCents(0.2))), 0.3);
});

test("money: 25% of $950 is exactly $237.50", () => {
  assert.equal(toDollars(percentOfCents(toCents(950), 25)), 237.5);
});

test("money: a percentage that lands on a half-cent rounds away from zero", () => {
  // 25% of $0.10 = $0.025 → 3 cents, not 2.
  assert.equal(percentOfCents(toCents(0.1), 25), 3);
});

test("money: summing many lines never drifts", () => {
  const lines = Array.from({ length: 300 }, () => 19.99);
  assert.equal(toDollars(addCents(...lines.map(toCents))), 5997);
});

/* ---------------- deposits ---------------- */

test("deposit: the default is 25 percent, which is what contracts already do", () => {
  assert.deepEqual(DEFAULT_DEPOSIT, { type: "percent", value: 25 });
  assert.deepEqual(depositRule({}), { type: "percent", value: 25 });
});

test("deposit: percent and flat both work from one setting", () => {
  assert.equal(toDollars(depositCents(toCents(950), { type: "percent", value: 25 })), 237.5);
  assert.equal(toDollars(depositCents(toCents(950), { type: "flat", value: 200 })), 200);
});

test("deposit: a flat deposit never exceeds the total", () => {
  assert.equal(toDollars(depositCents(toCents(150), { type: "flat", value: 200 })), 150);
});

test("deposit: a malformed setting falls back rather than producing nonsense", () => {
  assert.deepEqual(depositRule({ deposit: { type: "percent", value: NaN } as never }), DEFAULT_DEPOSIT);
  assert.deepEqual(depositRule({ deposit: { type: "weird", value: 5 } as never }), DEFAULT_DEPOSIT);
});

/* ---------------- invoice maths ---------------- */

function invoiceOf(items: { price: number; qty?: number; comp?: boolean }[], extra: Partial<Invoice> = {}): Invoice {
  return {
    id: "i", number: "INV-001", clientId: "c", status: "sent",
    issueDate: "2027-01-01", dueDate: "2027-02-01",
    groups: [{ name: "Services", items: items.map((i, n) => ({ name: `item${n}`, qty: i.qty ?? 1, price: i.price, comp: !!i.comp })) }],
    payments: [],
    ...extra,
  };
}

test("invoice: an included item contributes nothing but stays on the invoice", () => {
  const inv = invoiceOf([{ price: 2500 }, { price: 0, comp: true }, { price: 500 }]);
  assert.equal(itemAmountCents(inv.groups![0].items[1]), 0);
  assert.equal(toDollars(invoiceSubtotalCents(inv)), 3000);
  assert.equal(inv.groups![0].items.length, 3, "the included line is still there");
});

test("invoice: an included item with a price still contributes nothing", () => {
  // comp wins over price, so a package line marked included cannot
  // accidentally be charged for.
  const inv = invoiceOf([{ price: 400, comp: true }]);
  assert.equal(invoiceSubtotalCents(inv), 0);
});

test("invoice: quantity, tax and discounts combine in the right order", () => {
  const inv = invoiceOf([{ price: 100, qty: 3 }], {
    taxRate: 8.875,
    discounts: [{ name: "Repeat client", amount: 50 }],
  });
  assert.equal(toDollars(invoiceSubtotalCents(inv)), 300);
  assert.equal(toDollars(invoiceTotalCents(inv)), 300 + 26.63 - 50);
});

test("invoice: status is derived, never stored", () => {
  const unpaid = invoiceOf([{ price: 100 }], { dueDate: "2027-04-01" });
  assert.equal(invoiceStatus(unpaid, TODAY), "sent");

  const overdue = invoiceOf([{ price: 100 }], { dueDate: "2027-01-01" });
  assert.equal(invoiceStatus(overdue, TODAY), "overdue");

  const partly = invoiceOf([{ price: 100 }], {
    dueDate: "2027-04-01", payments: [{ id: "p", date: "2027-02-01", amount: 40 }],
  });
  assert.equal(invoiceStatus(partly, TODAY), "partial");

  const settled = invoiceOf([{ price: 100 }], {
    dueDate: "2027-01-01", payments: [{ id: "p", date: "2027-02-01", amount: 100 }],
  });
  assert.equal(invoiceStatus(settled, TODAY), "paid", "paid in full beats overdue");

  const draft = invoiceOf([{ price: 100 }], { status: "draft", dueDate: "2027-01-01" });
  assert.equal(invoiceStatus(draft, TODAY), "draft", "a draft is never overdue");
});

test("invoice: balance accounts for every payment", () => {
  const inv = invoiceOf([{ price: 1000 }], {
    payments: [
      { id: "a", date: "2027-01-02", amount: 250 },
      { id: "b", date: "2027-01-03", amount: 99.99 },
    ],
  });
  assert.equal(toDollars(invoicePaidCents(inv)), 349.99);
  assert.equal(toDollars(invoiceBalanceCents(inv)), 650.01);
});

test("invoice: an uploaded PDF uses its manual total and ignores groups", () => {
  const inv = invoiceOf([{ price: 999 }], { kind: "uploaded", manualTotal: 1800 });
  assert.equal(toDollars(invoiceTotalCents(inv)), 1800);
});

/* ---------------- quotes ---------------- */

const packages = seedAccount().packages;

test("quote: standard rate-card lines need no approval", () => {
  const q = buildQuote(
    [{ packageId: "pk-reception" }, { packageId: "pk-djmc" }],
    packages, {},
  );
  assert.equal(toDollars(q.subtotalCents), 3000);
  assert.equal(q.needsApproval, false);
  assert.deepEqual(q.reasons, []);
  assert.equal(toDollars(q.depositCents), 750, "25% of $3,000");
  assert.equal(toDollars(q.balanceCents), 2250);
});

test("quote: an included item is quoted as included, never as free standalone", () => {
  const q = buildQuote([{ packageId: "pk-reception" }, { packageId: "pk-cocktail" }], packages, {});
  const cocktail = q.lines.find(l => l.packageId === "pk-cocktail")!;
  assert.equal(cocktail.isIncluded, true);
  assert.equal(cocktail.pricingStatus, "included");
  assert.equal(cocktail.amount, 0);
  assert.equal(cocktail.includedInPackageId, "pk-reception");
  assert.equal(toDollars(q.subtotalCents), 2500, "the included line adds nothing");
  assert.equal(q.needsApproval, false, "an included item is not a missing price");
});

test("quote: a TBD price is flagged, never quoted as zero", () => {
  const q = buildQuote([{ packageId: "pk-sparklers" }], packages, {});
  const line = q.lines[0];
  assert.equal(line.unitPrice, null);
  assert.equal(line.pricingStatus, "tbd");
  assert.equal(q.needsApproval, true);
  assert.match(q.reasons[0], /no price yet/);
});

test("quote: going off the rate card is allowed but says so", () => {
  const q = buildQuote([{ packageId: "pk-reception", unitPrice: 2000 }], packages, {});
  assert.equal(q.needsApproval, true);
  assert.match(q.reasons[0], /\$2000 but the rate card says \$2500/);
  assert.equal(toDollars(q.subtotalCents), 2000, "the quote still honours the number given");
});

test("quote: a discount always needs approval", () => {
  const q = buildQuote([{ packageId: "pk-djmc" }], packages, {}, { discountCents: toCents(100) });
  assert.equal(q.needsApproval, true);
  assert.match(q.reasons.join(" "), /discount of \$100\.00/);
  assert.equal(toDollars(q.subtotalCents), 500);
  assert.equal(toDollars(q.totalCents), 400);
  assert.equal(toDollars(q.depositCents), 100, "25% of what is actually owed");
});

test("quote: a flat deposit setting flows through to the quote", () => {
  const q = buildQuote([{ packageId: "pk-haldi" }], packages, { deposit: { type: "flat", value: 200 } });
  assert.equal(toDollars(q.depositCents), 200);
  assert.equal(toDollars(q.balanceCents), 750);
});

test("quote: 25% of a $950 Haldi is $237.50 end to end", () => {
  const q = buildQuote([{ packageId: "pk-haldi" }], packages, {});
  assert.equal(toDollars(q.subtotalCents), 950);
  assert.equal(toDollars(q.depositCents), 237.5);
  assert.equal(toDollars(q.balanceCents), 712.5);
});

/* ---------------- status transitions ---------------- */

test("transitions: the normal path is allowed", () => {
  assert.equal(checkTransition("inquiry", "hold").ok, true);
  assert.equal(checkTransition("hold", "booked").ok, true);
  assert.equal(checkTransition("booked", "completed").ok, true);
  assert.equal(checkTransition("inquiry", "booked").ok, true, "skipping the hold is normal");
});

test("transitions: an inquiry cannot jump straight to completed", () => {
  const check = checkTransition("inquiry", "completed");
  assert.equal(check.ok, false);
  assert.match(check.reason!, /cannot go straight from inquiry to completed/);
});

test("transitions: un-booking needs an admin key", () => {
  const check = checkTransition("booked", "inquiry");
  assert.equal(check.ok, false);
  assert.equal(check.needsAdmin, true);
});

test("transitions: a completed gig is final", () => {
  assert.equal(checkTransition("completed", "booked").ok, false);
  assert.equal(checkTransition("completed", "cancelled").ok, false);
});

test("transitions: staying put is always fine", () => {
  assert.equal(checkTransition("booked", "booked").ok, true);
});

/* ---------------- availability ---------------- */

const gig = (over: Partial<Gig>): Gig => ({
  id: "g", clientId: "c", title: "Test", status: "booked", date: "2027-06-12", ...over,
});

test("availability: a booked gig blocks its day", () => {
  const conflicts = findConflicts([gig({})], "2027-06-12");
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].reason, "same_day");
});

test("availability: an inquiry does not block anything", () => {
  assert.equal(findConflicts([gig({ status: "inquiry" })], "2027-06-12").length, 0);
});

test("availability: a hold does block", () => {
  assert.equal(findConflicts([gig({ status: "hold" })], "2027-06-12").length, 1);
});

test("availability: a cancelled gig does not block", () => {
  assert.equal(findConflicts([gig({ status: "cancelled" })], "2027-06-12").length, 0);
});

test("availability: non-overlapping times on the same day are free", () => {
  const existing = [gig({ startTime: "10:00", endTime: "14:00" })];
  assert.equal(findConflicts(existing, "2027-06-12", "18:00", "23:00").length, 0);
});

test("availability: overlapping times conflict", () => {
  const existing = [gig({ startTime: "10:00", endTime: "14:00" })];
  const out = findConflicts(existing, "2027-06-12", "13:00", "18:00");
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, "overlapping_times");
});

test("availability: a buffer catches a gap that is too tight to make", () => {
  const existing = [gig({ startTime: "10:00", endTime: "14:00" })];
  assert.equal(findConflicts(existing, "2027-06-12", "15:00", "20:00", 0).length, 0, "an hour apart is fine with no buffer");
  const buffered = findConflicts(existing, "2027-06-12", "15:00", "20:00", 90);
  assert.equal(buffered.length, 1, "90 minutes of load-out does not fit in 60");
  assert.equal(buffered[0].reason, "within_buffer");
});

test("availability: a multi-day gig blocks every day it spans", () => {
  const existing = [gig({ date: "2027-07-11", endDate: "2027-07-13" })];
  assert.deepEqual(gigDays(existing[0]), ["2027-07-11", "2027-07-12", "2027-07-13"]);
  assert.equal(findConflicts(existing, "2027-07-12").length, 1, "the middle day is taken");
  assert.equal(findConflicts(existing, "2027-07-14").length, 0);
});

test("availability: a deleted gig blocks nothing", () => {
  assert.equal(findConflicts([gig({ deletedAt: "2027-01-01T00:00:00Z" })], "2027-06-12").length, 0);
});

/* ---------------- dates and time ---------------- */

test("dates: a local date never slides a day", () => {
  // 20:00 in New York on the 14th is the 15th in UTC. "Today" must be
  // the 14th for Rohan.
  const evening = new Date("2027-06-15T01:30:00.000Z");
  assert.equal(todayLocal(evening, "America/New_York"), "2027-06-14");
});

test("dates: arithmetic stays on calendar days across a DST boundary", () => {
  // 7 March 2027 → 14 March 2027 spans the US clock change.
  assert.equal(addDaysLocal("2027-03-07", 7), "2027-03-14");
  assert.equal(daysBetweenLocal("2027-03-07", "2027-03-14"), 7);
});

test("dates: nonsense dates are rejected", () => {
  assert.equal(isLocalDate("2027-02-30"), false);
  assert.equal(isLocalDate("2027-13-01"), false);
  assert.equal(isLocalDate("not-a-date"), false);
  assert.equal(isLocalDate("2027-02-28"), true);
});

test("times: minutes-of-day parses and rejects properly", () => {
  assert.equal(minutesOfDay("18:30"), 1110);
  assert.equal(minutesOfDay("24:00"), null);
  assert.equal(minutesOfDay("7:00"), null, "must be zero-padded");
});

/* ---------------- keys ---------------- */

test("keys: only the hash is ever comparable, and the compare is constant-time", () => {
  const value = "djcf_abc123";
  const hash = hashKey(value);
  assert.equal(hash.length, 64);
  assert.notEqual(hash, value);
  assert.equal(hashesEqual(hash, hashKey(value)), true);
  assert.equal(hashesEqual(hash, hashKey("djcf_abc124")), false);
  assert.equal(hashesEqual(hash, "short"), false, "a length mismatch must not throw");
});

test("keys: the bearer header is parsed strictly", () => {
  assert.equal(parseBearer("Bearer abc"), "abc");
  assert.equal(parseBearer("bearer abc"), "abc");
  assert.equal(parseBearer("Basic abc"), null);
  assert.equal(parseBearer(undefined), null);
});

/* ---------------- webhooks ---------------- */

test("webhooks: a signature verifies, and a tampered body does not", () => {
  const body = JSON.stringify({ type: "invoice.paid" });
  const sig = signPayload("topsecret", body, NOW);
  assert.equal(verifySignature("topsecret", body, sig, NOW), true);
  assert.equal(verifySignature("topsecret", body + " ", sig, NOW), false);
  assert.equal(verifySignature("wrong", body, sig, NOW), false);
});

test("webhooks: an old signature is refused", () => {
  const body = "{}";
  const sig = signPayload("s", body, NOW);
  const muchLater = new Date(NOW.getTime() + 10 * 60_000);
  assert.equal(verifySignature("s", body, sig, muchLater), false);
});

/* ---------------- pagination ---------------- */

test("pagination: pages walk the whole list exactly once", () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: `id${i}` }));
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 10; guard++) {
    const page = paginate(items, i => i.id, 3, cursor);
    seen.push(...page.data.map(i => i.id));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, items.map(i => i.id));
});

test("pagination: a stale cursor is an error, not a silent restart", () => {
  assert.throws(() => paginate([{ id: "a" }], i => i.id, 10, "gone"), /cursor is no longer valid/);
});

/* ---------------- numbering ---------------- */

test("numbering: the counter advances and pads, and never resets", () => {
  assert.deepEqual(nextNumber("INV-", 7, "INV-"), { number: "INV-007", next: 8 });
  assert.deepEqual(nextNumber(undefined, undefined, "INV-"), { number: "INV-001", next: 2 });
  assert.deepEqual(nextNumber("AGR-", 128, "AGR-"), { number: "AGR-128", next: 129 });
});

/* ---------------- needs attention + dashboard ---------------- */

test("needs-attention: finds the overdue invoice, the unsigned contract, the stale inquiry and the expiring hold", () => {
  const items = computeNeedsAttention(seedAccount(), TODAY, NOW);
  const kinds = items.map(i => i.kind);
  assert.ok(kinds.includes("invoice_overdue"));
  assert.ok(kinds.includes("contract_unsigned"));
  assert.ok(kinds.includes("inquiry_stale"));
  assert.ok(kinds.includes("hold_expiring"));
  assert.ok(kinds.includes("follow_up_due"));
  assert.ok(kinds.includes("missing_details"), "Sam Okafor has no email or phone");
});

test("needs-attention: the most urgent thing is first", () => {
  const items = computeNeedsAttention(seedAccount(), TODAY, NOW);
  assert.equal(items[0].severity, "critical");
  // INV-005 was due 2027-02-14, which is 29 days before "today".
  assert.equal(items[0].kind, "invoice_overdue");
});

test("needs-attention: a missing email is called out ahead of a missing phone", () => {
  const items = computeNeedsAttention(seedAccount(), TODAY, NOW);
  const missing = items.find(i => i.kind === "missing_details")!;
  assert.match(missing.suggestedAction, /email first/);
});

test("needs-attention: a gig with no fee is not missing anything, because invoices hold the price", () => {
  const account = seedAccount();
  const gig = account.events.find(g => g.id === "gig-haldi")!;
  assert.ok(account.clients.find(c => c.id === gig.clientId)!.phone, "the client's details are complete");
  gig.fee = "";
  const missing = computeNeedsAttention(account, TODAY, NOW).filter(i => i.kind === "missing_details");
  assert.ok(!missing.some(i => i.gigId === gig.id));
  assert.ok(missing.length && missing.every(i => !/fee/.test(i.title)));
});

test("dashboard: the totals are computed from the same records the sections list", () => {
  const account = seedAccount();
  const d = computeDashboard(account, TODAY, NOW);

  // Collected: only the 2027 payment of $750 on INV-006.
  assert.equal(toDollars(d.money.collectedThisYearCents), 750);
  // Outstanding: INV-005 ($1,400) + INV-006 ($3,000 - $750 = $2,250).
  assert.equal(toDollars(d.money.outstandingCents), 3650);
  // Expenses are only counted for gigs dated this year.
  assert.equal(toDollars(d.money.expensesThisYearCents), 480);
  assert.equal(toDollars(d.money.keptThisYearCents), 270);

  assert.equal(d.counts.clients, 3);
  assert.equal(d.counts.gigs, 4);
  assert.equal(d.counts.invoices, 2);
  assert.equal(d.counts.openInquiries, 2);
  assert.equal(d.counts.holds, 1);
});

test("dashboard: the invoice tally matches what each invoice's own status says", () => {
  // This is the drift the dashboard used to have: the tiles counted one
  // way and the invoice list another. Both now come from invoiceStatus.
  const account = seedAccount();
  const d = computeDashboard(account, TODAY, NOW);
  const byHand = { draft: 0, sent: 0, partial: 0, overdue: 0, paid: 0 };
  for (const inv of account.invoices) byHand[invoiceStatus(inv, TODAY)]++;
  assert.deepEqual(d.invoices, byHand);
  assert.equal(Object.values(d.invoices).reduce((a, b) => a + b, 0), account.invoices.length);
});

test("dashboard: outstanding equals the sum of what each invoice says it is owed", () => {
  const account = seedAccount();
  const d = computeDashboard(account, TODAY, NOW);
  const byHand = account.invoices
    .filter(i => i.status !== "draft")
    .reduce((sum, i) => sum + Math.max(0, invoiceBalanceCents(i)), 0);
  assert.equal(d.money.outstandingCents, byHand);
});

test("dashboard: soft-deleted records are excluded from every count", () => {
  const account = seedAccount();
  account.clients[0].deletedAt = "2027-03-01T00:00:00Z";
  account.invoices[0].deletedAt = "2027-03-01T00:00:00Z";
  const d = computeDashboard(account, TODAY, NOW);
  assert.equal(d.counts.clients, 2);
  assert.equal(d.counts.invoices, 1);
  assert.equal(toDollars(d.money.outstandingCents), 2250, "the deleted invoice is not owed");
});

/* ---------------- Firestore value hygiene ----------------
   Firestore rejects `undefined`, but an in-memory store that round-trips
   through JSON drops it silently. Every optional field this API writes
   can be undefined, so this is the difference between working in tests
   and failing on the first real write. */

test("firestore: undefined fields are stripped, not written", async () => {
  const { stripUndefined } = await import("../src/firestoreStore");
  const input = {
    id: "g1",
    title: "Gig",
    endDate: undefined,
    nested: { a: 1, b: undefined, deep: { c: undefined, d: "keep" } },
    list: [{ x: undefined, y: 2 }],
    zero: 0,
    empty: "",
    nulled: null,
  };
  const out = stripUndefined(input) as Record<string, unknown>;

  assert.equal("endDate" in out, false);
  assert.equal("b" in (out.nested as Record<string, unknown>), false);
  assert.equal("c" in ((out.nested as Record<string, Record<string, unknown>>).deep), false);
  assert.equal("x" in (out.list as Record<string, unknown>[])[0], false);

  // Everything that is not undefined survives exactly, including the
  // falsy values that must not be confused with "unset".
  assert.equal(out.zero, 0);
  assert.equal(out.empty, "");
  assert.equal(out.nulled, null);
  assert.equal((out.nested as Record<string, unknown>).a, 1);
  assert.equal(((out.nested as Record<string, Record<string, unknown>>).deep).d, "keep");
  assert.equal((out.list as Record<string, unknown>[])[0].y, 2);

  // And JSON must not be able to see a difference.
  assert.equal(JSON.stringify(out), JSON.stringify(JSON.parse(JSON.stringify(input))));
});

test("firestore: a sentinel object is left alone", async () => {
  const { stripUndefined } = await import("../src/firestoreStore");
  class Sentinel { constructor(public kind = "serverTimestamp") {} }
  const sentinel = new Sentinel();
  const out = stripUndefined({ at: sentinel, gone: undefined }) as { at: Sentinel };
  assert.equal(out.at, sentinel, "the same object comes back, not a copy");
});

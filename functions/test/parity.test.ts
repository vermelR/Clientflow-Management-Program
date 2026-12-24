/* The app and the API work out the same money, statuses and client pages
   in two places: app.js has no build step, so it cannot import this
   code. These tests run the app's own functions next to the API's on the
   same records and fail if any answer differs. */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

import { NOW, seedAccount, TODAY, UID } from "./fixtures";
import { contractPayload, contractValues, resolveSections, sharePayload } from "../src/documents";
import { computeDashboard, depositCents, depositRule, invoiceBalanceCents, invoiceStatus, invoiceTotalCents, packageStatus } from "../src/domain";
import { toCents, toDollars } from "../src/money";
import type { Account, Contract, Invoice, Package } from "../src/types";

/* eslint-disable @typescript-eslint/no-explicit-any -- the app is untyped */
const ROOT = resolve(__dirname, "../../..");
const EXPOSED = [
  "dashboardTotals", "invTotal", "invBalance", "invStatus", "depositOn", "sharePayload", "contractValues",
  "resolveSections", "contractPayload", "packageStatus", "remoteToState", "stateToCloud",
];

/** app.js, evaluated with a stand-in page and today's date pinned. */
function loadApp(): any {
  const source = readFileSync(resolve(ROOT, "app.js"), "utf8");
  const marker = "  /* ---------------- Init ---------------- */";
  assert.equal(source.split(marker).length, 2, "app.js still has its Init section");
  const body = source.replace(marker, `
    globalThis.app = { ${EXPOSED.join(", ")}, use(s, uid) { state = s; cloud.user = { uid }; } };
    return;
  ${marker}`);
  const page: any = new Proxy(function () { /* any element, any method */ }, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : k === "length" ? 0 : k === Symbol.iterator ? [][Symbol.iterator] : page),
    apply: () => page, set: () => true,
  });
  class FixedDate extends Date {
    constructor(...a: any[]) { super(...((a.length ? a : [NOW.getTime()]) as [])); }
    static override now() { return NOW.getTime(); }
  }
  const store = new Map<string, string>();
  const sandbox: any = {
    document: page, navigator: { onLine: true }, location: { protocol: "https:", hash: "", search: "" }, console,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k),
    },
    sessionStorage: page, crypto, Intl, URL, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    addEventListener: () => {}, matchMedia: () => page, Date: FixedDate,
    // As the site is hosted: accounts, with blank business defaults.
    DJCF_FIREBASE_CONFIG: { apiKey: "test", projectId: "test" },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(resolve(ROOT, "sync-merge.js"), "utf8"), sandbox);
  vm.runInContext(body, sandbox);
  return sandbox.app;
}
const app = loadApp();
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** The seed plus the awkward cases: tax that lands on half a cent, comps,
    discounts, fractional hours, uploads, multi-day and undated gigs. */
function account(): Account {
  const a = seedAccount();
  const base = { clientId: "cl-anita", issueDate: "2027-02-01", dueDate: "2027-04-01", payments: [] };
  const inv = (id: string, over: Partial<Invoice>): Invoice => ({ id, number: `X-${id}`, status: "sent", ...base, ...over });
  a.invoices.push(
    inv("tax", { taxRate: 6.625, groups: [{ name: "A", items: [{ name: "x", qty: 1.5, price: 333.33 }, { name: "y", price: 19.99, qty: 3 }] }] }),
    inv("half", { taxRate: 7, groups: [{ name: "A", items: [{ name: "x", qty: 1, price: 100.5 }] }], discounts: [{ name: "", amount: 0.1 }, { name: "d", amount: -0.2 }] }),
    inv("comp", { groups: [{ name: "Extras", items: [{ name: "Haze", qty: 1, price: 0, comp: false }, { name: "Mic", qty: 2, price: 40, comp: true }] }, { name: "", items: [] }] }),
    inv("part", { groups: [{ name: "A", items: [{ name: "x", qty: 1, price: 0.3 }] }], payments: [{ id: "p", date: "2027-03-01", amount: 0.1 }, { id: "q", date: "2027-03-02", amount: 0.2 }], paidDate: "2027-03-02" }),
    inv("late", { dueDate: "2027-03-14", groups: [{ name: "A", items: [{ name: "x", qty: 1, price: 10 }] }] }),
    inv("draft", { status: "draft", dueDate: "2027-01-01", groups: [{ name: "A", items: [{ name: "x", qty: 1, price: 10 }] }], hotelEnabled: true, hotelText: "One room" }),
    inv("pdf", { kind: "uploaded", manualTotal: 1234.56, file: { name: "old.pdf" } } as Partial<Invoice>),
    inv("gone", { deletedAt: "2027-03-01T00:00:00.000Z", groups: [{ name: "A", items: [{ name: "x", qty: 1, price: 9999 }] }] }),
  );
  a.events.push(
    { id: "days", clientId: "cl-devon", title: "Three days", status: "hold", date: "2027-12-30", endDate: "2028-01-01", venue: "Hall", address: "1 Road",
      schedule: [
        { id: "s2", date: "2027-12-31", name: "Sangeet", startTime: "18:00", endTime: "23:30", venue: "Garden" },
        { id: "s1", date: "2027-12-30", name: "Mehndi", startTime: "12:00", venue: "hall" },
        { id: "s3", date: "2028-01-01", name: "Reception", startTime: "19:00", endTime: "01:00" },
      ], expenses: [{ id: "e", category: "Labor", name: "Help", amount: 120.1 }] },
    { id: "undated", clientId: "cl-devon", title: "Undated", status: "inquiry", date: TODAY, dateTbd: true },
  );
  return a;
}
const today = TODAY;

for (const settings of [{}, { deposit: { type: "flat", value: 200 } }, { deposit: { type: "percent", value: 33.3 } }] as object[]) {
  test(`parity: money and status agree on every invoice ${JSON.stringify(settings)}`, () => {
    const a = account(); Object.assign(a.settings, settings);
    app.use(app.remoteToState(plain(a)), UID);
    for (const inv of a.invoices) {
      assert.equal(app.invTotal(inv), toDollars(invoiceTotalCents(inv)), `${inv.id} total`);
      assert.equal(app.invBalance(inv), toDollars(invoiceBalanceCents(inv)), `${inv.id} balance`);
      assert.equal(app.invStatus(inv), invoiceStatus(inv, today), `${inv.id} status`);
      const total = toDollars(invoiceTotalCents(inv));
      assert.equal(app.depositOn(total), toDollars(depositCents(toCents(total), depositRule(a.settings))), `${inv.id} deposit`);
    }
  });
}

test("parity: the dashboard tiles, the API summary and the lists all say the same", () => {
  const a = account(), d = computeDashboard(a, today, NOW);
  app.use(app.remoteToState(plain(a)), UID);
  const t = app.dashboardTotals();
  assert.deepEqual(
    [t.paidThisYear, t.outstanding, t.spentThisYear, t.overdueCount, t.depositCount, t.upcoming.length].map(n => Math.round(n * 100) / 100),
    [toDollars(d.money.collectedThisYearCents), toDollars(d.money.outstandingCents), toDollars(d.money.expensesThisYearCents), d.invoices.overdue, d.invoices.partial, d.counts.upcomingGigs],
  );
  const { clients, gigs, invoices, openInquiries, holds } = d.counts;
  assert.deepEqual(plain(t.counts), { clients, gigs, invoices, openInquiries, holds });
});

test("parity: a client's invoice page is identical whoever published it", () => {
  const a = account();
  app.use(app.remoteToState(plain(a)), UID);
  for (const inv of a.invoices) assert.deepEqual(plain(app.sharePayload(inv)), plain(sharePayload(UID, a, inv, today)), inv.id);
});

test("parity: a contract reads identically whoever drew it up", () => {
  const a = account();
  a.settings.hotelText = "One room, two beds.";
  a.settings.contractTemplate = { title: "T", sections: [
    { heading: "All {{eventTitle}}", body: Object.keys(contractValues(a, { ...a.contracts[0] })).map(k => `${k}: {{ ${k} }}`).join("\n") + "\n{{typo}}" },
    { heading: "", body: "" },
  ] };
  app.use(app.remoteToState(plain(a)), UID);
  const terms = [
    { fee: 3000.5, depositPercent: 25, overtimeRate: 120, cancelDays: 7, cancelPercent: 25, hotelRequired: true },
    { fee: 950, depositType: "flat" as const, depositValue: 200, hotelRequired: false },
  ];
  for (const eventId of ["gig-reception", "gig-haldi", "days", "undated", ""]) for (const t of terms) {
    const ct: Contract = { ...a.contracts[0], eventId, terms: t };
    assert.deepEqual(plain(app.contractValues(ct)), contractValues(a, ct), eventId);
    const sections = resolveSections(a, ct);
    assert.deepEqual(plain(app.resolveSections(a.settings.contractTemplate, app.contractValues(ct))), sections);
    assert.deepEqual(plain(app.contractPayload({ ...ct, sections })), plain(contractPayload(UID, a, { ...ct, sections })));
  }
});

test("parity: a package is priced, included or TBD in both", () => {
  const cases: Partial<Package>[] = [
    { price: 5 }, { price: 0 }, { price: "" }, { price: null }, {}, { price: 0, pricingStatus: "set" }, { price: "", pricingStatus: "set" },
    { price: 5, pricingStatus: "tbd" }, { price: 5, isIncluded: true }, { price: null, pricingStatus: "included" },
  ];
  for (const c of cases) assert.equal(app.packageStatus(c), packageStatus(c as Package), JSON.stringify(c));
});

test("app: records deleted through the API are out of sight but survive the next save", () => {
  const a = account();
  const state = app.remoteToState(plain(a));
  assert.equal(state.invoices.some((i: Invoice) => i.id === "gone"), false);
  assert.ok(app.stateToCloud(state).invoices.some((i: Invoice) => i.id === "gone"));
});

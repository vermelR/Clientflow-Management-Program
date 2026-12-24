/* Seed data that mirrors the real shapes — a $950 Haldi inquiry, a
   $2,500 reception with an included cocktail hour, an overdue invoice,
   an unsigned contract — with entirely invented people. No real client
   name, email or phone number appears anywhere in this repository. */

import { MemoryStore } from "../src/store";
import { hashKey } from "../src/http/auth";
import type { Account, ApiKeyRecord, Scope } from "../src/types";

export const UID = "test-uid-rohan";
export const OTHER_UID = "test-uid-someone-else";

/** Fixed clock: every test reads the same "today". */
export const NOW = new Date("2027-03-15T16:00:00.000Z");
export const TODAY = "2027-03-15";

export function seedAccount(): Account {
  return {
    schema: 2,
    settings: {
      businessName: "Northside Sound",
      ownerName: "Test Owner",
      email: "bookings@example.invalid",
      currency: "USD",
      taxRate: 0,
      invoicePrefix: "INV-",
      nextInvoiceNumber: 7,
      contractPrefix: "AGR-",
      nextContractNumber: 4,
      defaultDueDays: 14,
      paymentInstructions: "Venmo, Zelle or check.",
      contractTemplate: {
        title: "DJ Services Agreement",
        sections: [
          { heading: "Parties", body: "{{businessName}} and {{clientName}} agree as follows on {{agreementDate}}." },
          { heading: "Event", body: "{{eventTitle}}\n{{eventSchedule}}\n{{eventVenues}}" },
          { heading: "Fee", body: "The fee is {{fee}}. A deposit of {{depositPercent}} secures the date. Overtime is {{overtimeRate}} an hour.\n{{invoiceRef}}" },
          { heading: "Cancellation", body: "Free up to {{cancelWindow}} before, then {{cancelPercent}} of the fee." },
        ],
      },
      // Deliberately absent: `deposit`. The default (25% percent) must
      // apply without it, which is what the live account looks like.
    },
    clients: [
      {
        id: "cl-anita", name: "Anita Verma", email: "anita@example.invalid",
        phone: "555-0101", leadSource: "referral", referrerName: "Priya S.",
        preferredContact: "email", createdAt: "2027-01-10",
        lastContactAt: "2027-03-10T14:00:00.000Z", updatedAt: "2027-03-10T14:00:00.000Z",
      },
      {
        id: "cl-devon", name: "Devon Clarke", email: "devon@example.invalid",
        phone: "555-0102", leadSource: "instagram", channelHandle: "@devonc",
        preferredContact: "instagram", createdAt: "2026-11-02",
        updatedAt: "2026-11-02T10:00:00.000Z",
      },
      {
        // A referral with no contact details at all — the case the
        // "email first, phone second" rule exists for.
        id: "cl-nameonly", name: "Sam Okafor", leadSource: "referral",
        referrerName: "Devon Clarke", createdAt: "2027-03-12",
        lastContactAt: "2027-03-01T12:00:00.000Z",
        updatedAt: "2027-03-12T09:00:00.000Z",
      },
    ],
    events: [
      {
        // The $950 Haldi inquiry.
        id: "gig-haldi", clientId: "cl-anita", title: "Verma Haldi",
        type: "Haldi", status: "inquiry", date: "2027-07-10",
        startTime: "10:00", endTime: "14:00", venue: "Riverside Hall",
        guestCount: "120", fee: 950,
        inquiryReceivedAt: "2027-03-01T15:00:00.000Z",
        leadSource: "referral", lastContactAt: "2027-03-01T15:00:00.000Z",
        nextFollowUpAt: "2027-03-04T15:00:00.000Z",   // overdue by 11 days
        updatedAt: "2027-03-01T15:00:00.000Z",
      },
      {
        // Booked reception, multi-day, with costs against it.
        id: "gig-reception", clientId: "cl-anita", title: "Verma Reception",
        type: "Reception", status: "booked", date: "2027-07-11", endDate: "2027-07-12",
        startTime: "18:00", endTime: "23:30", venue: "The Grand Atrium",
        guestCount: "400", fee: 2500,
        expenses: [
          { id: "ex-1", category: "Labor", name: "Second tech", amount: 300 },
          { id: "ex-2", category: "Truck / van", name: "Van hire", amount: 180 },
        ],
        schedule: [
          { id: "sc-1", date: "2027-07-11", name: "Cocktail hour", startTime: "18:00", endTime: "19:00" },
          { id: "sc-2", date: "2027-07-11", name: "Reception", startTime: "19:00", endTime: "23:30" },
        ],
        balanceDueAt: "2027-07-01T00:00:00.000Z",
        updatedAt: "2027-02-01T10:00:00.000Z",
      },
      {
        // A hold that is about to lapse.
        id: "gig-hold", clientId: "cl-devon", title: "Clarke Engagement",
        type: "Engagement", status: "hold", date: "2027-05-02",
        startTime: "19:00", endTime: "23:00", venue: "Lakeview Room",
        fee: 1400,
        holdExpiresAt: "2027-03-16T12:00:00.000Z",   // ~20h away
        updatedAt: "2027-03-05T10:00:00.000Z",
      },
      {
        // The referral with no contact details and no fee agreed yet:
        // exactly what the "email first, phone second" rule is for.
        id: "gig-referral", clientId: "cl-nameonly", title: "Okafor enquiry",
        type: "Wedding", status: "inquiry", date: "2027-09-18",
        fee: "", inquiryReceivedAt: "2027-03-01T12:00:00.000Z",
        leadSource: "referral", referrerName: "Devon Clarke",
        lastContactAt: "2027-03-01T12:00:00.000Z",
        updatedAt: "2027-03-12T09:00:00.000Z",
      },
    ],
    invoices: [
      {
        // Overdue.
        id: "inv-overdue", number: "INV-005", clientId: "cl-devon",
        eventId: "gig-hold", status: "sent",
        issueDate: "2027-01-15", dueDate: "2027-02-14", taxRate: 0,
        groups: [{ name: "Services", items: [
          { name: "Engagement DJ package", qty: 1, price: 1400, comp: false },
        ] }],
        payments: [],
        updatedAt: "2027-01-15T10:00:00.000Z",
      },
      {
        // The $2,500 reception, with a comped cocktail hour that must
        // print as "Included" and contribute nothing.
        id: "inv-reception", number: "INV-006", clientId: "cl-anita",
        eventId: "gig-reception", status: "sent",
        issueDate: "2027-02-01", dueDate: "2027-07-01", taxRate: 0,
        groups: [{
          name: "Reception",
          items: [
            {
              name: "Reception DJ package", qty: 1, price: 2500, comp: false,
              details: [{ name: "RCF 945", qty: 2 }, { name: "Wireless microphone", qty: 2 }],
            },
            { name: "Cocktail hour coverage", qty: 1, price: 0, comp: true },
            { name: "DJ & MC", qty: 1, price: 500, comp: false },
          ],
        }],
        payments: [
          { id: "pay-1", date: "2027-02-02", amount: 750, method: "Zelle", note: "Deposit" },
        ],
        updatedAt: "2027-02-02T10:00:00.000Z",
      },
    ],
    contracts: [
      {
        // Sent 20 days ago and still unsigned.
        id: "ct-reception", number: "AGR-003", title: "Verma Reception",
        clientId: "cl-anita", eventId: "gig-reception", invoiceId: "inv-reception",
        date: "2027-02-01",
        terms: { fee: 3000, depositPercent: 25, overtimeRate: 120, cancelDays: 7, cancelPercent: 25, hotelRequired: false },
        sentAt: "2027-02-23T12:00:00.000Z",
        dj: { kind: "typed", name: "Test Owner", signedAt: "2027-02-23T12:00:00.000Z" },
        share: { id: "a".repeat(32), createdAt: "2027-02-23T12:00:00.000Z" },
        updatedAt: "2027-02-23T12:00:00.000Z",
      },
    ],
    packages: [
      { id: "pk-reception", name: "Reception DJ package", price: 2500, pricingStatus: "set", active: true, sortOrder: 1,
        details: [{ name: "RCF 945", qty: 2 }, { name: "Wireless microphone", qty: 2 }], eventTypes: ["Reception", "Wedding"] },
      { id: "pk-djmc", name: "DJ & MC", price: 500, pricingStatus: "set", active: true, sortOrder: 2 },
      { id: "pk-baraat", name: "Baraat", price: 500, pricingStatus: "set", active: true, sortOrder: 3, eventTypes: ["Baraat", "Wedding"] },
      { id: "pk-haldi", name: "Haldi, basic sound package", price: 950, pricingStatus: "set", active: true, sortOrder: 4, eventTypes: ["Haldi"] },
      { id: "pk-overtime", name: "Overtime (per hour)", price: 120, pricingStatus: "set", active: true, sortOrder: 5 },
      // Included in the reception package — shown for value, never priced.
      { id: "pk-cocktail", name: "Cocktail hour coverage", price: null, pricingStatus: "included",
        isIncluded: true, includedInPackageId: "pk-reception", active: true, sortOrder: 6 },
      // Priced TBD on purpose: automation must flag, never quote $0.
      { id: "pk-sparklers", name: "Cold sparklers", price: null, pricingStatus: "tbd", active: true, sortOrder: 7 },
    ],
  };
}

export const KEYS = {
  readwrite: "djcf_test_readwrite_key_value_0000000001",
  readonly: "djcf_test_readonly_key_value_00000000002",
  admin: "djcf_test_admin_key_value_000000000000003",
  send: "djcf_test_send_key_value_0000000000000004",
  revoked: "djcf_test_revoked_key_value_000000000005",
  foreign: "djcf_test_foreign_key_value_000000000006",
  unknown: "djcf_test_never_created_0000000000000007",
};

function key(value: string, name: string, scopes: Scope[], uid = UID, revoked = false): ApiKeyRecord {
  return {
    hash: hashKey(value), uid, name, scopes, actor: "muse",
    createdAt: "2027-01-01T00:00:00.000Z",
    lastUsedAt: null,
    revokedAt: revoked ? "2027-02-01T00:00:00.000Z" : null,
  };
}

export function buildStore(): MemoryStore {
  const store = new MemoryStore({
    [UID]: seedAccount(),
    [OTHER_UID]: {
      schema: 2, settings: { businessName: "Someone Else Audio" },
      clients: [{ id: "cl-secret", name: "Not Yours", email: "secret@example.invalid" }],
      events: [], invoices: [], contracts: [], packages: [],
    },
  });

  void Promise.all([
    store.putKey(key(KEYS.readwrite, "muse", ["read", "write"])),
    store.putKey(key(KEYS.readonly, "reporting", ["read"])),
    store.putKey(key(KEYS.admin, "rohan-cli", ["read", "write", "send", "admin"])),
    store.putKey(key(KEYS.send, "sender", ["read", "write", "send"])),
    store.putKey(key(KEYS.revoked, "old-key", ["read", "write"], UID, true)),
    store.putKey(key(KEYS.foreign, "other-person", ["read", "write"], OTHER_UID)),
  ]);

  return store;
}

/* A tiny request helper so tests read like HTTP. */
import { handle, type ApiRequest, type ApiResponse } from "../src/http/router";

export interface CallOptions {
  key?: string;
  body?: unknown;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  now?: Date;
}

export async function call(
  store: MemoryStore,
  method: string,
  path: string,
  opts: CallOptions = {},
): Promise<ApiResponse> {
  const req: ApiRequest = {
    method,
    path: path.startsWith("/api") || path === "/health" || path === "/" ? path : `/api/v1${path}`,
    headers: {
      authorization: opts.key === null ? undefined : `Bearer ${opts.key ?? KEYS.readwrite}`,
      ...opts.headers,
    },
    query: opts.query ?? {},
    body: opts.body,
  };
  return handle(req, { store, now: () => opts.now ?? NOW });
}

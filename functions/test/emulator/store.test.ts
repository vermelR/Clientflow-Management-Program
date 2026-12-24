/* Integration tests against the real Firestore emulator.

   The other suites run against MemoryStore, which is fast but is my own
   code. These run the same services against actual Firestore, so the
   things only Firestore can get wrong are covered: transactions,
   subcollection queries, serverTimestamp, and the fact that a failed
   transaction really does write nothing.

   SKIPPED automatically when FIRESTORE_EMULATOR_HOST is not set, so
   `npm test` works with or without the emulator running. */

import test from "node:test";
import assert from "node:assert/strict";

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;
const skip = EMULATOR ? false : "FIRESTORE_EMULATOR_HOST is not set — run npm run test:emulator";

import { seedAccount, KEYS, NOW, UID, OTHER_UID } from "./fixtures";
import { hashKey } from "../src/http/auth";
import { handle, resetRateLimits, type ApiRequest } from "../src/http/router";
import { resetTouchCache } from "../src/http/auth";
import type { Store } from "../src/store";
import type { ApiKeyRecord } from "../src/types";

let store: Store;
let reset: () => Promise<void>;

async function setup() {
  const { initializeApp, getApps, deleteApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  for (const app of getApps()) await deleteApp(app);
  initializeApp({ projectId: "djcf-emulator-test" });
  const db = getFirestore();
  const { FirestoreStore } = await import("../src/firestoreStore");
  store = new FirestoreStore(db);

  const key = (value: string, name: string, scopes: string[], uid = UID, revoked = false): ApiKeyRecord => ({
    hash: hashKey(value), uid, name, scopes: scopes as never, actor: "muse",
    createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: null,
    revokedAt: revoked ? "2027-02-01T00:00:00.000Z" : null,
  });

  reset = async () => {
    resetRateLimits();
    resetTouchCache();
    // Clear everything this project wrote.
    for (const coll of ["djclientflow", "apiKeys", "idempotencyKeys"]) {
      const snap = await db.collection(coll).get();
      for (const doc of snap.docs) {
        for (const sub of ["audit", "communications", "webhooks", "webhookDeliveries"]) {
          const kids = await doc.ref.collection(sub).get();
          await Promise.all(kids.docs.map(k => k.ref.delete()));
        }
        await doc.ref.delete();
      }
    }
    await db.collection("djclientflow").doc(UID).set(seedAccount() as never);
    await db.collection("djclientflow").doc(OTHER_UID).set({
      schema: 2, settings: { businessName: "Someone Else Audio" },
      clients: [{ id: "cl-secret", name: "Not Yours" }],
      events: [], invoices: [], contracts: [], packages: [],
    });
    await Promise.all([
      store.putKey(key(KEYS.readwrite, "muse", ["read", "write"])),
      store.putKey(key(KEYS.readonly, "reporting", ["read"])),
      store.putKey(key(KEYS.admin, "rohan-cli", ["read", "write", "send", "admin"])),
      store.putKey(key(KEYS.send, "sender", ["read", "write", "send"])),
      store.putKey(key(KEYS.foreign, "other-person", ["read", "write"], OTHER_UID)),
    ]);
  };

  await reset();
}

async function call(method: string, path: string, o: { key?: string; body?: unknown; query?: Record<string, string>; headers?: Record<string, string> } = {}) {
  const req: ApiRequest = {
    method,
    path: path.startsWith("/api") ? path : `/api/v1${path}`,
    headers: { authorization: `Bearer ${o.key ?? KEYS.readwrite}`, ...o.headers },
    query: o.query ?? {},
    body: o.body,
  };
  return handle(req, { store, now: () => NOW });
}

test("emulator suite", { skip }, async t => {
  await setup();

  await t.test("reads come back from real Firestore", async () => {
    await reset();
    const res = await call("GET", "/clients");
    assert.equal(res.status, 200);
    const names = (res.body as { data: { name: string }[] }).data.map(c => c.name);
    assert.ok(names.includes("Anita Verma"));
  });

  await t.test("a write round-trips through a real transaction", async () => {
    await reset();
    const created = await call("POST", "/clients", { body: { name: "Emulator Eve", email: "eve@example.invalid" } });
    assert.equal(created.status, 201);
    const id = (created.body as { client: { id: string } }).client.id;

    const fetched = await call("GET", `/clients/${id}`);
    assert.equal(fetched.status, 200);
    assert.equal((fetched.body as { client: { name: string } }).client.name, "Emulator Eve");
  });

  await t.test("the API marks the document so an open app treats it as a remote change", async () => {
    await reset();
    await call("POST", "/clients", { body: { name: "Device Marker" } });
    const { getFirestore } = await import("firebase-admin/firestore");
    const snap = await getFirestore().collection("djclientflow").doc(UID).get();
    const data = snap.data() as { deviceId: string; updatedAt: unknown };
    assert.equal(data.deviceId, "api");
    assert.ok(data.updatedAt, "serverTimestamp was written");
  });

  await t.test("a failed request writes nothing at all", async () => {
    await reset();
    const { getFirestore } = await import("firebase-admin/firestore");
    const before = JSON.stringify((await getFirestore().collection("djclientflow").doc(UID).get()).data());

    const res = await call("POST", "/gigs", { body: { client_id: "nope", title: "Orphan", date: "2027-09-09" } });
    assert.equal(res.status, 404);

    const after = JSON.stringify((await getFirestore().collection("djclientflow").doc(UID).get()).data());
    assert.equal(after, before, "the transaction rolled back completely");
  });

  await t.test("two concurrent writes both survive — no lost update", async () => {
    await reset();
    // The whole account is one document, so this is exactly the race
    // that a non-transactional read-modify-write would lose.
    const results = await Promise.all([
      call("POST", "/clients", { body: { name: "Racer One" } }),
      call("POST", "/clients", { body: { name: "Racer Two" } }),
      call("POST", "/clients", { body: { name: "Racer Three" } }),
    ]);
    assert.deepEqual(results.map(r => r.status), [201, 201, 201]);

    const list = await call("GET", "/clients", { query: { limit: "200" } });
    const names = (list.body as { data: { name: string }[] }).data.map(c => c.name);
    for (const expected of ["Racer One", "Racer Two", "Racer Three"]) {
      assert.ok(names.includes(expected), `${expected} was lost`);
    }
  });

  await t.test("the audit trail lands in its subcollection and reads back", async () => {
    await reset();
    await call("POST", "/clients", { body: { name: "Audited Through Firestore" } });
    const res = await call("GET", "/audit-log");
    assert.equal(res.status, 200);
    const data = (res.body as { data: { action: string; resource: string }[] }).data;
    assert.ok(data.some(e => e.action === "create" && e.resource === "client"));
  });

  await t.test("communications write and query by gig", async () => {
    await reset();
    await call("POST", "/communications", {
      body: { client_id: "cl-anita", gig_id: "gig-haldi", channel: "text", direction: "inbound", summary: "Asked about timings" },
    });
    const res = await call("GET", "/communications", { query: { gig_id: "gig-haldi" } });
    const data = (res.body as { data: { summary: string }[] }).data;
    assert.equal(data.length, 1);
    assert.equal(data[0].summary, "Asked about timings");
  });

  await t.test("idempotency is honoured across real documents", async () => {
    await reset();
    const body = { name: "Idempotent Through Firestore" };
    const a = await call("POST", "/clients", { body, headers: { "idempotency-key": "emu-1" } });
    const b = await call("POST", "/clients", { body, headers: { "idempotency-key": "emu-1" } });
    assert.deepEqual(b.body, a.body);
    assert.equal(b.headers["Idempotent-Replay"], "true");

    const list = await call("GET", "/clients", { query: { limit: "200", search: "Idempotent" } });
    assert.equal((list.body as { data: unknown[] }).data.length, 1);
  });

  await t.test("a key is scoped to its own account in real Firestore", async () => {
    await reset();
    const theirs = await call("GET", "/clients", { key: KEYS.foreign });
    const names = (theirs.body as { data: { name: string }[] }).data.map(c => c.name);
    assert.deepEqual(names, ["Not Yours"]);
    assert.equal((await call("GET", "/clients/cl-anita", { key: KEYS.foreign })).status, 404);
  });

  await t.test("the whole referral flow runs against Firestore", async () => {
    await reset();
    const inquiry = await call("POST", "/inquiries", {
      headers: { "idempotency-key": "emu-flow" },
      body: {
        client: { name: "Firestore Flow" },
        lead_source: "referral",
        gig: { type: "Wedding", date: "2027-11-20" },
        communication: { channel: "text", direction: "inbound", summary: "Enquiry" },
      },
    });
    assert.equal(inquiry.status, 201);
    const flow = inquiry.body as { client: { id: string }; gig: { id: string }; missing_contact: string[] };
    assert.deepEqual(flow.missing_contact, ["email", "phone"]);

    await call("PATCH", `/clients/${flow.client.id}`, { body: { email: "flow@example.invalid" } });
    const quoted = await call("POST", `/gigs/${flow.gig.id}/quote`, {
      body: { lines: [{ package_id: "pk-reception" }, { package_id: "pk-djmc" }] },
    });
    assert.equal((quoted.body as { quote: { deposit_due: number } }).quote.deposit_due, 750);

    const bundle = await call("POST", `/gigs/${flow.gig.id}/booking-bundle`);
    assert.equal(bundle.status, 201);
    assert.equal((bundle.body as { ready_to_send: boolean }).ready_to_send, false);

    const blocked = await call("POST", `/gigs/${flow.gig.id}/booking-bundle/send`, { key: KEYS.send, body: {} });
    assert.equal(blocked.status, 422);

    const sent = await call("POST", `/gigs/${flow.gig.id}/booking-bundle/send`, {
      key: KEYS.send, body: { approved_by: "rohan" },
    });
    assert.equal(sent.status, 200);

    const booked = await call("PATCH", `/gigs/${flow.gig.id}`, { body: { status: "booked", approved_by: "rohan" } });
    assert.equal((booked.body as { gig: { status: string } }).gig.status, "booked");
  });

  await t.test("the invoice counter advances exactly once per invoice", async () => {
    await reset();
    const a = await call("POST", "/invoices", { body: { client_id: "cl-anita", items: [{ name: "One", price: 100 }] } });
    const b = await call("POST", "/invoices", { body: { client_id: "cl-anita", items: [{ name: "Two", price: 100 }] } });
    assert.equal((a.body as { invoice: { number: string } }).invoice.number, "INV-007");
    assert.equal((b.body as { invoice: { number: string } }).invoice.number, "INV-008");
  });
});

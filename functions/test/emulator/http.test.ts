/* The deployed shape, end to end: the built functions behind real HTTP,
   real Firestore with its rules, real Auth sign-in, and the triggers.
   Run with `npm run test:emulator`. */

import test, { before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { KEYS, OTHER_UID, UID } from "../fixtures";
import { LOGIN, PROJECT, seed } from "../seedEmulator";

/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
const API = `http://127.0.0.1:5001/${PROJECT}/us-central1/api/api/v1`;
const DB = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const run = promisify(execFile);
let db: Awaited<ReturnType<typeof seed>>;

async function http(method: string, path: string, body?: object, key: string | null = KEYS.readwrite, headers: object = {}) {
  const res = await fetch(API + path, {
    method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as any };
}
async function signIn(email: string) {
  const res = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=x`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: LOGIN.password, returnSecureToken: true }),
  });
  return ((await res.json()) as { idToken: string }).idToken;
}
/** What the browser's Firestore SDK may do, with the rules applied. */
async function browser(method: string, path: string, token: string | null, fields?: object) {
  const res = await fetch(`${DB}/${path}`, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: fields && JSON.stringify({ fields }),
  });
  return res.status;
}
async function until<T>(what: string, get: () => Promise<T | undefined | false | null>): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const v = await get();
    if (v) return v;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const account = async () => (await db.doc(`djclientflow/${UID}`).get()).data() as any;
const deliveries = async (type: string) =>
  (await db.collection(`djclientflow/${UID}/webhookDeliveries`).get()).docs.map(d => d.data()).filter(d => JSON.stringify(d).includes(type));

before(async () => { db = await seed(); });

test("http: health, auth and the error shape", async () => {
  assert.equal((await http("GET", "/health", undefined, null)).body.status, "ok");
  const none = await http("GET", "/clients", undefined, null);
  assert.deepEqual([none.status, none.body.error.code], [401, "unauthenticated"]);
  assert.ok(none.headers.get("x-request-id"));
  assert.equal((await http("GET", "/clients/cl-anita", undefined, KEYS.foreign)).status, 404);
});

test("http: twins with one idempotency key do the work once", async () => {
  const body = { name: "Twin" };
  const all = await Promise.all([1, 2, 3].map(() => http("POST", "/clients", body, KEYS.readwrite, { "Idempotency-Key": "twin" })));
  assert.deepEqual(new Set(all.map(r => r.body.client?.id)).size, 1, JSON.stringify(all.map(r => r.body)));
  assert.equal((await account()).clients.filter((c: any) => c.name === "Twin").length, 1);
});

test("the referral flow, from a text message to a signed, paid booking", async () => {
  // Webhooks go nowhere: the address cannot resolve. Only the attempt matters.
  const hook = await http("POST", "/webhooks", { url: "https://hooks.clientflow.invalid/x", events: ["inquiry.created", "contract.signed"] }, KEYS.admin);
  assert.equal(hook.status, 201, JSON.stringify(hook.body));

  const inquiry = await http("POST", "/inquiries", {
    client: { name: "Rhea Kapoor", referrer_name: "Anita Verma" }, lead_source: "referral",
    gig: { type: "Wedding", date: "2027-11-20", venue: "Hillcrest Manor" },
    communication: { channel: "text", direction: "inbound", summary: "Asked about November" },
  }, KEYS.readwrite, { "Idempotency-Key": "flow" });
  assert.equal(inquiry.status, 201);
  assert.deepEqual(inquiry.body.missing_contact, ["email", "phone"]);
  const gig = inquiry.body.gig.id, client = inquiry.body.client.id;

  assert.equal((await http("GET", "/availability?date=2027-11-20")).body.available, true);
  assert.equal((await http("PATCH", `/clients/${client}`, { email: "rhea@example.invalid" })).status, 200);
  assert.equal((await http("PATCH", `/gigs/${gig}`, { status: "hold" })).status, 200);

  const quote = await http("POST", `/gigs/${gig}/quote`, { lines: [{ package_id: "pk-reception" }, { package_id: "pk-djmc" }, { package_id: "pk-cocktail" }] });
  assert.deepEqual([quote.body.quote.total, quote.body.quote.deposit_due, quote.body.quote.needs_approval], [3000, 750, false]);

  const bundle = (await http("POST", `/gigs/${gig}/booking-bundle`, {})).body;
  assert.deepEqual([bundle.invoice.status, bundle.contract.status, bundle.invoice.total], ["draft", "draft", 3000]);

  const send = (key: string, body: object) => http("POST", `/gigs/${gig}/booking-bundle/send`, body, key);
  assert.equal((await send(KEYS.readwrite, { approved_by: "rohan" })).status, 403);
  assert.equal((await send(KEYS.send, {})).body.error.code_detail, "approval_required");
  const sent = await send(KEYS.send, { approved_by: "rohan" });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  // The client opens the link with no sign-in, and signs under the rules.
  const page = `contracts/${sent.body.contract.signing_link.split("c=")[1]}`;
  assert.equal(await browser("GET", page, null), 200);
  const mask = ["clientSigned", "clientSignature", "updatedAtMs"].map(f => `updateMask.fieldPaths=${f}`).join("&");
  const signature = {
    clientSigned: { booleanValue: true }, updatedAtMs: { integerValue: String(Date.now()) },
    clientSignature: { mapValue: { fields: { kind: { stringValue: "typed" }, name: { stringValue: "Rhea Kapoor" }, signedAt: { stringValue: new Date().toISOString() } } } },
  };
  assert.equal(await browser("PATCH", `${page}?${mask}&updateMask.fieldPaths=contract`, null, { ...signature, contract: { stringValue: "rewritten" } }), 403);
  assert.equal(await browser("PATCH", `${page}?${mask}`, null, signature), 200);
  assert.equal(await browser("PATCH", `${page}?${mask}`, null, signature), 403, "only once");

  await until("the signature to reach the account", async () =>
    (await http("GET", `/contracts/${bundle.contract.id}`)).body.contract.status === "signed");
  await until("the contract.signed webhook", async () => (await deliveries("contract.signed")).length);

  const paid = await http("POST", `/invoices/${bundle.invoice.id}/payments`, { amount: 750, method: "zelle", note: "Deposit" });
  assert.deepEqual([paid.body.invoice.status, paid.body.invoice.balance], ["partial", 2250]);
  assert.equal((await http("PATCH", `/gigs/${gig}`, { status: "booked" })).status, 422);
  assert.equal((await http("PATCH", `/gigs/${gig}`, { status: "booked", approved_by: "rohan" })).body.gig.status, "booked");
  assert.equal((await http("GET", "/availability?date=2027-11-20")).body.available, false);

  const log = (await http("GET", "/audit-log?limit=100")).body.data;
  assert.ok(log.length > 6 && log.every((e: any) => e.actor && e.key_name));
  assert.equal(JSON.stringify(log).includes("rhea@example.invalid"), false);
});

test("a gig added in the app is announced too, and the API's own writes are not announced twice", async () => {
  const a = await account();
  a.events.push({ id: "from-app", clientId: "cl-devon", title: "Added in the app", status: "inquiry", date: "2027-12-05" });
  await db.doc(`djclientflow/${UID}`).set({ ...a, deviceId: "browser-1" });
  await until("the inquiry webhook", async () => (await deliveries("from-app")).length);
  const created = await http("POST", "/gigs", { client_id: "cl-devon", title: "Via API", date: "2027-12-06" });
  await new Promise(r => setTimeout(r, 1500));
  assert.equal((await deliveries(created.body.gig.id)).length, 1);
});

test("mcp over http", async () => {
  const call = (method: string, params?: object) => http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method, params });
  const { tools } = (await call("tools/list")).body.result;
  assert.equal(tools.some((t: any) => /^send_|mark_booked/.test(t.name)), false, "sending and booking are off by default");
  const res = await call("tools/call", { name: "check_availability", arguments: { date: "2027-11-20" } });
  assert.equal(res.body.result.structuredContent.available, false);
});

test("website form: closed as shipped", async () => {
  assert.equal((await http("POST", "/public/inquiries", { name: "X", email: "x@example.invalid" }, null)).status, 404);
});

test("rules: the browser reaches its own account and nothing else", async () => {
  const me = await signIn(LOGIN.email), other = await signIn("other@example.invalid");
  const own = `djclientflow/${UID}`;
  assert.equal(await browser("GET", own, me), 200);
  assert.equal(await browser("GET", own, other), 403);
  assert.equal(await browser("GET", own, null), 403);
  assert.equal(await browser("GET", `${own}/audit`, me), 200);
  assert.equal(await browser("PATCH", `${own}/audit/forged`, me, { action: { stringValue: "x" } }), 403);
  for (const path of [`${own}/webhooks`, `${own}/webhookDeliveries`, "idempotencyKeys", "shared", "contracts"]) {
    assert.equal(await browser("GET", path, me), 403, path);
  }
  const key = (scopes: string[], uid = UID) => ({
    uid: { stringValue: uid }, name: { stringValue: "k" }, scopes: { arrayValue: { values: scopes.map(stringValue => ({ stringValue })) } },
  });
  assert.equal(await browser("PATCH", "apiKeys/k1", me, key(["read", "write"])), 200);
  assert.equal(await browser("PATCH", "apiKeys/k2", me, key(["read", "send"])), 403, "sending is only granted from the command line");
  assert.equal(await browser("PATCH", "apiKeys/k1", me, key(["read", "admin"])), 403);
  assert.equal(await browser("PATCH", "apiKeys/k3", other, key(["read"])), 403, "a key for someone else's account");
  assert.equal(await browser("PATCH", "apiKeys/k3", other, key(["read"], OTHER_UID)), 200);
});

test("command line: create a key, use it, revoke it; the backfill only reports", async () => {
  const lib = resolve(__dirname, "../../../lib/cli");
  const cli = async (file: string, ...args: string[]) =>
    (await run(process.execPath, [`${lib}/${file}`, ...args, "--uid", UID], { env: { ...process.env, GCLOUD_PROJECT: PROJECT } })).stdout;
  const made = await cli("apiKey.js", "create", "--name", "cli-test", "--scopes", "read");
  const value = /djcf_\S+/.exec(made)![0];
  assert.equal((await http("GET", "/me", undefined, value)).body.key.name, "cli-test");
  assert.equal(JSON.stringify((await db.collection("apiKeys").get()).docs.map(d => [d.id, d.data()])).includes(value), false, "the key itself is stored nowhere");
  await assert.rejects(cli("apiKey.js", "create", "--name", "cli-test", "--scopes", "read"), /already an active key/);
  await cli("apiKey.js", "revoke", "--name", "cli-test");
  assert.equal((await http("GET", "/me", undefined, value)).status, 401);

  const before = JSON.stringify(await account());
  assert.match(await cli("backfill.js"), /DRY RUN, nothing was written/);
  assert.equal(JSON.stringify(await account()), before);
});

/* Fills the local emulator with the synthetic account the tests use.
   Refuses to run anywhere else. */

import { KEYS, OTHER_UID, seedAccount, UID } from "./fixtures";
import { hashKey } from "../src/http/auth";
import type { Scope } from "../src/types";

export const LOGIN = { email: "owner@example.invalid", password: "emulator-only" };
export const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-djcf";

export async function seed() {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error("Seeding only ever runs against the emulators: set FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST.");
  }
  const { getApps, initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const { getAuth } = await import("firebase-admin/auth");
  if (!getApps().length) initializeApp({ projectId: PROJECT });
  const db = getFirestore();

  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
  for (const [uid, email] of [[UID, LOGIN.email], [OTHER_UID, "other@example.invalid"]]) {
    await getAuth().deleteUser(uid).catch(() => {});
    await getAuth().createUser({ uid, email, password: LOGIN.password });
  }
  await db.doc(`djclientflow/${UID}`).set(JSON.parse(JSON.stringify({ ...seedAccount(), deviceId: "seed" })));
  await db.doc(`djclientflow/${OTHER_UID}`).set({
    schema: 2, settings: { businessName: "Someone Else Audio" }, deviceId: "seed",
    clients: [{ id: "cl-secret", name: "Not Yours" }], events: [], invoices: [], contracts: [], packages: [],
  });
  const key = (value: string, name: string, scopes: Scope[], uid = UID) => db.doc(`apiKeys/${hashKey(value)}`).set({
    uid, name, scopes, actor: "muse", createdAt: new Date().toISOString(), lastUsedAt: null, revokedAt: null,
  });
  await Promise.all([
    key(KEYS.readwrite, "muse", ["read", "write"]), key(KEYS.readonly, "reporting", ["read"]),
    key(KEYS.send, "sender", ["read", "write", "send"]), key(KEYS.admin, "rohan-cli", ["read", "write", "send", "admin"]),
    key(KEYS.foreign, "other-person", ["read", "write"], OTHER_UID),
  ]);
  return db;
}

if (require.main === module) {
  seed().then(() => {
    console.log(`Seeded ${PROJECT}. App login: ${LOGIN.email} / ${LOGIN.password}`);
    console.log(`Local-only read+write key: ${KEYS.readwrite}`);
    process.exit(0);
  }, err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
}

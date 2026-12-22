/* ============================================================
   DJ ClientFlow — the deployed API.

   Thin on purpose: it turns a Cloud Functions request into the plain
   object core.js understands, and backs core.js's `store` with
   Firestore. All the behaviour, and all the tests, live in core.js.
   ============================================================ */

"use strict";

const crypto = require("crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");

const { createApi, ApiError } = require("./core");

admin.initializeApp();
const db = admin.firestore();

setGlobalOptions({ region: "us-central1", maxInstances: 10 });

const USERS = "djclientflow";
const KEYS = "apiKeys";

// A key is never stored, only the hash of it — so a leak of the
// database is not a leak of anyone's keys.
const hashKey = raw => crypto.createHash("sha256").update(String(raw), "utf8").digest("hex");

const store = {
  async findKey(rawKey) {
    const snap = await db.collection(KEYS).doc(hashKey(rawKey)).get();
    if (!snap.exists) return null;
    return { ...snap.data(), hash: snap.id };
  },

  async touchKey(key) {
    // One stamp a minute is plenty, and it keeps a chatty agent from
    // turning every read into a write.
    const last = key.lastUsedAt && key.lastUsedAt.toMillis ? key.lastUsedAt.toMillis() : 0;
    if (Date.now() - last < 60000) return;
    await db.collection(KEYS).doc(key.hash).set(
      { lastUsedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  },

  async read(uid) {
    const snap = await db.collection(USERS).doc(uid).get();
    return snap.exists ? snap.data() : null;
  },

  /* One DJ's whole database is a single document, so a write is a
     read-modify-write. Inside a transaction, Firestore retries the
     whole thing if the document moved underneath us — which is what
     stops an agent landing on top of the app's own save. */
  async update(uid, mutate) {
    const ref = db.collection(USERS).doc(uid);
    return db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new ApiError(404, "no_account", "That key's account has no data yet.");
      }
      const state = snap.data();
      const result = mutate(state);
      tx.update(ref, {
        settings: state.settings,
        clients: state.clients,
        events: state.events,
        invoices: state.invoices,
        contracts: state.contracts || [],
        packages: state.packages || [],
        // Not the app's own device id, so every open copy of the app
        // treats this as a change from elsewhere and picks it up.
        deviceId: "api",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        schema: 2,
      });
      return result;
    });
  },
};

const api = createApi({ store });

function send(res, status, body) {
  res.status(status).set("Cache-Control", "no-store").json(body);
}

exports.api = onRequest({ cors: true }, async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const query = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });

    const { status, body } = await api.handle({
      method: req.method,
      path: url.pathname,
      query,
      headers: req.headers,
      body: req.body,
    });
    send(res, status, body);
  } catch (err) {
    if (err instanceof ApiError) {
      send(res, err.status, { error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    console.error("Unhandled API error", err);
    send(res, 500, { error: { code: "internal", message: "Something went wrong on our side." } });
  }
});

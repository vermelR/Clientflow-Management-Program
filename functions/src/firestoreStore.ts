/* The only file that knows what Firestore is.

   A DJ's whole database is one document, so every write is a
   read-modify-write and every one of them runs inside a transaction:
   without that, two writes a second apart silently lose one of them. */

import type { CollectionReference, Firestore, Query, Transaction } from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { ApiError } from "./errors";
import type { Batch, CommitResult, ListPage, Store, VersionedAccount } from "./store";
import type {
  Account, ApiKeyRecord, AuditEntry, Communication, IdempotencyRecord,
  WebhookDelivery, WebhookSubscription,
} from "./types";

const ACCOUNTS = "djclientflow";
const KEYS = "apiKeys";
const IDEMPOTENCY = "idempotencyKeys";

/** Written on every API change so an open copy of the app treats it as
    a remote edit rather than its own, exactly like another device. */
export const API_DEVICE_ID = "api";

/* Firestore rejects `undefined` outright — "Cannot use 'undefined' as a
   Firestore value" — where an in-memory store that round-trips through
   JSON silently drops it. An optional field that was never set (a gig
   with no end date, an audit entry with no `before`) is therefore
   stripped here rather than written, so a record is stored exactly as
   if the field had been left out.

   Firestore sentinels such as serverTimestamp() are objects that must
   survive untouched, so they are added after this runs, never through
   it. */
export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(v => stripUndefined(v)) as unknown as T;
  }
  if (value && typeof value === "object" && value.constructor === Object) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

const ACCOUNT_LIMIT = 950_000;
const versionOf = (t?: Timestamp) => (t ? `${t.seconds}.${t.nanoseconds}` : "none");
const idempotencyId = (uid: string, key: string) => createHash("sha256").update(`${uid}\n${key}`).digest("hex");

/** This API understands the one-document layout (`schema: 2`). If the app
    ever moves to another, stop loudly rather than write into lists that
    nothing reads any more. */
function assertSupported(account: Account) {
  if (Number(account.schema ?? 2) > 2) {
    throw new ApiError("unprocessable",
      "This account uses a newer storage layout than this API understands. Nothing was written; the API needs updating first.",
      { meta: { code_detail: "unsupported_schema", schema: account.schema } });
  }
}

export class FirestoreStore implements Store {
  constructor(private db: Firestore) {}

  private accountRef(uid: string) { return this.db.collection(ACCOUNTS).doc(uid); }
  private sub(uid: string, name: string) { return this.accountRef(uid).collection(name); }

  async readAccount(uid: string): Promise<Account | null> {
    const snap = await this.accountRef(uid).get();
    return snap.exists ? (snap.data() as Account) : null;
  }

  async readVersioned(uid: string): Promise<VersionedAccount | null> {
    const snap = await this.accountRef(uid).get();
    if (!snap.exists) return null;
    const account = snap.data() as Account;
    assertSupported(account);
    delete account.updatedAt;       // a Firestore Timestamp; rewritten on commit
    return { account, version: versionOf(snap.updateTime) };
  }

  async commit(uid: string, batch: Batch): Promise<CommitResult> {
    const accountRef = this.accountRef(uid);
    const idemRef = batch.idempotency && this.db.collection(IDEMPOTENCY).doc(idempotencyId(uid, batch.idempotency.key));

    return this.db.runTransaction(async (tx: Transaction): Promise<CommitResult> => {
      // Every read comes before any write, as Firestore requires.
      if (idemRef) {
        const seen = await tx.get(idemRef);
        const record = seen.exists ? (seen.data() as IdempotencyRecord) : null;
        if (record && Date.parse(record.expiresAt) >= Date.now()) return { ok: false, reason: "replay", record };
      }
      if (batch.account) {
        const snap = await tx.get(accountRef);
        if (versionOf(snap.updateTime) !== batch.account.baseVersion) return { ok: false, reason: "stale" };
        const value = stripUndefined(batch.account.value);
        if (Buffer.byteLength(JSON.stringify(value)) > ACCOUNT_LIMIT) {
          throw new ApiError("unprocessable", "The account is too close to Firestore's 1 MB limit to save more. Nothing was written.");
        }
        tx.set(accountRef, { ...value, deviceId: API_DEVICE_ID, updatedAt: FieldValue.serverTimestamp() });
      }
      for (const e of batch.audit) tx.create(this.sub(uid, "audit").doc(e.id), stripUndefined(e));
      for (const c of batch.communications) tx.set(this.sub(uid, "communications").doc(c.id), stripUndefined(c));
      for (const w of batch.webhooks.put) tx.set(this.sub(uid, "webhooks").doc(w.id), stripUndefined(w));
      for (const id of batch.webhooks.remove) tx.delete(this.sub(uid, "webhooks").doc(id));
      for (const d of batch.publicDocs) {
        const body = { ...stripUndefined(d.body), updatedAt: FieldValue.serverTimestamp(), updatedAtMs: Date.now() };
        const ref = this.db.collection(d.collection).doc(d.id);
        if (d.merge) tx.set(ref, body, { merge: true }); else tx.set(ref, body);
      }
      if (idemRef && batch.idempotency) {
        tx.set(idemRef, {
          ...stripUndefined(batch.idempotency),
          // Firestore's TTL policy needs a real timestamp to delete by.
          expireAt: Timestamp.fromMillis(Date.parse(batch.idempotency.expiresAt)),
        });
      }
      return { ok: true };
    });
  }

  async updateAccount<T>(uid: string, mutate: (account: Account) => T): Promise<T> {
    const ref = this.accountRef(uid);
    return this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new ApiError("not_found", "That key's account has no data yet. Sign in to the app once to create it.");
      }
      const account = snap.data() as Account;
      assertSupported(account);
      // If `mutate` throws, the transaction is abandoned and nothing
      // is written — which is what makes a half-failed request safe.
      const result = mutate(account);
      tx.set(ref, {
        ...stripUndefined(account),
        deviceId: API_DEVICE_ID,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return result;
    });
  }

  /* ---------------- keys ---------------- */

  async findKeyByHash(hash: string): Promise<ApiKeyRecord | null> {
    const snap = await this.db.collection(KEYS).doc(hash).get();
    if (!snap.exists) return null;
    return { ...(snap.data() as ApiKeyRecord), hash };
  }

  async putKey(key: ApiKeyRecord): Promise<void> {
    const { hash, ...rest } = key;
    await this.db.collection(KEYS).doc(hash).set(stripUndefined(rest));
  }

  async listKeys(uid: string): Promise<ApiKeyRecord[]> {
    const snap = await this.db.collection(KEYS).where("uid", "==", uid).get();
    return snap.docs.map(d => ({ ...(d.data() as ApiKeyRecord), hash: d.id }));
  }

  async patchKey(hash: string, patch: Partial<ApiKeyRecord>): Promise<void> {
    await this.db.collection(KEYS).doc(hash).set(stripUndefined(patch), { merge: true });
  }

  /* ---------------- idempotency ---------------- */

  async getIdempotency(uid: string, key: string): Promise<IdempotencyRecord | null> {
    const snap = await this.db.collection(IDEMPOTENCY).doc(idempotencyId(uid, key)).get();
    if (!snap.exists) return null;
    const rec = snap.data() as IdempotencyRecord;
    return Date.parse(rec.expiresAt) < Date.now() ? null : rec;
  }

  /* ---------------- append-only logs ---------------- */

  async appendAudit(uid: string, entry: AuditEntry): Promise<void> {
    await this.sub(uid, "audit").doc(entry.id).create(stripUndefined(entry));
  }

  async listAudit(uid: string, opts: { since?: string; resource?: string; actor?: string; limit: number; cursor?: string }): Promise<ListPage<AuditEntry>> {
    let q = this.sub(uid, "audit").orderBy("at", "desc");
    if (opts.since) q = q.where("at", ">=", opts.since);
    if (opts.resource) q = q.where("resource", "==", opts.resource);
    if (opts.actor) q = q.where("actor", "==", opts.actor);
    return this.page<AuditEntry>(q, this.sub(uid, "audit"), opts);
  }

  async putCommunication(uid: string, comm: Communication): Promise<void> {
    await this.sub(uid, "communications").doc(comm.id).set(stripUndefined(comm));
  }

  async listCommunications(uid: string, opts: { clientId?: string; gigId?: string; since?: string; limit: number; cursor?: string }): Promise<ListPage<Communication>> {
    let q = this.sub(uid, "communications").orderBy("occurredAt", "desc");
    if (opts.clientId) q = q.where("clientId", "==", opts.clientId);
    if (opts.gigId) q = q.where("gigId", "==", opts.gigId);
    if (opts.since) q = q.where("occurredAt", ">=", opts.since);
    return this.page<Communication>(q, this.sub(uid, "communications"), opts);
  }

  /** A real Firestore cursor, so paging works however long the log is. */
  private async page<T extends { id: string }>(
    query: Query, collection: CollectionReference, opts: { limit: number; cursor?: string },
  ): Promise<ListPage<T>> {
    let q = query;
    if (opts.cursor) {
      const last = /^[\w-]{1,100}$/.test(opts.cursor) ? await collection.doc(opts.cursor).get() : null;
      if (!last?.exists) throw new ApiError("invalid_request", "That cursor is no longer valid; start again without one.");
      q = q.startAfter(last);
    }
    const rows = (await q.limit(opts.limit + 1).get()).docs.map(d => d.data() as T);
    const data = rows.slice(0, opts.limit);
    return { data, nextCursor: rows.length > opts.limit ? data[data.length - 1].id : null };
  }

  /* ---------------- webhooks ---------------- */

  async listWebhooks(uid: string): Promise<WebhookSubscription[]> {
    const snap = await this.sub(uid, "webhooks").get();
    return snap.docs.map(d => d.data() as WebhookSubscription);
  }
  async putWebhook(uid: string, sub: WebhookSubscription): Promise<void> {
    await this.sub(uid, "webhooks").doc(sub.id).set(stripUndefined(sub));
  }
  async deleteWebhook(uid: string, id: string): Promise<void> {
    await this.sub(uid, "webhooks").doc(id).delete();
  }
  async putDelivery(uid: string, delivery: WebhookDelivery): Promise<void> {
    await this.sub(uid, "webhookDeliveries").doc(delivery.id).set(stripUndefined(delivery));
  }
  async claimDelivery(uid: string, delivery: WebhookDelivery): Promise<boolean> {
    try {
      await this.sub(uid, "webhookDeliveries").doc(delivery.id).create(stripUndefined(delivery));
      return true;
    } catch (e) {
      if ((e as { code?: number }).code === 6) return false;   // ALREADY_EXISTS
      throw e;
    }
  }
  async dueDeliveries(now: string, limit: number) {
    const snap = await this.db.collectionGroup("webhookDeliveries")
      .where("status", "==", "pending").where("nextAttemptAt", "<=", now)
      .orderBy("nextAttemptAt").limit(limit).get();
    return snap.docs.map(d => ({ uid: d.ref.parent.parent!.id, delivery: d.data() as WebhookDelivery }));
  }
  async listDeliveries(uid: string, opts: { limit: number }): Promise<WebhookDelivery[]> {
    const snap = await this.sub(uid, "webhookDeliveries")
      .orderBy("createdAt", "desc").limit(opts.limit).get();
    return snap.docs.map(d => d.data() as WebhookDelivery);
  }
}

/* The only file that knows what Firestore is.

   A DJ's whole database is one document, so every write is a
   read-modify-write and every one of them runs inside a transaction:
   without that, two writes a second apart silently lose one of them. */

import type { Firestore, Transaction } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { ApiError } from "./errors";
import { paginate, type ListPage, type Store } from "./store";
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

export class FirestoreStore implements Store {
  constructor(private db: Firestore) {}

  private accountRef(uid: string) { return this.db.collection(ACCOUNTS).doc(uid); }
  private sub(uid: string, name: string) { return this.accountRef(uid).collection(name); }

  async readAccount(uid: string): Promise<Account | null> {
    const snap = await this.accountRef(uid).get();
    return snap.exists ? (snap.data() as Account) : null;
  }

  async updateAccount<T>(uid: string, mutate: (account: Account) => T): Promise<T> {
    const ref = this.accountRef(uid);
    return this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new ApiError("not_found", "That key's account has no data yet. Sign in to the app once to create it.");
      }
      const account = snap.data() as Account;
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
    const snap = await this.db.collection(IDEMPOTENCY).doc(`${uid}__${key}`).get();
    if (!snap.exists) return null;
    const rec = snap.data() as IdempotencyRecord;
    if (Date.parse(rec.expiresAt) < Date.now()) return null;
    return rec;
  }

  async putIdempotency(record: IdempotencyRecord): Promise<void> {
    await this.db.collection(IDEMPOTENCY).doc(`${record.uid}__${record.key}`).set(stripUndefined(record));
  }

  /* ---------------- append-only logs ---------------- */

  async appendAudit(uid: string, entry: AuditEntry): Promise<void> {
    await this.sub(uid, "audit").doc(entry.id).create(stripUndefined(entry));
  }

  async listAudit(uid: string, opts: { since?: string; resource?: string; actor?: string; limit: number; cursor?: string }): Promise<ListPage<AuditEntry>> {
    let q = this.sub(uid, "audit").orderBy("at", "desc").limit(Math.min(opts.limit * 4 + 50, 500));
    if (opts.since) q = q.where("at", ">=", opts.since);
    if (opts.resource) q = q.where("resource", "==", opts.resource);
    if (opts.actor) q = q.where("actor", "==", opts.actor);
    const snap = await q.get();
    const rows = snap.docs.map(d => d.data() as AuditEntry);
    return paginate(rows, e => e.id, opts.limit, opts.cursor);
  }

  async putCommunication(uid: string, comm: Communication): Promise<void> {
    await this.sub(uid, "communications").doc(comm.id).set(stripUndefined(comm));
  }

  async listCommunications(uid: string, opts: { clientId?: string; gigId?: string; since?: string; limit: number; cursor?: string }): Promise<ListPage<Communication>> {
    let q = this.sub(uid, "communications").orderBy("occurredAt", "desc").limit(Math.min(opts.limit * 4 + 50, 500));
    if (opts.clientId) q = q.where("clientId", "==", opts.clientId);
    if (opts.gigId) q = q.where("gigId", "==", opts.gigId);
    if (opts.since) q = q.where("occurredAt", ">=", opts.since);
    const snap = await q.get();
    const rows = snap.docs.map(d => d.data() as Communication);
    return paginate(rows, c => c.id, opts.limit, opts.cursor);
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
  async listDeliveries(uid: string, opts: { limit: number }): Promise<WebhookDelivery[]> {
    const snap = await this.sub(uid, "webhookDeliveries")
      .orderBy("createdAt", "desc").limit(opts.limit).get();
    return snap.docs.map(d => d.data() as WebhookDelivery);
  }
}

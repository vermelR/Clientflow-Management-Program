/* The storage seam.

   Every service talks to this interface and nothing else, so the whole
   business layer runs — and is tested — without Firebase, a network or
   a deployment. `firestoreStore.ts` is the only file that knows what
   Firestore is.

   `updateAccount` must be atomic: a DJ's whole database is one
   document, so two concurrent writes are a lost update unless the
   read-modify-write happens inside a transaction. */

import { ApiError } from "./errors";
import type {
  Account, ApiKeyRecord, AuditEntry, Communication, IdempotencyRecord,
  WebhookDelivery, WebhookSubscription,
} from "./types";
import { toInstant } from "./time";

export interface ListPage<T> { data: T[]; nextCursor: string | null }

export interface Store {
  readAccount(uid: string): Promise<Account | null>;
  /** Runs `mutate` on the live account inside a transaction. */
  updateAccount<T>(uid: string, mutate: (account: Account) => T): Promise<T>;

  findKeyByHash(hash: string): Promise<ApiKeyRecord | null>;
  putKey(key: ApiKeyRecord): Promise<void>;
  listKeys(uid: string): Promise<ApiKeyRecord[]>;
  patchKey(hash: string, patch: Partial<ApiKeyRecord>): Promise<void>;

  getIdempotency(uid: string, key: string): Promise<IdempotencyRecord | null>;

  /** The account together with a token identifying exactly this revision. */
  readVersioned(uid: string): Promise<VersionedAccount | null>;
  /** Writes everything a request produced, or none of it. See Batch. */
  commit(uid: string, batch: Batch): Promise<CommitResult>;

  appendAudit(uid: string, entry: AuditEntry): Promise<void>;
  listAudit(uid: string, opts: { since?: string; resource?: string; actor?: string; limit: number; cursor?: string }): Promise<ListPage<AuditEntry>>;

  putCommunication(uid: string, comm: Communication): Promise<void>;
  listCommunications(uid: string, opts: { clientId?: string; gigId?: string; since?: string; limit: number; cursor?: string }): Promise<ListPage<Communication>>;

  listWebhooks(uid: string): Promise<WebhookSubscription[]>;
  putWebhook(uid: string, sub: WebhookSubscription): Promise<void>;
  deleteWebhook(uid: string, id: string): Promise<void>;
  putDelivery(uid: string, delivery: WebhookDelivery): Promise<void>;
  /** Creates the delivery only if its id is new; false means already handled. */
  claimDelivery(uid: string, delivery: WebhookDelivery): Promise<boolean>;
  listDeliveries(uid: string, opts: { limit: number }): Promise<WebhookDelivery[]>;
  /** Deliveries, across every account, whose next attempt is due. */
  dueDeliveries(now: string, limit: number): Promise<{ uid: string; delivery: WebhookDelivery }[]>;
}

export interface VersionedAccount { account: Account; version: string }

/** A document a client's own page reads: a live quote, invoice or contract. */
export interface PublicDoc {
  collection: "shared" | "contracts";
  id: string;
  body: Record<string, unknown>;
  /** Contracts merge, so a republish can never wipe a client's signature. */
  merge: boolean;
}

/** Everything one request wants to write. It lands in a single
    transaction, so a retry can never find half of an earlier attempt. */
export interface Batch {
  account?: { value: Account; baseVersion: string };
  communications: Communication[];
  audit: AuditEntry[];
  publicDocs: PublicDoc[];
  webhooks: { put: WebhookSubscription[]; remove: string[] };
  idempotency?: IdempotencyRecord;
}

export type CommitResult =
  | { ok: true }
  /** Someone else wrote the account since it was read: run again. */
  | { ok: false; reason: "stale" }
  /** A twin of this request committed first: return its answer. */
  | { ok: false; reason: "replay"; record: IdempotencyRecord };

/* ------------------------------------------------------------------ */
/* In-memory implementation, used by every test and by the MCP smoke   */
/* test. It mirrors the transactional behaviour that matters: `mutate` */
/* runs against a private copy and is only committed if it returns.    */
/* ------------------------------------------------------------------ */

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export function emptyAccount(): Account {
  return { settings: {}, clients: [], events: [], invoices: [], contracts: [], packages: [], schema: 2 };
}

export class MemoryStore implements Store {
  accounts = new Map<string, Account>();
  keys = new Map<string, ApiKeyRecord>();
  idempotency = new Map<string, IdempotencyRecord>();
  audit = new Map<string, AuditEntry[]>();
  communications = new Map<string, Communication[]>();
  webhooks = new Map<string, WebhookSubscription[]>();
  deliveries = new Map<string, WebhookDelivery[]>();
  publicDocs = new Map<string, Record<string, unknown>>();
  versions = new Map<string, number>();
  /** Bumped on every committed account write; lets tests assert reads never write. */
  accountWrites = 0;

  constructor(seed?: Record<string, Account>) {
    for (const [uid, acc] of Object.entries(seed ?? {})) this.accounts.set(uid, clone(acc));
  }

  async readAccount(uid: string) {
    const a = this.accounts.get(uid);
    return a ? clone(a) : null;
  }

  async updateAccount<T>(uid: string, mutate: (account: Account) => T): Promise<T> {
    const live = this.accounts.get(uid);
    if (!live) throw new ApiError("not_found", "That key's account has no data yet.");
    const draft = clone(live);
    const result = mutate(draft);           // throws ⇒ nothing is committed
    this.accounts.set(uid, clone(draft));
    this.bump(uid);
    return result;
  }

  private bump(uid: string) {
    this.versions.set(uid, (this.versions.get(uid) ?? 0) + 1);
    this.accountWrites++;
  }

  async readVersioned(uid: string) {
    const account = await this.readAccount(uid);
    return account ? { account, version: String(this.versions.get(uid) ?? 0) } : null;
  }

  async commit(uid: string, batch: Batch): Promise<CommitResult> {
    // Synchronous from here on, which is what makes it atomic.
    if (batch.idempotency) {
      const seen = this.idempotency.get(`${uid}:${batch.idempotency.key}`);
      if (seen && Date.parse(seen.expiresAt) >= Date.now()) {
        return { ok: false, reason: "replay", record: clone(seen) };
      }
    }
    if (batch.account) {
      if (String(this.versions.get(uid) ?? 0) !== batch.account.baseVersion) return { ok: false, reason: "stale" };
      this.accounts.set(uid, clone(batch.account.value));
      this.bump(uid);
    }
    const push = <T>(map: Map<string, T[]>, rows: T[]) => {
      if (rows.length) map.set(uid, [...(map.get(uid) ?? []), ...rows.map(clone)]);
    };
    push(this.audit, batch.audit);
    push(this.communications, batch.communications);
    for (const doc of batch.publicDocs) {
      const path = `${doc.collection}/${doc.id}`;
      this.publicDocs.set(path, { ...(doc.merge ? this.publicDocs.get(path) : {}), ...clone(doc.body) });
    }
    let subs = (this.webhooks.get(uid) ?? []).filter(s => !batch.webhooks.remove.includes(s.id));
    for (const sub of batch.webhooks.put) subs = [...subs.filter(s => s.id !== sub.id), clone(sub)];
    this.webhooks.set(uid, subs);
    if (batch.idempotency) this.idempotency.set(`${uid}:${batch.idempotency.key}`, clone(batch.idempotency));
    return { ok: true };
  }

  async findKeyByHash(hash: string) { return clone(this.keys.get(hash) ?? null); }
  async putKey(key: ApiKeyRecord) { this.keys.set(key.hash, clone(key)); }
  async listKeys(uid: string) { return [...this.keys.values()].filter(k => k.uid === uid).map(clone); }
  async patchKey(hash: string, patch: Partial<ApiKeyRecord>) {
    const k = this.keys.get(hash);
    if (k) this.keys.set(hash, { ...k, ...patch });
  }

  async getIdempotency(uid: string, key: string) {
    const rec = this.idempotency.get(`${uid}:${key}`);
    if (!rec) return null;
    if (Date.parse(rec.expiresAt) < Date.now()) { this.idempotency.delete(`${uid}:${key}`); return null; }
    return clone(rec);
  }

  async appendAudit(uid: string, entry: AuditEntry) {
    const list = this.audit.get(uid) ?? [];
    list.push(clone(entry));
    this.audit.set(uid, list);
  }
  async listAudit(uid: string, opts: { since?: string; resource?: string; actor?: string; limit: number; cursor?: string }) {
    let list = (this.audit.get(uid) ?? []).slice().sort((a, b) => b.at.localeCompare(a.at));
    if (opts.since) list = list.filter(e => e.at >= opts.since!);
    if (opts.resource) list = list.filter(e => e.resource === opts.resource);
    if (opts.actor) list = list.filter(e => e.actor === opts.actor);
    return paginate(list, e => e.id, opts.limit, opts.cursor);
  }

  async putCommunication(uid: string, comm: Communication) {
    const list = this.communications.get(uid) ?? [];
    list.push(clone(comm));
    this.communications.set(uid, list);
  }
  async listCommunications(uid: string, opts: { clientId?: string; gigId?: string; since?: string; limit: number; cursor?: string }) {
    let list = (this.communications.get(uid) ?? []).slice()
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    if (opts.clientId) list = list.filter(c => c.clientId === opts.clientId);
    if (opts.gigId) list = list.filter(c => c.gigId === opts.gigId);
    if (opts.since) list = list.filter(c => c.occurredAt >= opts.since!);
    return paginate(list, c => c.id, opts.limit, opts.cursor);
  }

  async listWebhooks(uid: string) { return (this.webhooks.get(uid) ?? []).map(clone); }
  async putWebhook(uid: string, sub: WebhookSubscription) {
    const list = (this.webhooks.get(uid) ?? []).filter(s => s.id !== sub.id);
    list.push(clone(sub));
    this.webhooks.set(uid, list);
  }
  async deleteWebhook(uid: string, id: string) {
    this.webhooks.set(uid, (this.webhooks.get(uid) ?? []).filter(s => s.id !== id));
  }
  async putDelivery(uid: string, delivery: WebhookDelivery) {
    const list = (this.deliveries.get(uid) ?? []).filter(d => d.id !== delivery.id);
    list.push(clone(delivery));
    this.deliveries.set(uid, list);
  }
  async claimDelivery(uid: string, delivery: WebhookDelivery) {
    if ((this.deliveries.get(uid) ?? []).some(d => d.id === delivery.id)) return false;
    await this.putDelivery(uid, delivery);
    return true;
  }
  async dueDeliveries(now: string, limit: number) {
    return [...this.deliveries].flatMap(([uid, list]) => list
      .filter(d => d.status === "pending" && (d.nextAttemptAt ?? "") <= now)
      .map(delivery => ({ uid, delivery: clone(delivery) }))).slice(0, limit);
  }
  async listDeliveries(uid: string, opts: { limit: number }) {
    return (this.deliveries.get(uid) ?? []).slice(-opts.limit).map(clone);
  }
}

/* ------------------------------------------------------------------ */

/** Cursor pagination over an already-sorted list. The cursor is the id
    of the last item returned, which is stable across requests. */
export function paginate<T>(items: T[], idOf: (t: T) => string, limit: number, cursor?: string): ListPage<T> {
  let start = 0;
  if (cursor) {
    const at = items.findIndex(i => idOf(i) === cursor);
    // An unknown cursor means the record moved or was deleted; starting
    // from the top is wrong, so say so rather than silently repeating.
    if (at === -1) throw new ApiError("invalid_request", "That cursor is no longer valid; start again without one.");
    start = at + 1;
  }
  const slice = items.slice(start, start + limit);
  const last = slice[slice.length - 1];
  const more = start + slice.length < items.length;
  return { data: slice, nextCursor: more && last ? idOf(last) : null };
}

export function newIdempotencyRecord(
  uid: string, key: string, route: string, bodyHash: string, status: number, response: unknown,
): IdempotencyRecord {
  const now = new Date();
  return {
    key, uid, route, bodyHash, status, response,
    createdAt: toInstant(now),
    expiresAt: toInstant(new Date(now.getTime() + 24 * 3600 * 1000)),
  };
}

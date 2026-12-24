/* One request, one transaction.

   Services read and write through the ordinary Store interface; this
   implementation holds every write back until the request has finished,
   then commits the lot at once: the account, the audit entries, the
   communications, the clients' live pages and the idempotency record.

   Two things follow, and both matter more than the code is long:
   - a request that fails halfway has written nothing at all;
   - the record that says "this key was used" lands in the same instant
     as the work it describes, so a retry can never repeat that work. */

import { ApiError } from "./errors";
import { publicDocChanges } from "./documents";
import type { Batch, CommitResult, Store } from "./store";
import type { LocalDate } from "./time";
import type { Account, AuditEntry, Communication, IdempotencyRecord, WebhookSubscription } from "./types";

const copy = <T>(v: T): T => structuredClone(v);

export class UnitOfWork implements Store {
  private base: Account | null = null;
  private version = "";
  private draft: Account | null = null;
  private dirty = false;
  private batch: Batch = {
    communications: [], audit: [], publicDocs: [], webhooks: { put: [], remove: [] },
  };

  constructor(private readonly store: Store, private readonly uid: string, private readonly today: LocalDate) {}

  private own(uid: string) {
    // A service only ever passes ctx.uid; anything else is a bug that
    // must not become a cross-account write.
    if (uid !== this.uid) throw new Error("A request tried to touch another account.");
  }

  private async open(): Promise<Account | null> {
    if (!this.base) {
      const read = await this.store.readVersioned(this.uid);
      if (!read) return null;
      this.base = read.account;
      this.version = read.version;
      this.draft = copy(read.account);
    }
    return this.draft;
  }

  async readAccount(uid: string) {
    this.own(uid);
    const draft = await this.open();
    return draft ? copy(draft) : null;
  }

  async updateAccount<T>(uid: string, mutate: (account: Account) => T): Promise<T> {
    this.own(uid);
    const current = await this.open();
    if (!current) throw new ApiError("not_found", "That key's account has no data yet. Sign in to the app once to create it.");
    const next = copy(current);
    const result = mutate(next);      // throws ⇒ the draft is untouched
    this.draft = next;
    this.dirty = true;
    return copy(result);
  }

  async appendAudit(uid: string, entry: AuditEntry) { this.own(uid); this.batch.audit.push(entry); }
  async putCommunication(uid: string, comm: Communication) { this.own(uid); this.batch.communications.push(comm); }
  async putWebhook(uid: string, sub: WebhookSubscription) { this.own(uid); this.batch.webhooks.put.push(sub); }
  async deleteWebhook(uid: string, id: string) { this.own(uid); this.batch.webhooks.remove.push(id); }

  get hasWrites(): boolean {
    return this.dirty || !!(this.batch.audit.length || this.batch.communications.length
      || this.batch.webhooks.put.length || this.batch.webhooks.remove.length);
  }

  async flush(idempotency?: IdempotencyRecord): Promise<CommitResult> {
    if (!this.hasWrites && !idempotency) return { ok: true };
    if (this.dirty && this.base && this.draft) {
      this.batch.account = { value: this.draft, baseVersion: this.version };
      this.batch.publicDocs = publicDocChanges(this.uid, this.base, this.draft, this.today);
    }
    this.batch.idempotency = idempotency;
    return this.store.commit(this.uid, this.batch);
  }

  /* Everything else goes straight through. */
  readVersioned(uid: string) { return this.store.readVersioned(uid); }
  commit(uid: string, batch: Batch) { return this.store.commit(uid, batch); }
  findKeyByHash(hash: string) { return this.store.findKeyByHash(hash); }
  putKey(...a: Parameters<Store["putKey"]>) { return this.store.putKey(...a); }
  listKeys(uid: string) { return this.store.listKeys(uid); }
  patchKey(...a: Parameters<Store["patchKey"]>) { return this.store.patchKey(...a); }
  getIdempotency(uid: string, key: string) { return this.store.getIdempotency(uid, key); }
  listAudit(...a: Parameters<Store["listAudit"]>) { return this.store.listAudit(...a); }
  listCommunications(...a: Parameters<Store["listCommunications"]>) { return this.store.listCommunications(...a); }
  listWebhooks(uid: string) { return this.store.listWebhooks(uid); }
  putDelivery(...a: Parameters<Store["putDelivery"]>) { return this.store.putDelivery(...a); }
  claimDelivery(...a: Parameters<Store["claimDelivery"]>) { return this.store.claimDelivery(...a); }
  listDeliveries(...a: Parameters<Store["listDeliveries"]>) { return this.store.listDeliveries(...a); }
  dueDeliveries(...a: Parameters<Store["dueDeliveries"]>) { return this.store.dueDeliveries(...a); }
}

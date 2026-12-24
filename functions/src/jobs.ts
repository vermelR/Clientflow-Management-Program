/* What happens without anyone calling the API: the daily sweep, and
   noticing changes made in the app itself. Pure logic plus the Store, so
   it is all tested without Firebase; index.ts only wires it up.

   Event ids name the *state* they describe ("this invoice, overdue since
   this date"). Webhook deliveries are keyed on them, so running a job
   twice, or a trigger firing twice, notifies nobody twice. */

import { computeNeedsAttention, invoiceBalanceCents, invoicePaidCents } from "./domain";
import type { DomainEvent } from "./services/context";
import type { Store } from "./store";
import { toInstant, todayLocal } from "./time";
import type { Account, Contract } from "./types";

const live = <T extends { deletedAt?: string }>(xs: T[] | undefined) => (xs ?? []).filter(x => !x.deletedAt);

/** Everything worth telling an agent about today. */
export function sweepEvents(account: Account, now: Date): DomainEvent[] {
  const today = todayLocal(now);
  const events: DomainEvent[] = [];
  for (const item of computeNeedsAttention(account, today, now)) {
    const type = item.kind === "invoice_overdue" ? "invoice.overdue"
      : item.kind === "hold_expiring" ? "hold.expiring"
      : item.kind === "follow_up_due" ? "follow_up.due" : null;
    if (type) {
      events.push({
        id: `${type}:${item.resource.id}:${item.dueAt}`, type, occurredAt: toInstant(now),
        resource: item.resource, data: { due_at: item.dueAt, gig_id: item.gigId, client_id: item.clientId },
      });
    }
  }
  return events;
}

/** The events a save made in the app amounts to. `changeId` is unique to
    the save, and the same if the trigger is delivered again. */
export function changeEvents(before: Account | null, after: Account | null, changeId: string, now: Date): DomainEvent[] {
  // A first save or an import is a load of old records, not news.
  if (!before || !after) return [];
  const events: DomainEvent[] = [];
  const add = (type: string, kind: string, id: string, data: Record<string, unknown> = {}, eventId = `${changeId}:${type}:${id}`) =>
    events.push({ id: eventId, type, occurredAt: toInstant(now), resource: { type: kind, id }, data });
  const old = <T extends { id: string }>(rows: T[] | undefined) => new Map((rows ?? []).map(r => [r.id, r]));

  const gigs = old(before.events), invoices = old(before.invoices), contracts = old(before.contracts), clients = old(before.clients);

  for (const g of live(after.events)) {
    const was = gigs.get(g.id);
    if (!was && g.status === "inquiry") add("inquiry.created", "gig", g.id, { client_id: g.clientId });
    if (was?.status !== g.status) add("gig.status_changed", "gig", g.id, { from: was?.status ?? null, to: g.status });
    if (g.quoteSentAt && g.quoteSentAt !== was?.quoteSentAt) add("quote.sent", "gig", g.id);
  }
  for (const i of live(after.invoices)) {
    const was = invoices.get(i.id);
    const shared = (x?: typeof i) => !!x && (x.status !== "draft" || !!(x.share?.id && !x.share.revokedAt));
    const paid = (x?: typeof i) => !!x && invoicePaidCents(x) > 0 && invoiceBalanceCents(x) <= 0;
    if (shared(i) && !shared(was)) add("invoice.sent", "invoice", i.id);
    if (paid(i) && !paid(was)) add("invoice.paid", "invoice", i.id);
  }
  for (const c of live(after.contracts)) {
    const was = contracts.get(c.id);
    if (c.sentAt && !was?.sentAt) add("contract.sent", "contract", c.id);
    if (c.client?.signedAt && !was?.client?.signedAt) events.push(signedEvent(c, now));
  }
  for (const c of live(after.clients)) {
    const was = clients.get(c.id);
    if (was && (String(was.email ?? "") !== String(c.email ?? "") || String(was.phone ?? "") !== String(c.phone ?? ""))) {
      add("client.contact_updated", "client", c.id);
    }
  }
  return events;
}

/** One id per contract, so it is announced once whether the app or the
    signing page's trigger records the signature first. */
export const signedEvent = (c: Contract, now: Date): DomainEvent => ({
  id: `contract.signed:${c.id}`, type: "contract.signed", occurredAt: toInstant(now),
  resource: { type: "contract", id: c.id }, data: { gig_id: c.eventId ?? null },
});

/** Copies a signature from the public signing page into the account —
    what an open copy of the app does by itself, for when none is open. */
export async function recordSignature(store: Store, shareId: string, page: Record<string, unknown>, now: Date): Promise<{ uid: string; events: DomainEvent[] } | null> {
  const uid = typeof page.ownerUid === "string" ? page.ownerUid : "";
  const sig = page.clientSignature as { kind?: string; name?: string; email?: string; dataUrl?: string; signedAt?: string } | null;
  if (!uid || page.clientSigned !== true || !sig) return null;

  const wants = (a: Account | null) => live(a?.contracts).find(c => c.share?.id === shareId && !c.client?.signedAt && c.status !== "void");
  if (!wants(await store.readAccount(uid))) return null;

  const signed = await store.updateAccount(uid, account => {
    const ct = wants(account);
    if (!ct) return null;
    ct.client = {
      kind: sig.kind === "drawn" ? "drawn" : "typed",
      name: String(sig.name || "").slice(0, 120) || (account.clients ?? []).find(c => c.id === ct.clientId)?.name || "Client",
      email: String(sig.email || "").slice(0, 254),
      dataUrl: String(sig.dataUrl || ""),
      signedAt: sig.signedAt && !Number.isNaN(Date.parse(sig.signedAt)) ? sig.signedAt : toInstant(now),
    };
    ct.updatedAt = toInstant(now);
    return ct;
  });
  return signed ? { uid, events: [signedEvent(signed, now)] } : null;
}

import { ApiError, conflict, notFound, unprocessable } from "../errors";
import { newRecordId } from "../ids";
import { paginate, type ListPage } from "../store";
import { clientOut, communicationOut, gigOut, invoiceOut } from "../shape";
import { clientsQuery, communicationsQuery, createClient, updateClient, createCommunication } from "../schemas";
import { toInstant } from "../time";
import { invoicePaidCents, invoiceTotalCents } from "../domain";
import { toDollars } from "../money";
import type { Client, Communication } from "../types";
import { audit, changedFields, emit, live, loadAccount, parseBody, requireScope, today, type Ctx, asRecord } from "./context";

/* ---------------- reading ---------------- */

export async function listClients(ctx: Ctx, query: unknown): Promise<ListPage<ReturnType<typeof clientOut>>> {
  requireScope(ctx, "read");
  const q = clientsQuery.parse(query);
  const account = await loadAccount(ctx);
  let rows: Client[] = q.include_deleted ? (account.clients ?? []) : live(account.clients);

  if (q.search) {
    const needle = q.search.toLowerCase();
    rows = rows.filter(c =>
      [c.name, c.email, c.company, c.channelHandle, c.referrerName]
        .some(v => String(v ?? "").toLowerCase().includes(needle)));
  }
  if (q.lead_source) rows = rows.filter(c => c.leadSource === q.lead_source);
  if (q.type) rows = rows.filter(c => String(c.source ?? "").toLowerCase() === q.type!.toLowerCase());
  if (q.has_email !== undefined) rows = rows.filter(c => !!c.email === q.has_email);
  if (q.has_phone !== undefined) rows = rows.filter(c => !!c.phone === q.has_phone);
  if (q.updated_since) rows = rows.filter(c => (c.updatedAt ?? "") >= q.updated_since!);

  rows = rows.slice().sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const page = paginate(rows, c => c.id, q.limit, q.cursor);
  return { data: page.data.map(clientOut), nextCursor: page.nextCursor };
}

export async function getClient(ctx: Ctx, id: string) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  const client = live(account.clients).find(c => c.id === id);
  if (!client) throw notFound("Client");

  const t = today(ctx);
  const gigs = live(account.events).filter(g => g.clientId === id);
  const invoices = live(account.invoices).filter(i => i.clientId === id);
  const contracts = live(account.contracts).filter(c => c.clientId === id);
  const lifetimePaidCents = invoices.reduce((s, i) => s + invoicePaidCents(i), 0);
  const openCents = invoices
    .filter(i => i.status !== "draft")
    .reduce((s, i) => s + Math.max(0, invoiceTotalCents(i) - invoicePaidCents(i)), 0);

  return {
    client: clientOut(client),
    summary: {
      gigs_total: gigs.length,
      gigs_upcoming: gigs.filter(g => (g.endDate && g.endDate > g.date ? g.endDate : g.date) >= t && g.status !== "cancelled").length,
      gigs_past: gigs.filter(g => (g.endDate && g.endDate > g.date ? g.endDate : g.date) < t).length,
      lifetime_paid: toDollars(lifetimePaidCents),
      outstanding: toDollars(openCents),
      open_invoices: invoices.filter(i => i.status !== "draft" && invoiceTotalCents(i) > invoicePaidCents(i)).length,
      open_contracts: contracts.filter(c => c.sentAt && !c.client?.signedAt && c.status !== "void").length,
    },
    gigs: gigs.map(g => gigOut(g, account, t)),
    invoices: invoices.map(i => invoiceOut(i, t, account.settings)),
  };
}

/* ---------------- duplicate protection ---------------- */

const normEmail = (v?: string) => String(v ?? "").trim().toLowerCase();
const normPhone = (v?: string) => {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length === 11 && d.startsWith("1") ? d.slice(1) : d;   // +1 555… is 555…
};
const normHandle = (v?: string) => String(v ?? "").trim().replace(/^@/, "").toLowerCase();

export function findDuplicate(clients: Client[], candidate: { email?: string; phone?: string; channel_handle?: string }): Client | undefined {
  const e = normEmail(candidate.email);
  const p = normPhone(candidate.phone);
  const h = normHandle(candidate.channel_handle);
  return clients.find(c =>
    (e && normEmail(c.email) === e)
    || (p && p.length >= 7 && normPhone(c.phone) === p)
    || (h && normHandle(c.channelHandle) === h));
}

/* ---------------- writing ---------------- */

export async function createClientRecord(ctx: Ctx, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, createClient, body);

  return ctx.store.updateAccount(ctx.uid, account => {
    const existing = findDuplicate(live(account.clients), input);
    if (existing && !input.allow_duplicate) {
      throw conflict(
        `${existing.name} is already a client with those contact details.`,
        { existing_client_id: existing.id, matched_on: normEmail(input.email) && normEmail(existing.email) === normEmail(input.email) ? "email" : normPhone(input.phone) && normPhone(existing.phone) === normPhone(input.phone) ? "phone" : "channel_handle" },
      );
    }

    const client: Client = {
      id: newRecordId(),
      createdAt: today(ctx),
      name: input.name,
      email: input.email ?? "",
      phone: input.phone ?? "",
      company: input.company ?? "",
      notes: input.notes ?? "",
      source: input.source ?? "",
      plannerName: input.planner_name ?? "",
      plannerEmail: input.planner_email ?? "",
      leadSource: input.lead_source,
      referrerName: input.referrer_name ?? "",
      channelHandle: input.channel_handle ?? "",
      preferredContact: input.preferred_contact ?? "email",
      nextFollowUpAt: input.next_follow_up_at,
      updatedAt: toInstant(ctx.now),
    };
    account.clients = [...(account.clients ?? []), client];
    return client;
  }).then(async client => {
    await audit(ctx, "create", "client", client.id, { fields: ["name", "email", "phone"], after: { name: client.name } });
    emit(ctx, "client.contact_updated", { type: "client", id: client.id }, { created: true });
    return { client: clientOut(client) };
  });
}

export async function updateClientRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, updateClient, body);

  const result = await ctx.store.updateAccount(ctx.uid, account => {
    const client = live(account.clients).find(c => c.id === id);
    if (!client) throw notFound("Client");

    // Changing contact details into someone else's is a duplicate too.
    if (input.email || input.phone || input.channel_handle) {
      const others = live(account.clients).filter(c => c.id !== id);
      const dup = findDuplicate(others, input);
      if (dup && !input.allow_duplicate) {
        throw conflict(`Those contact details already belong to ${dup.name}.`, { existing_client_id: dup.id });
      }
    }

    const before = { ...client };
    const map: Record<string, keyof Client> = {
      name: "name", email: "email", phone: "phone", company: "company", notes: "notes",
      source: "source", planner_name: "plannerName", planner_email: "plannerEmail",
      lead_source: "leadSource", referrer_name: "referrerName", channel_handle: "channelHandle",
      preferred_contact: "preferredContact", last_contact_at: "lastContactAt",
      next_follow_up_at: "nextFollowUpAt",
    };
    for (const [from, to] of Object.entries(map)) {
      const v = (asRecord(input))[from];
      if (v !== undefined) (asRecord(client))[to] = v;
    }
    client.updatedAt = toInstant(ctx.now);
    return { client, before, contactChanged: before.email !== client.email || before.phone !== client.phone };
  });

  const fields = changedFields(asRecord(result.before), asRecord(result.client));
  await audit(ctx, "update", "client", id, { fields, before: asRecord(result.before), after: asRecord(result.client) });
  if (result.contactChanged) {
    emit(ctx, "client.contact_updated", { type: "client", id }, { fields });
  }
  return { client: clientOut(result.client) };
}

export async function deleteClient(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const removed = await ctx.store.updateAccount(ctx.uid, account => {
    const client = live(account.clients).find(c => c.id === id);
    if (!client) throw notFound("Client");
    const attached = live(account.events).filter(g => g.clientId === id);
    if (attached.length) {
      throw new ApiError("unprocessable", `${client.name} still has ${attached.length} gig(s). Remove or reassign them first.`, {
        meta: { gig_ids: attached.map(g => g.id) },
      });
    }
    client.deletedAt = toInstant(ctx.now);
    client.updatedAt = client.deletedAt;
    return client;
  });
  await audit(ctx, "delete", "client", id, { fields: ["deletedAt"] });
  return { client: clientOut(removed), deleted: true };
}

export async function restoreClient(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const restored = await ctx.store.updateAccount(ctx.uid, account => {
    const client = (account.clients ?? []).find(c => c.id === id);
    if (!client) throw notFound("Client");
    delete client.deletedAt;
    client.updatedAt = toInstant(ctx.now);
    return client;
  });
  await audit(ctx, "restore", "client", id);
  return { client: clientOut(restored) };
}

/* ---------------- communications ---------------- */

/** Logging an old message must not make the last contact look older. */
const latest = (a: string | undefined, b: string) => (a && a > b ? a : b);

export async function logCommunication(ctx: Ctx, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, createCommunication, body);
  const account = await loadAccount(ctx);

  const client = live(account.clients).find(c => c.id === input.client_id);
  if (!client) throw notFound("Client");
  const gig = input.gig_id ? live(account.events).find(g => g.id === input.gig_id) : undefined;
  if (input.gig_id && !gig) throw notFound("Gig");
  if (gig && gig.clientId !== client.id) throw unprocessable("That gig belongs to a different client.");

  const comm: Communication = {
    id: newRecordId(),
    clientId: input.client_id,
    gigId: input.gig_id,
    channel: input.channel,
    direction: input.direction,
    summary: input.summary,
    body: input.body,
    occurredAt: input.occurred_at ?? toInstant(ctx.now),
    actor: ctx.actor,
    externalRef: input.external_ref,
    createdAt: toInstant(ctx.now),
  };
  await ctx.store.putCommunication(ctx.uid, comm);

  if (input.set_last_contact || input.next_follow_up_at !== undefined) {
    await ctx.store.updateAccount(ctx.uid, acc => {
      const c = (acc.clients ?? []).find(x => x.id === input.client_id);
      if (c && input.set_last_contact) { c.lastContactAt = latest(c.lastContactAt, comm.occurredAt); c.updatedAt = toInstant(ctx.now); }
      if (input.gig_id) {
        const g = (acc.events ?? []).find(x => x.id === input.gig_id);
        if (g) {
          if (input.set_last_contact) g.lastContactAt = latest(g.lastContactAt, comm.occurredAt);
          if (input.next_follow_up_at !== undefined) {
            if (input.next_follow_up_at === null) delete g.nextFollowUpAt;
            else g.nextFollowUpAt = input.next_follow_up_at;
          }
          g.updatedAt = toInstant(ctx.now);
        }
      } else if (c && input.next_follow_up_at !== undefined) {
        if (input.next_follow_up_at === null) delete c.nextFollowUpAt;
        else c.nextFollowUpAt = input.next_follow_up_at;
        c.updatedAt = toInstant(ctx.now);
      }
    });
  }

  await audit(ctx, "create", "communication", comm.id, { fields: ["channel", "direction", "summary"] });
  return { communication: communicationOut(comm) };
}

export async function listCommunications(ctx: Ctx, query: unknown) {
  requireScope(ctx, "read");
  const q = communicationsQuery.parse(query);
  const page = await ctx.store.listCommunications(ctx.uid, {
    clientId: q.client_id, gigId: q.gig_id, since: q.since ?? q.updated_since, limit: q.limit, cursor: q.cursor,
  });
  return { data: page.data.map(communicationOut), nextCursor: page.nextCursor };
}

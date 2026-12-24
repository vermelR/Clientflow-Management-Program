import { conflict, notFound, unprocessable } from "../errors";
import { newRecordId } from "../ids";
import { paginate } from "../store";
import { gigOut, clientOut, invoiceOut, contractOut, communicationOut } from "../shape";
import { availabilityQuery, createExpense, createGig, createInquiry, gigsQuery, updateGig } from "../schemas";
import { addDaysLocal, dateProblem, daysBetweenLocal, localParts, toInstant } from "../time";
import { calendarProvider } from "../integrations/calendar";
import {
  ASSUMED_LENGTH, checkTransition, findConflicts, firstFollowUp, holdExpiry, refreshGigApproval,
} from "../domain";
import type { Account, Client, Communication, Gig, GigStatus, Package } from "../types";
import {
  audit, changedFields, emit, hasScope, isApproved, live, loadAccount, parseBody, requireScope, today,
  asRecord, type Ctx,
} from "./context";
import { approveGigPrice } from "./billing";
import { findDuplicate } from "./clients";

/* ---------------- reading ---------------- */

export async function listGigs(ctx: Ctx, query: unknown) {
  requireScope(ctx, "read");
  const q = gigsQuery.parse(query);
  const account = await loadAccount(ctx);
  const t = today(ctx);
  let rows: Gig[] = q.include_deleted ? (account.events ?? []) : live(account.events);

  if (q.status) rows = rows.filter(g => g.status === q.status);
  if (q.client_id) rows = rows.filter(g => g.clientId === q.client_id);
  // A multi-day gig counts as inside a window if any of its days are.
  if (q.date_from) rows = rows.filter(g => (g.endDate && g.endDate > g.date ? g.endDate : g.date) >= q.date_from!);
  if (q.date_to) rows = rows.filter(g => g.date <= q.date_to!);
  if (q.needs_approval !== undefined) rows = rows.filter(g => !!g.needsApproval === q.needs_approval);
  if (q.updated_since) rows = rows.filter(g => (g.updatedAt ?? "") >= q.updated_since!);
  if (q.search) {
    const needle = q.search.toLowerCase();
    rows = rows.filter(g => [g.title, g.venue, g.type, g.notes].some(v => String(v ?? "").toLowerCase().includes(needle)));
  }

  rows = rows.slice().sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const page = paginate(rows, g => g.id, q.limit, q.cursor);
  return { data: page.data.map(g => gigOut(g, account, t)), nextCursor: page.nextCursor };
}

export async function getGig(ctx: Ctx, id: string) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  const gig = live(account.events).find(g => g.id === id);
  if (!gig) throw notFound("Gig");
  const t = today(ctx);

  const client = live(account.clients).find(c => c.id === gig.clientId);
  const invoices = live(account.invoices).filter(i => i.eventId === id);
  const contracts = live(account.contracts).filter(c => c.eventId === id);
  const comms = await ctx.store.listCommunications(ctx.uid, { gigId: id, limit: 20 });

  const nextActions: string[] = [];
  if (gig.needsApproval) nextActions.push(`Needs Rohan's approval: ${(gig.needsApprovalReasons ?? []).join("; ")}.`);
  if (gig.dateTbd) nextActions.push("Ask for the event date.");
  if (!client?.email) nextActions.push("Ask the client for an email address — a contract and invoice cannot go out without one.");
  if (gig.fee === "" || gig.fee == null) nextActions.push("Agree a fee and record it.");
  if (gig.status === "inquiry" && !gig.quoteSentAt) nextActions.push("Prepare and send a quote.");
  if (gig.status === "hold" && gig.holdExpiresAt) nextActions.push(`Hold expires ${gig.holdExpiresAt} — confirm or release.`);
  if (gig.status === "booked" && !contracts.some(c => c.client?.signedAt)) nextActions.push("Chase the signed contract.");
  if (gig.status === "booked" && !invoices.length) nextActions.push("Prepare the booking bundle: the contract and the invoice.");

  return {
    gig: gigOut(gig, account, t),
    client: client ? clientOut(client) : null,
    invoices: invoices.map(i => invoiceOut(i, t, account.settings)),
    contracts: contracts.map(contractOut),
    communications: comms.data.map(communicationOut),
    next_actions: nextActions,
  };
}

/* ---------------- availability ---------------- */

export async function checkAvailability(ctx: Ctx, query: unknown) {
  requireScope(ctx, "read");
  const q = availabilityQuery.parse(query);
  const account = await loadAccount(ctx);
  const conflicts = findConflicts(live(account.events), q.date, q.start, q.end, q.buffer_minutes);
  const calendar = await calendarConflicts(ctx, q, new Set(conflicts.map(c => c.gigId)));
  return {
    date: q.date,
    start: q.start ?? null,
    end: q.end ?? null,
    buffer_minutes: q.buffer_minutes,
    available: conflicts.length + calendar.length === 0,
    conflicts: [...conflicts.map(c => ({
      source: c.source,
      gig_id: c.gigId,
      title: c.title,
      status: c.status,
      date: c.date,
      start_time: c.startTime ?? null,
      end_time: c.endTime ?? null,
      reason: c.reason as string,
    })), ...calendar],
    sources_checked: calendarProvider() ? ["gigs", "calendar"] : ["gigs"],
  };
}

/** Busy times from a connected calendar, in the same shape as a gig. */
async function calendarConflicts(ctx: Ctx, q: { date: string; start?: string; end?: string; buffer_minutes: number }, seen: Set<string>) {
  const provider = calendarProvider();
  if (!provider) return [];
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const from = q.start ? minutes(q.start) : 0;
  const end = q.end ? minutes(q.end) : from + ASSUMED_LENGTH;
  const to = !q.start ? 1440 : end > from ? end : end + 1440;
  const busy = await provider.listBusy(ctx.uid, addDaysLocal(q.date, -1), addDaysLocal(q.date, 1));
  return busy.flatMap(b => {
    if (b.gigId && seen.has(b.gigId)) return [];
    const s = localParts(b.start), e = localParts(b.end);
    if (!s || !e) return [];
    const at = (p: { date: string; minutes: number }) => daysBetweenLocal(q.date, p.date) * 1440 + p.minutes;
    if (at(s) >= to + q.buffer_minutes || at(e) <= from - q.buffer_minutes) return [];
    const overlaps = at(s) < to && at(e) > from;
    return [{
      source: "calendar" as const, gig_id: b.gigId ?? null, title: b.title, status: null,
      date: s.date, start_time: null, end_time: null, reason: overlaps ? "overlapping_times" : "within_buffer",
    }];
  });
}

/* ---------------- approval ---------------- */

/** Booking is Rohan's decision. An agent may prepare it, never commit it. */
function assertBookingApproved(ctx: Ctx, approvedBy: string | undefined, what = "Booking a gig") {
  if (isApproved(ctx, approvedBy)) return;
  throw unprocessable(
    `${what} needs Rohan's approval. Send "approved_by": "rohan" once it is confirmed, or use an admin key.`,
    { code_detail: "approval_required", field: "approved_by" },
  );
}

/** Flags a price nobody has agreed to, or clears it once Rohan has. */
function settleApproval(ctx: Ctx, gig: Gig, packages: Package[], approvedBy: string | undefined, priceSent: boolean) {
  if (approvedBy === "rohan" || (priceSent && hasScope(ctx, "admin"))) approveGigPrice(gig, packages);
  else refreshGigApproval(gig, packages);
}

/** Other holds and bookings in the way. A warning, not a refusal: only
    Rohan knows whether two jobs in a day can both be done. */
function clashes(account: Account, gig: Gig) {
  if (gig.dateTbd || !["hold", "booked"].includes(gig.status)) return [];
  return findConflicts(live(account.events).filter(g => g.id !== gig.id), gig.date, gig.startTime, gig.endTime)
    .map(c => ({ gig_id: c.gigId, title: c.title, status: c.status, reason: c.reason }));
}

const sameKind = (a?: string, b?: string) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/* ---------------- writing ---------------- */

export async function createGigRecord(ctx: Ctx, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, createGig, body);
  const status = (input.status ?? "inquiry") as GigStatus;
  if (status === "booked") assertBookingApproved(ctx, input.approved_by);
  if (status === "completed") throw unprocessable("A new gig cannot start as completed.");

  const gig = await ctx.store.updateAccount(ctx.uid, account => {
    if (!live(account.clients).some(c => c.id === input.client_id)) throw notFound("Client");

    if (!input.allow_duplicate) {
      const dup = live(account.events).find(g =>
        g.clientId === input.client_id && g.date === input.date && !g.dateTbd
        && sameKind(g.type, input.type) && g.status !== "cancelled");
      if (dup) {
        throw conflict(
          `There is already a ${input.type ?? "gig"} for this client on ${input.date}.`,
          { existing_gig_id: dup.id, hint: 'send "allow_duplicate": true if this really is a second booking' },
        );
      }
    }

    const now = toInstant(ctx.now);
    const g: Gig = {
      id: newRecordId(),
      clientId: input.client_id,
      title: input.title,
      type: input.type ?? "",
      status,
      date: input.date,
      endDate: input.end_date,
      startTime: input.start_time,
      endTime: input.end_time,
      venue: input.venue ?? "",
      address: input.address ?? "",
      guestCount: input.guest_count == null ? "" : String(input.guest_count),
      fee: input.fee == null ? "" : input.fee,
      needs: input.needs ?? "",
      notes: input.notes ?? "",
      schedule: (input.schedule ?? []).map(r => ({
        id: newRecordId(), date: r.date, name: r.name,
        startTime: r.start_time, endTime: r.end_time, venue: r.venue,
      })),
      expenses: (input.expenses ?? []).map(e => ({
        id: newRecordId(), category: e.category ?? "", name: e.name ?? "", amount: e.amount,
      })),
      inquiryReceivedAt: input.inquiry_received_at ?? now,
      leadSource: input.lead_source,
      referrerName: input.referrer_name ?? "",
      channelHandle: input.channel_handle ?? "",
      holdExpiresAt: input.hold_expires_at ?? (status === "hold" ? holdExpiry(account.settings, ctx.now) : undefined),
      decisionDeadline: input.decision_deadline,
      nextFollowUpAt: input.next_follow_up_at ?? (status === "inquiry" ? firstFollowUp(account.settings, ctx.now) : undefined),
      travelMiles: input.travel_miles,
      travelFee: input.travel_fee ?? undefined,
      loadInAt: input.load_in_at,
      loadInContact: input.load_in_contact ?? "",
      setupAt: input.setup_at,
      balanceDueAt: input.balance_due_at,
      depositAmount: input.deposit_amount ?? undefined,
      approvedBy: status === "booked" ? "rohan" : undefined,
      approvedAt: status === "booked" ? now : undefined,
      createdAt: now,
      updatedAt: now,
    };
    settleApproval(ctx, g, live(account.packages), input.approved_by, input.fee != null);
    account.events = [...(account.events ?? []), g];
    return g;
  });

  await audit(ctx, "create", "gig", gig.id, { fields: ["title", "date", "status"], after: { status: gig.status, date: gig.date } });
  if (gig.status === "inquiry") emit(ctx, "inquiry.created", { type: "gig", id: gig.id }, { client_id: gig.clientId });
  emit(ctx, "gig.status_changed", { type: "gig", id: gig.id }, { from: null, to: gig.status });

  const account = await loadAccount(ctx);
  return { gig: gigOut(gig, account, today(ctx)), date_conflicts: clashes(account, gig) };
}

export async function updateGigRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, updateGig, body);

  const result = await ctx.store.updateAccount(ctx.uid, account => {
    const gig = live(account.events).find(g => g.id === id);
    if (!gig) throw notFound("Gig");
    const before = { ...gig };

    if (input.client_id && input.client_id !== gig.clientId) {
      if (!live(account.clients).some(c => c.id === input.client_id)) throw notFound("Client");
      const papers = [...live(account.invoices), ...live(account.contracts)].filter(x => x.eventId === id);
      if (papers.length) throw unprocessable("That gig already has an invoice or contract in the current client's name.");
    }

    if (input.status && input.status !== gig.status) {
      const check = checkTransition(gig.status, input.status);
      if (!check.ok && !(check.needsAdmin && hasScope(ctx, "admin"))) {
        throw unprocessable(check.reason ?? "That status change is not allowed.", {
          code_detail: "invalid_transition", from: gig.status, to: input.status,
        });
      }
      if (input.status === "booked") assertBookingApproved(ctx, input.approved_by);
      if (check.needsApproval) assertBookingApproved(ctx, input.approved_by, "Cancelling a booked gig");
      if (gig.dateTbd && !input.date && (input.status === "hold" || input.status === "booked")) {
        throw unprocessable("That gig has no date yet, so there is nothing to hold.", { code_detail: "date_tbd" });
      }
    }

    const map: Record<string, keyof Gig> = {
      title: "title", client_id: "clientId", date: "date", type: "type",
      start_time: "startTime", end_time: "endTime", venue: "venue", address: "address",
      needs: "needs", notes: "notes", lead_source: "leadSource",
      referrer_name: "referrerName", channel_handle: "channelHandle",
      last_contact_at: "lastContactAt", travel_miles: "travelMiles",
      load_in_at: "loadInAt", load_in_contact: "loadInContact", setup_at: "setupAt",
      balance_due_at: "balanceDueAt", quote_status: "quoteStatus",
      decision_deadline: "decisionDeadline",
    };
    for (const [from, to] of Object.entries(map)) {
      const v = (asRecord(input))[from];
      if (v !== undefined) (asRecord(gig))[to] = v;
    }
    if (input.date !== undefined) delete gig.dateTbd;
    if (input.end_date !== undefined) { if (input.end_date === null) delete gig.endDate; else gig.endDate = input.end_date; }
    if (input.guest_count !== undefined) gig.guestCount = String(input.guest_count);
    if (input.fee !== undefined) gig.fee = input.fee == null ? "" : input.fee;
    if (input.travel_fee !== undefined) gig.travelFee = input.travel_fee ?? undefined;
    if (input.deposit_amount !== undefined) gig.depositAmount = input.deposit_amount ?? undefined;
    if (input.hold_expires_at !== undefined) { if (input.hold_expires_at === null) delete gig.holdExpiresAt; else gig.holdExpiresAt = input.hold_expires_at; }
    if (input.next_follow_up_at !== undefined) { if (input.next_follow_up_at === null) delete gig.nextFollowUpAt; else gig.nextFollowUpAt = input.next_follow_up_at; }
    if (input.schedule !== undefined) {
      gig.schedule = input.schedule.map(r => ({
        id: newRecordId(), date: r.date, name: r.name,
        startTime: r.start_time, endTime: r.end_time, venue: r.venue,
      }));
    }

    // Checked as it will stand: half of a pair may already be on file.
    if (["date", "end_date", "start_time", "end_time"].some(k => asRecord(input)[k] !== undefined)) {
      const bad = dateProblem(gig.date, gig.endDate, gig.startTime, gig.endTime);
      if (bad) throw unprocessable(`${bad.message}.`, { field: bad.field });
    }

    if (input.status && input.status !== before.status) {
      gig.status = input.status;
      if (input.status === "booked") {
        gig.approvedBy = "rohan";
        gig.approvedAt = toInstant(ctx.now);
        delete gig.holdExpiresAt;
      }
      if (input.status === "inquiry") delete gig.holdExpiresAt;
      if (input.status === "hold" && !gig.holdExpiresAt) {
        gig.holdExpiresAt = holdExpiry(account.settings, ctx.now);
      }
    }

    if (input.fee !== undefined || input.approved_by) {
      settleApproval(ctx, gig, live(account.packages), input.approved_by, input.fee !== undefined);
    }
    gig.updatedAt = toInstant(ctx.now);
    return { gig, before };
  });

  const fields = changedFields(asRecord(result.before), asRecord(result.gig));
  await audit(ctx, "update", "gig", id, { fields, before: asRecord(result.before), after: asRecord(result.gig) });
  if (result.before.status !== result.gig.status) {
    emit(ctx, "gig.status_changed", { type: "gig", id }, { from: result.before.status, to: result.gig.status });
  }

  const account = await loadAccount(ctx);
  const moved = input.status !== undefined || input.date !== undefined || input.start_time !== undefined || input.end_time !== undefined;
  return { gig: gigOut(result.gig, account, today(ctx)), ...(moved ? { date_conflicts: clashes(account, result.gig) } : {}) };
}

export async function deleteGig(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const gig = await ctx.store.updateAccount(ctx.uid, account => {
    const g = live(account.events).find(x => x.id === id);
    if (!g) throw notFound("Gig");
    const invoices = live(account.invoices).filter(i => i.eventId === id && i.status !== "draft");
    if (invoices.length) {
      throw unprocessable(`That gig has ${invoices.length} invoice(s) that have left draft. Delete or move them first.`, {
        invoice_ids: invoices.map(i => i.id),
      });
    }
    const contracts = live(account.contracts).filter(c => c.eventId === id && c.sentAt && c.status !== "void");
    if (contracts.length) {
      throw unprocessable(`That gig has ${contracts.length} contract(s) out with the client. Void them in the app first.`, {
        contract_ids: contracts.map(c => c.id),
      });
    }
    g.deletedAt = toInstant(ctx.now);
    g.updatedAt = g.deletedAt;
    return g;
  });
  await audit(ctx, "delete", "gig", id, { fields: ["deletedAt"] });
  return { gig: gigOut(gig), deleted: true };
}

export async function restoreGig(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const gig = await ctx.store.updateAccount(ctx.uid, account => {
    const g = (account.events ?? []).find(x => x.id === id);
    if (!g) throw notFound("Gig");
    delete g.deletedAt;
    g.updatedAt = toInstant(ctx.now);
    return g;
  });
  await audit(ctx, "restore", "gig", id);
  return { gig: gigOut(gig) };
}

export async function addExpense(ctx: Ctx, gigId: string, body: unknown) {
  requireScope(ctx, "write");
  const parsed = parseBody(ctx, createExpense, body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const gig = live(account.events).find(g => g.id === gigId);
    if (!gig) throw notFound("Gig");
    const expense = { id: newRecordId(), category: parsed.category ?? "", name: parsed.name ?? "", amount: parsed.amount };
    gig.expenses = [...(gig.expenses ?? []), expense];
    gig.updatedAt = toInstant(ctx.now);
    return { expense, gig };
  });

  await audit(ctx, "create", "expense", out.expense.id, { fields: ["category", "amount"], after: { gig_id: gigId, amount: out.expense.amount } });
  const account = await loadAccount(ctx);
  return { expense: out.expense, gig: gigOut(out.gig, account, today(ctx)) };
}

/* ---------------- the inquiry front door ----------------
   One call that an agent can safely retry: find or create the client,
   create the inquiry gig, log the first message, and set the first
   follow-up from the cadence settings. */

export async function createInquiryRecord(ctx: Ctx, body: unknown, opts: { fromStranger?: boolean } = {}) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, createInquiry, body);
  const now = toInstant(ctx.now);

  const result = await ctx.store.updateAccount(ctx.uid, account => {
    let client = findDuplicate(live(account.clients), input.client);
    let clientCreated = false;

    if (!client && !opts.fromStranger) {
      // Match on name only when there is nothing else to go on, so two
      // different Priyas with different emails stay two clients.
      const byName = live(account.clients).filter(c => sameKind(c.name, input.client.name));
      const noContact = !input.client.email && !input.client.phone && !input.client.channel_handle;
      if (byName.length === 1 && noContact) client = byName[0];
    }

    if (!client) {
      client = {
        id: newRecordId(),
        createdAt: today(ctx),
        name: input.client.name,
        email: input.client.email ?? "",
        phone: input.client.phone ?? "",
        leadSource: input.lead_source,
        referrerName: input.client.referrer_name ?? "",
        channelHandle: input.client.channel_handle ?? "",
        preferredContact: input.client.preferred_contact ?? "email",
        lastContactAt: now,
        updatedAt: now,
      } as Client;
      account.clients = [...(account.clients ?? []), client];
      clientCreated = true;
    } else if (!opts.fromStranger) {
      // An existing client who finally sent an email: record it.
      if (input.client.email && !client.email) client.email = input.client.email;
      if (input.client.phone && !client.phone) client.phone = input.client.phone;
      if (input.client.channel_handle && !client.channelHandle) client.channelHandle = input.client.channel_handle;
      if (!client.leadSource) client.leadSource = input.lead_source;
      client.lastContactAt = now;
      client.updatedAt = now;
    }

    const g = input.gig ?? {};
    const existing = live(account.events).find(e => e.clientId === client!.id && sameKind(e.type, g.type)
      && (g.date ? e.date === g.date && !e.dateTbd && e.status !== "cancelled" : e.dateTbd && e.status === "inquiry"));
    if (existing && !input.allow_duplicate) {
      throw conflict(`${client.name} already has this enquiry open.`, {
        existing_gig_id: existing.id, existing_client_id: client.id,
        hint: 'log the message on that gig, or send "allow_duplicate": true if it is a second event',
      });
    }
    const gig: Gig = {
      id: newRecordId(),
      clientId: client.id,
      title: g.title ?? `${input.client.name} — ${g.type ?? "enquiry"}`,
      type: g.type ?? "",
      status: "inquiry",
      // An inquiry with no date yet is normal; park it on today so it
      // stays visible, and the date is corrected when they confirm.
      date: g.date ?? today(ctx),
      dateTbd: g.date ? undefined : true,
      endDate: g.end_date,
      startTime: g.start_time,
      endTime: g.end_time,
      venue: g.venue ?? "",
      guestCount: g.guest_count == null ? "" : String(g.guest_count),
      notes: g.notes ?? "",
      fee: "",
      inquiryReceivedAt: now,
      leadSource: input.lead_source,
      referrerName: input.client.referrer_name ?? "",
      channelHandle: input.client.channel_handle ?? "",
      lastContactAt: now,
      nextFollowUpAt: firstFollowUp(account.settings, ctx.now),
      needsApproval: false,
      createdAt: now,
      updatedAt: now,
    };
    account.events = [...(account.events ?? []), gig];

    // The referral rule: email first, phone second.
    const missing: string[] = [];
    if (!client.email) missing.push("email");
    if (!client.phone) missing.push("phone");

    return { client, gig, clientCreated, missing, dateAssumed: !g.date };
  });

  let communication: Communication | undefined;
  if (input.communication) {
    communication = {
      id: newRecordId(),
      clientId: result.client.id,
      gigId: result.gig.id,
      channel: input.communication.channel,
      direction: input.communication.direction,
      summary: input.communication.summary,
      body: input.communication.body,
      occurredAt: input.communication.occurred_at ?? now,
      actor: ctx.actor,
      externalRef: input.communication.external_ref,
      createdAt: now,
    };
    await ctx.store.putCommunication(ctx.uid, communication);
  }

  await audit(ctx, "create", "inquiry", result.gig.id, {
    fields: ["client_id", "lead_source"],
    after: { client_created: result.clientCreated, lead_source: input.lead_source },
  });
  emit(ctx, "inquiry.created", { type: "gig", id: result.gig.id }, {
    client_id: result.client.id, lead_source: input.lead_source,
  });

  const account = await loadAccount(ctx);
  const suggested = result.missing.length
    ? (result.missing.includes("email")
      ? "Reply asking for their email address first — that is what the contract and invoice need — and their phone number second."
      : "Reply asking for a phone number.")
    : result.dateAssumed ? "Ask for the event date." : "Check availability for the date, then prepare a quote.";

  return {
    client: clientOut(result.client),
    client_created: result.clientCreated,
    gig: gigOut(result.gig, account, today(ctx)),
    communication: communication ? communicationOut(communication) : null,
    missing_contact: result.missing,
    next_follow_up_at: result.gig.nextFollowUpAt ?? null,
    suggested_next_action: suggested,
  };
}

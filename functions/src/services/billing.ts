import { notFound, unprocessable } from "../errors";
import { newRecordId, newShareId } from "../ids";
import { toCents, toDollars } from "../money";
import { paginate } from "../store";
import {
  depositCents, depositRule, describeDeposit, invoiceBalanceCents, invoicePaidCents,
  invoiceStatus, invoiceTotalCents, nextNumber, requireApprovalToSend,
} from "../domain";
import { createInvoice, updateInvoice, recordPayment, createContract, updateContract, sendRequest } from "../schemas";
import { contractOut, invoiceOut } from "../shape";
import { addDaysLocal, toInstant } from "../time";
import type { Contract, Invoice, InvoiceGroup, Payment } from "../types";
import {
  audit, asRecord, changedFields, emit, hasScope, live, loadAccount, requireScope, today, type Ctx,
} from "./context";

/* ---------------- invoices: reading ---------------- */

export async function listInvoices(ctx: Ctx, q: {
  status?: string; client_id?: string; gig_id?: string; overdue?: boolean;
  updated_since?: string; limit: number; cursor?: string;
}) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  const t = today(ctx);
  let rows = live(account.invoices);

  if (q.client_id) rows = rows.filter(i => i.clientId === q.client_id);
  if (q.gig_id) rows = rows.filter(i => i.eventId === q.gig_id);
  if (q.status) rows = rows.filter(i => invoiceStatus(i, t) === q.status);
  if (q.overdue) rows = rows.filter(i => invoiceStatus(i, t) === "overdue");
  if (q.updated_since) rows = rows.filter(i => (i.updatedAt ?? "") >= q.updated_since!);

  rows = rows.slice().sort((a, b) => b.issueDate.localeCompare(a.issueDate) || b.id.localeCompare(a.id));
  const page = paginate(rows, i => i.id, q.limit, q.cursor);
  return { data: page.data.map(i => invoiceOut(i, t, account.settings)), nextCursor: page.nextCursor };
}

export async function getInvoice(ctx: Ctx, id: string) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  const inv = live(account.invoices).find(i => i.id === id);
  if (!inv) throw notFound("Invoice");
  return { invoice: invoiceOut(inv, today(ctx), account.settings) };
}

/* ---------------- invoices: writing ---------------- */

export async function createInvoiceRecord(ctx: Ctx, body: unknown) {
  requireScope(ctx, "write");
  const input = createInvoice.parse(body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    if (!live(account.clients).some(c => c.id === input.client_id)) throw notFound("Client");
    if (input.gig_id && !live(account.events).some(g => g.id === input.gig_id)) throw notFound("Gig");

    const settings = account.settings ?? {};
    const issueDate = input.issue_date ?? today(ctx);
    const dueDays = Number.isFinite(Number(settings.defaultDueDays)) ? Number(settings.defaultDueDays) : 14;
    const dueDate = input.due_date ?? addDaysLocal(issueDate, dueDays);

    // Numbering comes from the account's own counter, which is only
    // advanced when a number is actually taken from it.
    let number = input.number;
    if (!number) {
      const next = nextNumber(settings.invoicePrefix, settings.nextInvoiceNumber, "INV-");
      number = next.number;
      settings.nextInvoiceNumber = next.next;
      account.settings = settings;
    } else if (live(account.invoices).some(i => i.number === number)) {
      throw unprocessable(`Invoice ${number} already exists.`);
    }

    // Items keep their section grouping, which is how they print.
    const groups: InvoiceGroup[] = [];
    for (const item of input.items) {
      const section = item.section?.trim() || "Services";
      let group = groups.find(g => g.name === section);
      if (!group) { group = { name: section, items: [] }; groups.push(group); }
      group.items.push({
        name: item.name,
        qty: Number(item.qty) || 1,
        price: item.is_included ? 0 : Number(item.price) || 0,
        comp: !!item.is_included,
        includedInPackageId: item.included_in_package_id,
        details: (item.includes ?? []).map(d => ({ name: d.name, qty: d.qty })),
      });
    }

    // Anything off the rate card is a draft that says why.
    const reasons: string[] = [];
    if (input.discounts?.length) reasons.push(`a discount of $${input.discounts.reduce((s, d) => s + d.amount, 0).toFixed(2)} was applied`);
    const gig = input.gig_id ? live(account.events).find(g => g.id === input.gig_id) : undefined;
    if (gig?.needsApproval) reasons.push(...(gig.needsApprovalReasons ?? ["the quote behind this invoice needs approval"]));

    const needsApproval = reasons.length > 0 && input.approved_by !== "rohan";

    const invoice: Invoice = {
      id: newRecordId(),
      number,
      clientId: input.client_id,
      eventId: input.gig_id,
      // An invoice that needs approval cannot start life as "sent".
      status: needsApproval ? "draft" : (input.status ?? "draft"),
      issueDate,
      dueDate,
      taxRate: input.tax_rate ?? (Number(settings.taxRate) || 0),
      groups,
      discounts: (input.discounts ?? []).map(d => ({ name: d.name, amount: d.amount })),
      payments: [],
      notes: input.notes ?? "",
      hotelEnabled: input.hotel_clause !== false,
      hotelText: typeof settings.hotelText === "string" ? settings.hotelText : undefined,
      needsApproval,
      needsApprovalReasons: reasons,
      approvedBy: input.approved_by,
      updatedAt: toInstant(ctx.now),
    };
    account.invoices = [...(account.invoices ?? []), invoice];
    return { invoice, settings };
  });

  await audit(ctx, "create", "invoice", out.invoice.id, {
    fields: ["number", "total", "status"],
    after: { number: out.invoice.number, total: toDollars(invoiceTotalCents(out.invoice)), status: out.invoice.status },
  });
  return { invoice: invoiceOut(out.invoice, today(ctx), out.settings) };
}

export async function updateInvoiceRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "write");
  const input = updateInvoice.parse(body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const inv = live(account.invoices).find(i => i.id === id);
    if (!inv) throw notFound("Invoice");
    const before = { ...inv };

    if (input.gig_id !== undefined) {
      if (input.gig_id === null) delete inv.eventId;
      else {
        if (!live(account.events).some(g => g.id === input.gig_id)) throw notFound("Gig");
        inv.eventId = input.gig_id;
      }
    }
    if (input.issue_date !== undefined) inv.issueDate = input.issue_date;
    if (input.due_date !== undefined) inv.dueDate = input.due_date;
    if (input.notes !== undefined) inv.notes = input.notes;

    let autoPayment: Payment | undefined;
    if (input.status !== undefined && input.status !== inv.status) {
      if (input.status === "sent" && inv.needsApproval && input.approved_by !== "rohan" && !hasScope(ctx, "admin")) {
        throw unprocessable("This invoice is flagged for approval and cannot be marked sent yet.", {
          code_detail: "approval_required",
          needs_approval_reasons: inv.needsApprovalReasons ?? [],
        });
      }
      if (input.status === "paid") {
        // Marking paid records the outstanding balance as a payment, so
        // the money history stays truthful rather than a bare flag.
        const balance = invoiceBalanceCents(inv);
        if (balance > 0) {
          autoPayment = {
            id: newRecordId(),
            date: today(ctx),
            amount: toDollars(balance),
            method: input.method ?? "other",
            note: "Marked paid in full",
            recordedAt: toInstant(ctx.now),
          };
          inv.payments = [...(inv.payments ?? []), autoPayment];
        }
        inv.status = "paid";
        inv.paidDate = today(ctx);
      } else {
        inv.status = input.status;
      }
      if (input.approved_by === "rohan") { inv.needsApproval = false; inv.approvedBy = "rohan"; }
    }

    inv.updatedAt = toInstant(ctx.now);
    syncGigMoney(account, inv, ctx);
    return { inv, before, autoPayment, settings: account.settings };
  });

  await audit(ctx, "update", "invoice", id, {
    fields: changedFields(asRecord(out.before), asRecord(out.inv)),
    before: { status: out.before.status }, after: { status: out.inv.status },
  });
  if (out.before.status !== "paid" && out.inv.status === "paid") {
    emit(ctx, "invoice.paid", { type: "invoice", id }, { total: toDollars(invoiceTotalCents(out.inv)) });
  }
  return { invoice: invoiceOut(out.inv, today(ctx), out.settings) };
}

/** Keep the gig's deposit/balance milestones in step with its invoices. */
function syncGigMoney(account: { events?: import("../types").Gig[] }, inv: Invoice, ctx: Ctx) {
  if (!inv.eventId) return;
  const gig = (account.events ?? []).find(g => g.id === inv.eventId);
  if (!gig) return;
  const paid = invoicePaidCents(inv);
  const total = invoiceTotalCents(inv);
  if (paid > 0 && !gig.depositPaidAt) gig.depositPaidAt = toInstant(ctx.now);
  if (total > 0 && paid >= total) gig.balancePaidAt = toInstant(ctx.now);
  gig.updatedAt = toInstant(ctx.now);
}

export async function addPayment(ctx: Ctx, invoiceId: string, body: unknown) {
  requireScope(ctx, "write");
  const input = recordPayment.parse(body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const inv = live(account.invoices).find(i => i.id === invoiceId);
    if (!inv) throw notFound("Invoice");

    const balanceBefore = invoiceBalanceCents(inv);
    const amountCents = toCents(input.amount);
    if (amountCents > balanceBefore + 1) {
      throw unprocessable(
        `That is more than the $${toDollars(balanceBefore).toFixed(2)} still owed on ${inv.number}.`,
        { balance: toDollars(balanceBefore), attempted: input.amount },
      );
    }

    const payment: Payment = {
      id: newRecordId(),
      date: input.received_at ?? today(ctx),
      amount: input.amount,
      method: input.method,
      note: input.note ?? "",
      recordedAt: toInstant(ctx.now),
    };
    inv.payments = [...(inv.payments ?? []), payment];
    if (inv.status === "draft") inv.status = "sent";
    if (invoiceBalanceCents(inv) <= 0) { inv.status = "paid"; inv.paidDate = payment.date; }
    inv.updatedAt = toInstant(ctx.now);
    syncGigMoney(account, inv, ctx);
    return { payment, inv, settings: account.settings, cleared: invoiceBalanceCents(inv) <= 0 };
  });

  await audit(ctx, "payment", "invoice", invoiceId, {
    fields: ["amount", "method"],
    after: { amount: out.payment.amount, method: out.payment.method },
  });
  if (out.cleared) emit(ctx, "invoice.paid", { type: "invoice", id: invoiceId }, {});

  return {
    payment: {
      id: out.payment.id, date: out.payment.date, amount: out.payment.amount,
      method: out.payment.method, note: out.payment.note, recorded_at: out.payment.recordedAt,
    },
    invoice: invoiceOut(out.inv, today(ctx), out.settings),
  };
}

export async function deleteInvoice(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const inv = await ctx.store.updateAccount(ctx.uid, account => {
    const i = live(account.invoices).find(x => x.id === id);
    if (!i) throw notFound("Invoice");
    if (invoicePaidCents(i) > 0) throw unprocessable("That invoice has payments against it and cannot be deleted.");
    i.deletedAt = toInstant(ctx.now);
    i.updatedAt = i.deletedAt;
    return i;
  });
  await audit(ctx, "delete", "invoice", id, { fields: ["deletedAt"] });
  return { invoice: invoiceOut(inv, today(ctx)), deleted: true };
}

/* ---------------- contracts ---------------- */

export async function listContracts(ctx: Ctx, q: { status?: string; client_id?: string; gig_id?: string; limit: number; cursor?: string }) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  let rows = live(account.contracts);
  if (q.client_id) rows = rows.filter(c => c.clientId === q.client_id);
  if (q.gig_id) rows = rows.filter(c => c.eventId === q.gig_id);
  if (q.status) rows = rows.filter(c => contractOut(c).status === q.status);
  rows = rows.slice().sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  const page = paginate(rows, c => c.id, q.limit, q.cursor);
  return { data: page.data.map(contractOut), nextCursor: page.nextCursor };
}

export async function getContract(ctx: Ctx, id: string) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  const ct = live(account.contracts).find(c => c.id === id);
  if (!ct) throw notFound("Contract");
  return { contract: contractOut(ct) };
}

export async function createContractRecord(ctx: Ctx, body: unknown) {
  requireScope(ctx, "write");
  const input = createContract.parse(body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const gig = live(account.events).find(g => g.id === input.gig_id);
    if (!gig) throw notFound("Gig");
    const settings = account.settings ?? {};
    const rule = depositRule(settings);

    // The fee follows the money that already exists: the linked
    // invoice, then the gig's invoiced total, then the quoted fee.
    const linked = input.invoice_id
      ? live(account.invoices).find(i => i.id === input.invoice_id)
      : undefined;
    const gigInvoices = live(account.invoices).filter(i => i.eventId === gig.id);
    const feeCents = input.fee != null ? toCents(input.fee)
      : linked ? invoiceTotalCents(linked)
      : gigInvoices.length ? gigInvoices.reduce((s, i) => s + invoiceTotalCents(i), 0)
      : toCents(gig.fee === "" || gig.fee == null ? 0 : gig.fee);

    const next = nextNumber(settings.contractPrefix, settings.nextContractNumber, "AGR-");
    settings.nextContractNumber = next.next;
    account.settings = settings;

    const depType = input.deposit_type ?? rule.type;
    const depValue = input.deposit_value ?? rule.value;

    const contract: Contract = {
      id: newRecordId(),
      number: next.number,
      title: input.title ?? gig.title,
      clientId: gig.clientId,
      eventId: gig.id,
      invoiceId: input.invoice_id,
      date: today(ctx),
      sections: input.sections ?? [],
      terms: {
        fee: toDollars(feeCents),
        // depositPercent is kept for the existing app and template,
        // which read it directly; the richer rule sits beside it.
        depositPercent: depType === "percent" ? depValue : undefined,
        depositType: depType,
        depositValue: depValue,
        overtimeRate: input.overtime_rate ?? (Number(settings.overtimeRate) || 120),
        cancelDays: input.cancel_days ?? (Number(settings.cancelDays) || 7),
        cancelPercent: input.cancel_percent ?? (Number(settings.cancelPercent) || 25),
        hotelRequired: input.hotel_required ?? false,
      },
      needsApproval: !!gig.needsApproval && input.approved_by !== "rohan",
      needsApprovalReasons: gig.needsApproval ? (gig.needsApprovalReasons ?? []) : [],
      updatedAt: toInstant(ctx.now),
    };
    account.contracts = [...(account.contracts ?? []), contract];
    return { contract, depositDue: toDollars(depositCents(feeCents, { type: depType, value: depValue })), rule };
  });

  await audit(ctx, "create", "contract", out.contract.id, {
    fields: ["number", "fee"], after: { number: out.contract.number, fee: out.contract.terms?.fee },
  });
  return {
    contract: contractOut(out.contract),
    deposit_due: out.depositDue,
    deposit_rule_described: describeDeposit({ type: out.contract.terms!.depositType!, value: out.contract.terms!.depositValue! }),
  };
}

export async function updateContractRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "write");
  const input = updateContract.parse(body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const ct = live(account.contracts).find(c => c.id === id);
    if (!ct) throw notFound("Contract");
    if (ct.client?.signedAt) throw unprocessable("That contract has been signed and can no longer be changed.");
    const before = { ...ct };

    ct.terms = ct.terms ?? {};
    if (input.title !== undefined) ct.title = input.title;
    if (input.fee !== undefined) ct.terms.fee = input.fee ?? 0;
    if (input.deposit_type !== undefined) ct.terms.depositType = input.deposit_type;
    if (input.deposit_value !== undefined) ct.terms.depositValue = input.deposit_value;
    if (ct.terms.depositType === "percent") ct.terms.depositPercent = ct.terms.depositValue;
    if (input.overtime_rate !== undefined) ct.terms.overtimeRate = input.overtime_rate ?? undefined;
    if (input.cancel_days !== undefined) ct.terms.cancelDays = input.cancel_days;
    if (input.cancel_percent !== undefined) ct.terms.cancelPercent = input.cancel_percent;
    if (input.hotel_required !== undefined) ct.terms.hotelRequired = input.hotel_required;
    if (input.sections !== undefined) ct.sections = input.sections;
    if (input.approved_by === "rohan") { ct.needsApproval = false; }
    ct.updatedAt = toInstant(ctx.now);
    return { ct, before };
  });

  await audit(ctx, "update", "contract", id, { fields: changedFields(asRecord(out.before), asRecord(out.ct)) });
  return { contract: contractOut(out.ct) };
}

/* ---------------- sending ----------------
   The API cannot actually deliver email: the Gmail credential lives in
   the signed-in browser (api-audit §9.5). What these endpoints do is
   enforce the gate, mark the record as cleared for sending, log the
   communication and set the follow-up. The app performs delivery and
   reuses its existing path. */

interface SendOutcome {
  resource: string;
  id: string;
  approved: boolean;
  send_requested_at: string;
  link: string | null;
  delivery: string;
}

function assertSendAllowed(ctx: Ctx, settings: Record<string, unknown>, approvedBy: string | undefined, reasons: string[]) {
  requireScope(ctx, "send");
  const needsApproval = requireApprovalToSend(settings) || reasons.length > 0;
  if (needsApproval && approvedBy !== "rohan" && !hasScope(ctx, "admin")) {
    throw unprocessable(
      reasons.length
        ? "This cannot go to the client until Rohan approves it."
        : "Sending to a client needs Rohan's approval.",
      {
        code_detail: "approval_required",
        needs_approval_reasons: reasons,
        hint: 'send "approved_by": "rohan" once he has confirmed',
      },
    );
  }
}

export async function sendQuote(ctx: Ctx, gigId: string, body: unknown): Promise<SendOutcome & { gig: unknown }> {
  const input = sendRequest.parse(body);
  const account = await loadAccount(ctx);
  const gig = live(account.events).find(g => g.id === gigId);
  if (!gig) throw notFound("Gig");
  if (!gig.quoteLines?.length) throw unprocessable("There is no quote on that gig yet.");
  assertSendAllowed(ctx, account.settings, input.approved_by, gig.needsApprovalReasons ?? []);

  const now = toInstant(ctx.now);
  const saved = await ctx.store.updateAccount(ctx.uid, acc => {
    const g = live(acc.events).find(x => x.id === gigId)!;
    g.quoteSentAt = now;
    g.quoteStatus = "sent";
    g.lastContactAt = now;
    g.nextFollowUpAt = new Date(ctx.now.getTime() + 3 * 86400000).toISOString();
    g.needsApproval = false;
    g.updatedAt = now;
    return g;
  });

  await ctx.store.putCommunication(ctx.uid, {
    id: newRecordId(), clientId: gig.clientId, gigId,
    channel: "email", direction: "outbound",
    summary: `Quote sent for ${gig.title}`,
    occurredAt: now, actor: ctx.actor, createdAt: now,
  });
  await audit(ctx, "send", "quote", gigId, { fields: ["quoteSentAt"], after: { approved_by: input.approved_by ?? "scope" } });
  emit(ctx, "quote.sent", { type: "gig", id: gigId }, { amount: saved.quoteAmount });

  return {
    resource: "quote", id: gigId, approved: true, send_requested_at: now,
    link: null,
    delivery: "Marked ready to send. Delivery happens in the app, which holds the Gmail credential.",
    gig: saved,
  };
}

export async function sendContract(ctx: Ctx, id: string, body: unknown): Promise<SendOutcome> {
  const input = sendRequest.parse(body);
  const account = await loadAccount(ctx);
  const ct = live(account.contracts).find(c => c.id === id);
  if (!ct) throw notFound("Contract");
  if (ct.client?.signedAt) throw unprocessable("That contract is already signed.");
  assertSendAllowed(ctx, account.settings, input.approved_by, ct.needsApprovalReasons ?? []);

  const now = toInstant(ctx.now);
  const shareId = ct.share?.id ?? newShareId();
  await ctx.store.updateAccount(ctx.uid, acc => {
    const c = live(acc.contracts).find(x => x.id === id)!;
    c.sendRequestedAt = now;
    c.sendRequestedBy = ctx.actor;
    c.needsApproval = false;
    c.share = c.share ?? { id: shareId, createdAt: now };
    c.updatedAt = now;
    const g = (acc.events ?? []).find(x => x.id === c.eventId);
    if (g) {
      g.nextFollowUpAt = new Date(ctx.now.getTime() + 3 * 86400000).toISOString();
      g.updatedAt = now;
    }
  });

  await ctx.store.putCommunication(ctx.uid, {
    id: newRecordId(), clientId: ct.clientId, gigId: ct.eventId,
    channel: "email", direction: "outbound",
    summary: `Contract ${ct.number} prepared for signature`,
    occurredAt: now, actor: ctx.actor, createdAt: now,
  });
  await audit(ctx, "send", "contract", id, { fields: ["sendRequestedAt"] });
  emit(ctx, "contract.sent", { type: "contract", id }, {});

  return {
    resource: "contract", id, approved: true, send_requested_at: now,
    link: `contract.html?c=${shareId}`,
    delivery: "Marked ready to send; the signing link is live once the app publishes it.",
  };
}

export async function sendInvoice(ctx: Ctx, id: string, body: unknown): Promise<SendOutcome> {
  const input = sendRequest.parse(body);
  const account = await loadAccount(ctx);
  const inv = live(account.invoices).find(i => i.id === id);
  if (!inv) throw notFound("Invoice");
  assertSendAllowed(ctx, account.settings, input.approved_by, inv.needsApprovalReasons ?? []);

  const now = toInstant(ctx.now);
  const saved = await ctx.store.updateAccount(ctx.uid, acc => {
    const i = live(acc.invoices).find(x => x.id === id)!;
    i.sendRequestedAt = now;
    i.sendRequestedBy = ctx.actor;
    i.needsApproval = false;
    if (i.status === "draft") i.status = "sent";
    i.updatedAt = now;
    return i;
  });

  await ctx.store.putCommunication(ctx.uid, {
    id: newRecordId(), clientId: inv.clientId, gigId: inv.eventId,
    channel: "email", direction: "outbound",
    summary: `Invoice ${inv.number} prepared to send`,
    occurredAt: now, actor: ctx.actor, createdAt: now,
  });
  await audit(ctx, "send", "invoice", id, { fields: ["sendRequestedAt", "status"] });
  emit(ctx, "invoice.sent", { type: "invoice", id }, { total: toDollars(invoiceTotalCents(saved)) });

  return {
    resource: "invoice", id, approved: true, send_requested_at: now,
    link: inv.share?.id ? `quote.html?q=${inv.share.id}` : null,
    delivery: "Marked ready to send. Delivery happens in the app, which holds the Gmail credential.",
  };
}

/* ---------------- the booking bundle ----------------
   One call that prepares everything a booking needs, as drafts.
   Sending is still a separate, gated step. */

export async function prepareBookingBundle(ctx: Ctx, gigId: string) {
  requireScope(ctx, "write");
  const account = await loadAccount(ctx);
  const gig = live(account.events).find(g => g.id === gigId);
  if (!gig) throw notFound("Gig");
  const client = live(account.clients).find(c => c.id === gig.clientId);

  if (!gig.quoteLines?.length) {
    throw unprocessable("Prepare a quote on this gig first — the bundle is built from it.", { gig_id: gigId });
  }
  const tbd = gig.quoteLines.filter(l => l.pricingStatus === "tbd");
  if (tbd.length) {
    throw unprocessable(
      `These still have no price: ${tbd.map(l => l.name).join(", ")}. They need your number before anything is prepared.`,
      { code_detail: "pricing_tbd", lines: tbd.map(l => l.name) },
    );
  }

  const rule = depositRule(account.settings);
  const totalCents = gig.quoteLines.reduce((s, l) => s + toCents(l.amount), 0);
  const depCents = depositCents(totalCents, rule);

  // Deposit invoice, as a draft.
  const invoiceResult = await createInvoiceRecord(ctx, {
    client_id: gig.clientId,
    gig_id: gigId,
    status: "draft",
    notes: `Deposit to secure ${gig.date}. Balance of $${toDollars(totalCents - depCents).toFixed(2)} due before the event.`,
    items: [{
      section: "Deposit",
      name: `Deposit — ${gig.title} (${describeDeposit(rule)} of $${toDollars(totalCents).toFixed(2)})`,
      qty: 1,
      price: toDollars(depCents),
    }],
  });

  const contractResult = await createContractRecord(ctx, {
    gig_id: gigId,
    invoice_id: (invoiceResult.invoice as { id: string }).id,
    fee: toDollars(totalCents),
  });

  const checklist: string[] = [];
  if (!client?.email) checklist.push("The client has no email address on file — nothing can be sent until there is one.");
  if (gig.status !== "booked") checklist.push(`The gig is still "${gig.status}". Booking it needs Rohan's approval.`);
  checklist.push("Rohan must approve before the contract or invoice goes to the client.");

  await audit(ctx, "bundle", "gig", gigId, { fields: ["contract", "invoice"] });

  return {
    gig_id: gigId,
    quote_total: toDollars(totalCents),
    deposit_rule: { type: rule.type, value: rule.value, described: describeDeposit(rule) },
    deposit_due: toDollars(depCents),
    balance_due: toDollars(totalCents - depCents),
    contract: contractResult.contract,
    invoice: invoiceResult.invoice,
    ready_to_send: false,
    checklist,
    next_step: `POST /api/v1/gigs/${gigId}/booking-bundle/send with "approved_by": "rohan" once you have confirmed.`,
  };
}

export async function sendBookingBundle(ctx: Ctx, gigId: string, body: unknown) {
  const input = sendRequest.parse(body);
  const account = await loadAccount(ctx);
  const gig = live(account.events).find(g => g.id === gigId);
  if (!gig) throw notFound("Gig");

  const contract = live(account.contracts).filter(c => c.eventId === gigId).at(-1);
  const invoice = live(account.invoices).filter(i => i.eventId === gigId).at(-1);
  if (!contract || !invoice) throw unprocessable("There is no prepared bundle on that gig yet.");

  const contractSent = await sendContract(ctx, contract.id, input);
  const invoiceSent = await sendInvoice(ctx, invoice.id, input);

  return { gig_id: gigId, contract: contractSent, invoice: invoiceSent };
}

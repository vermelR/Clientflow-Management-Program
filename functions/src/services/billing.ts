import { conflict, notFound, unprocessable } from "../errors";
import { newRecordId, newShareId } from "../ids";
import { toCents, toDollars } from "../money";
import { paginate } from "../store";
import {
  DEFAULT_CANCEL_DAYS, DEFAULT_CANCEL_PERCENT, DEFAULT_DUE_DAYS, DEFAULT_OVERTIME_RATE,
  depositCents, depositRule, describeDeposit, feeReasons, followUpAt, invoiceBalanceCents, invoicePaidCents,
  invoiceReasons, invoiceStatus, invoiceTotalCents, nextNumber, numberSetting, packageStatus, refreshGigApproval,
} from "../domain";
import {
  contractLink, depositNote, hasContractTemplate, quoteGroups, quoteLink, resolveSections,
} from "../documents";
import {
  contractsQuery, invoicesQuery, createInvoice, updateInvoice, recordPayment, createContract, updateContract, sendRequest, type InvoiceItemInput,
} from "../schemas";
import { contractOut, gigOut, invoiceOut } from "../shape";
import { addDaysLocal, toInstant } from "../time";
import type { Account, Communication, Contract, Gig, Invoice, InvoiceGroup, Package, Payment } from "../types";
import {
  assertSendAllowed, audit, asRecord, changedFields, emit, isApproved, live, loadAccount, parseBody,
  requireScope, today, type Ctx,
} from "./context";

/* ---------------- invoices: reading ---------------- */

export async function listInvoices(ctx: Ctx, query: unknown) {
  requireScope(ctx, "read");
  const q = invoicesQuery.parse(query);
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

/** Items keep their section grouping, which is how they print. */
function groupItems(items: InvoiceItemInput[], packages: Package[]): InvoiceGroup[] {
  const groups: InvoiceGroup[] = [];
  for (const item of items) {
    const pkg = item.package_id ? packages.find(p => p.id === item.package_id) : undefined;
    if (item.package_id && !pkg) throw notFound("Package");
    const included = item.is_included ?? (pkg ? packageStatus(pkg) === "included" && item.price === undefined : false);
    const price = included ? 0 : item.price ?? (pkg && packageStatus(pkg) === "set" ? Number(pkg.price) : undefined);
    const name = item.name ?? pkg?.name ?? "Item";
    if (price === undefined) {
      throw unprocessable(`${name} has no price yet. It needs a number, or "is_included": true if it is part of a package.`, {
        code_detail: "pricing_tbd", lines: [name],
      });
    }
    const section = item.section?.trim() || "Services";
    let group = groups.find(g => g.name === section);
    if (!group) groups.push(group = { name: section, items: [] });
    group.items.push({
      name, qty: Number(item.qty) || 1, price, comp: included,
      packageId: pkg?.id, includedInPackageId: item.included_in_package_id ?? pkg?.includedInPackageId,
      details: (item.includes ?? pkg?.details ?? []).map(d => ({ name: d.name, qty: d.qty })),
    });
  }
  return groups;
}

/** Everything that would make Rohan want to see an invoice first. */
function reasonsForInvoice(account: Account, inv: Invoice): string[] {
  const gig = inv.eventId ? live(account.events).find(g => g.id === inv.eventId) : undefined;
  return [...new Set([...invoiceReasons(inv, live(account.packages)), ...(gig?.needsApproval ? gig.needsApprovalReasons ?? [] : [])])];
}

function flagInvoice(ctx: Ctx, account: Account, inv: Invoice, approvedBy?: string) {
  const reasons = reasonsForInvoice(account, inv);
  const ok = isApproved(ctx, approvedBy);
  if (ok && reasons.length) inv.approvedBy = "rohan";
  inv.needsApproval = reasons.length > 0 && !ok;
  inv.needsApprovalReasons = inv.needsApproval ? reasons : [];
}

function checkTotal(inv: Invoice) {
  if (invoiceTotalCents(inv) < 0) throw unprocessable("The discounts come to more than the invoice.");
}

const depositFor = (account: Account, inv: Invoice) =>
  toDollars(depositCents(invoiceTotalCents(inv), depositRule(account.settings ?? {})));

function takeInvoiceNumber(account: Account): string {
  const settings = account.settings ??= {};
  // The counter only moves when a number is actually taken from it.
  const next = nextNumber(settings.invoicePrefix, settings.nextInvoiceNumber, "INV-", (account.invoices ?? []).map(i => i.number));
  settings.nextInvoiceNumber = next.next;
  return next.number;
}

function gigOf(account: Account, gigId: string, clientId?: string): Gig {
  const gig = live(account.events).find(g => g.id === gigId);
  if (!gig) throw notFound("Gig");
  if (clientId && gig.clientId !== clientId) throw unprocessable("That gig belongs to a different client.");
  return gig;
}

export async function createInvoiceRecord(ctx: Ctx, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, createInvoice, body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    if (!live(account.clients).some(c => c.id === input.client_id)) throw notFound("Client");
    const gig = input.gig_id ? gigOf(account, input.gig_id, input.client_id) : undefined;
    const settings = account.settings ??= {};
    if (input.number && live(account.invoices).some(i => i.number === input.number)) {
      throw conflict(`Invoice ${input.number} already exists.`);
    }
    if (input.from_quote) assertQuotePriced(gig);

    const issueDate = input.issue_date ?? today(ctx);
    const invoice: Invoice = {
      id: newRecordId(),
      number: input.number ?? takeInvoiceNumber(account),
      clientId: input.client_id,
      eventId: input.gig_id,
      status: "draft",
      issueDate,
      dueDate: input.due_date ?? addDaysLocal(issueDate, numberSetting(settings.defaultDueDays, DEFAULT_DUE_DAYS)),
      taxRate: input.tax_rate ?? (input.from_quote ? gig!.quoteTaxRate : undefined) ?? numberSetting(settings.taxRate, 0),
      groups: input.from_quote ? quoteGroups(gig!) : groupItems(input.items!, live(account.packages)),
      discounts: input.discounts?.map(d => ({ name: d.name, amount: d.amount }))
        ?? (input.from_quote && gig!.quoteDiscount ? [{ name: "Discount", amount: gig!.quoteDiscount }] : []),
      payments: [],
      notes: input.notes ?? settings.paymentInstructions ?? "",
      hotelEnabled: input.hotel_clause !== false,
      hotelText: settings.hotelText ?? "",
      createdAt: toInstant(ctx.now),
      updatedAt: toInstant(ctx.now),
    };
    checkTotal(invoice);
    invoice.depositDue = depositFor(account, invoice);
    if (input.status === "sent") assertSendAllowed(ctx, account, input.approved_by, reasonsForInvoice(account, invoice));
    flagInvoice(ctx, account, invoice, input.approved_by);
    if (input.status === "sent") invoice.status = "sent";
    account.invoices = [...(account.invoices ?? []), invoice];
    return { invoice, settings };
  });

  await audit(ctx, "create", "invoice", out.invoice.id, {
    fields: ["number", "total", "status"],
    after: { number: out.invoice.number, total: toDollars(invoiceTotalCents(out.invoice)), status: out.invoice.status },
  });
  if (out.invoice.status === "sent") emit(ctx, "invoice.sent", { type: "invoice", id: out.invoice.id }, {});
  return { invoice: invoiceOut(out.invoice, today(ctx), out.settings) };
}

export async function updateInvoiceRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, updateInvoice, body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const inv = live(account.invoices).find(i => i.id === id);
    if (!inv) throw notFound("Invoice");
    const before = structuredClone(inv);

    if (input.gig_id === null) delete inv.eventId;
    else if (input.gig_id !== undefined) inv.eventId = gigOf(account, input.gig_id, inv.clientId).id;
    if (input.issue_date !== undefined) inv.issueDate = input.issue_date;
    if (input.due_date !== undefined) inv.dueDate = input.due_date;
    if (inv.issueDate && inv.dueDate && inv.dueDate < inv.issueDate) throw unprocessable("due_date must not be before issue_date.");
    if (input.notes !== undefined) inv.notes = input.notes;

    const repriced = input.items !== undefined || input.discounts !== undefined || input.tax_rate !== undefined;
    if (repriced) {
      if (inv.status !== "draft" || invoicePaidCents(inv) > 0 || inv.kind === "uploaded") {
        throw unprocessable("Only a draft with no payments can be repriced. Raise a new invoice instead.");
      }
      if (input.items) inv.groups = groupItems(input.items, live(account.packages));
      if (input.discounts) inv.discounts = input.discounts.map(d => ({ name: d.name, amount: d.amount }));
      if (input.tax_rate !== undefined) inv.taxRate = input.tax_rate;
      checkTotal(inv);
      inv.depositDue = depositFor(account, inv);
    }
    const reworded = repriced || input.notes !== undefined || input.issue_date !== undefined || input.due_date !== undefined;
    // A shared invoice is live on the client's screen: changing it IS
    // sending it, so it goes through the same gate.
    if (reworded && quoteLink(inv.share)) assertSendAllowed(ctx, account, input.approved_by, reasonsForInvoice(account, inv));
    if (repriced || input.approved_by) flagInvoice(ctx, account, inv, input.approved_by);

    if (input.status !== undefined && input.status !== inv.status) {
      if (input.status === "sent") {
        if (inv.status === "draft") assertSendAllowed(ctx, account, input.approved_by, inv.approvedBy ? [] : reasonsForInvoice(account, inv));
        inv.status = "sent";
      } else if (input.status === "paid") {
        // Marking paid records the outstanding balance as a payment, so
        // the money history stays truthful rather than a bare flag.
        const balance = invoiceBalanceCents(inv);
        if (balance > 0) {
          inv.payments = [...(inv.payments ?? []), {
            id: newRecordId(), date: today(ctx), amount: toDollars(balance),
            method: METHOD_LABEL[input.method ?? "other"], note: "Marked paid in full", recordedAt: toInstant(ctx.now),
          }];
        }
        inv.status = "paid";
        inv.paidDate = today(ctx);
      } else {
        if (invoicePaidCents(inv) > 0) throw unprocessable("An invoice with payments cannot go back to draft.");
        inv.status = "draft";
      }
    }

    inv.updatedAt = toInstant(ctx.now);
    syncGigMoney(account, inv.eventId, ctx);
    return { inv, before, settings: account.settings };
  });

  await audit(ctx, "update", "invoice", id, {
    fields: changedFields(asRecord(out.before), asRecord(out.inv)),
    before: { status: out.before.status, total: toDollars(invoiceTotalCents(out.before)) },
    after: { status: out.inv.status, total: toDollars(invoiceTotalCents(out.inv)) },
  });
  if (out.before.status !== "paid" && out.inv.status === "paid") {
    emit(ctx, "invoice.paid", { type: "invoice", id }, { total: toDollars(invoiceTotalCents(out.inv)) });
  }
  if (out.before.status === "draft" && out.inv.status === "sent") emit(ctx, "invoice.sent", { type: "invoice", id }, {});
  return { invoice: invoiceOut(out.inv, today(ctx), out.settings) };
}

/** Stored the way the app's own payment form writes them. */
const METHOD_LABEL = { venmo: "Venmo", zelle: "Zelle", check: "Check", cash: "Cash", card: "Credit card", other: "Other" } as const;

/** Keep a gig's deposit and balance milestones in step with its money.
    The whole gig is weighed, not one invoice: paying off a deposit
    invoice is not the same as being paid. */
function syncGigMoney(account: Account, gigId: string | undefined, ctx: Ctx) {
  const gig = gigId ? live(account.events).find(g => g.id === gigId) : undefined;
  if (!gig) return;
  const invoices = live(account.invoices).filter(i => i.eventId === gig.id);
  const paid = invoices.reduce((s, i) => s + invoicePaidCents(i), 0);
  const agreed = Math.max(toCents(gig.fee || 0), invoices.reduce((s, i) => s + invoiceTotalCents(i), 0));
  const last = invoices.flatMap(i => i.payments ?? []).map(p => p.date).sort().at(-1);
  // Midday in New York, so the date reads the same everywhere.
  const when = last ? `${last}T17:00:00.000Z` : toInstant(ctx.now);
  if (paid > 0 && paid >= toCents(gig.depositAmount ?? 0)) gig.depositPaidAt ??= when;
  if (agreed > 0 && paid >= agreed) gig.balancePaidAt ??= when;
  gig.updatedAt = toInstant(ctx.now);
}

export async function addPayment(ctx: Ctx, invoiceId: string, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, recordPayment, body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const inv = live(account.invoices).find(i => i.id === invoiceId);
    if (!inv) throw notFound("Invoice");

    const owed = invoiceBalanceCents(inv);
    if (toCents(input.amount) > owed) {
      throw unprocessable(
        `That is more than the $${toDollars(owed).toFixed(2)} still owed on ${inv.number}.`,
        { balance: toDollars(owed), attempted: input.amount },
      );
    }

    const payment: Payment = {
      id: newRecordId(),
      date: input.received_at ?? today(ctx),
      amount: input.amount,
      method: METHOD_LABEL[input.method],
      note: input.note ?? (invoicePaidCents(inv) ? "Payment" : "Deposit"),
      recordedAt: toInstant(ctx.now),
    };
    inv.payments = [...(inv.payments ?? []), payment];
    if (inv.status === "draft") inv.status = "sent";
    if (invoiceBalanceCents(inv) <= 0) { inv.status = "paid"; inv.paidDate = payment.date; }
    inv.updatedAt = toInstant(ctx.now);
    syncGigMoney(account, inv.eventId, ctx);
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

export async function restoreInvoice(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const inv = await ctx.store.updateAccount(ctx.uid, account => {
    const i = (account.invoices ?? []).find(x => x.id === id);
    if (!i) throw notFound("Invoice");
    delete i.deletedAt;
    i.updatedAt = toInstant(ctx.now);
    return i;
  });
  await audit(ctx, "restore", "invoice", id);
  return { invoice: invoiceOut(inv, today(ctx)) };
}

/* ---------------- contracts ---------------- */

export async function listContracts(ctx: Ctx, query: unknown) {
  requireScope(ctx, "read");
  const q = contractsQuery.parse(query);
  const account = await loadAccount(ctx);
  let rows = live(account.contracts);
  if (q.client_id) rows = rows.filter(c => c.clientId === q.client_id);
  if (q.gig_id) rows = rows.filter(c => c.eventId === q.gig_id);
  if (q.status) rows = rows.filter(c => contractOut(c).status === q.status);
  if (q.updated_since) rows = rows.filter(c => (c.updatedAt ?? "") >= q.updated_since!);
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

/** Everything that would make Rohan want to see a contract first. */
function contractReasons(account: Account, ct: Contract): string[] {
  const s = account.settings ?? {};
  const t = ct.terms ?? {};
  const rule = depositRule(s);
  const gig = live(account.events).find(g => g.id === ct.eventId);
  const reasons = gig?.needsApproval ? [...(gig.needsApprovalReasons ?? [])] : [];

  const fee = toCents(t.fee);
  const linked = live(account.invoices).find(i => i.id === ct.invoiceId);
  const invoices = live(account.invoices).filter(i => i.eventId && i.eventId === ct.eventId);
  const agreed = [
    linked && invoiceTotalCents(linked),
    invoices.length ? invoices.reduce((sum, i) => sum + invoiceTotalCents(i), 0) : undefined,
    gig?.quoteAmount != null ? toCents(gig.quoteAmount) : undefined,
  ];
  if (!agreed.includes(fee)) reasons.push(...feeReasons({ ...(gig ?? {} as Gig), fee: toDollars(fee) }, live(account.packages)));
  if (fee === 0) reasons.push("the contract has no fee");

  const odd = (label: string, got: unknown, want: unknown) => { if (got !== want) reasons.push(`nonstandard terms: ${label}`); };
  odd("deposit", `${t.depositType ?? "percent"}:${t.depositValue ?? t.depositPercent}`, `${rule.type}:${rule.value}`);
  odd("overtime rate", t.overtimeRate, numberSetting(s.overtimeRate, DEFAULT_OVERTIME_RATE));
  odd("free-cancellation window", t.cancelDays, numberSetting(s.cancelDays, DEFAULT_CANCEL_DAYS));
  odd("cancellation fee", t.cancelPercent, numberSetting(s.cancelPercent, DEFAULT_CANCEL_PERCENT));
  if (ct.customSections) reasons.push("the wording is not from your contract template");
  return [...new Set(reasons)];
}

function flagContract(ctx: Ctx, account: Account, ct: Contract, approvedBy?: string) {
  const reasons = contractReasons(account, ct);
  const ok = isApproved(ctx, approvedBy);
  if (ok && reasons.length) ct.approvedBy = "rohan";
  ct.needsApproval = reasons.length > 0 && !ok;
  ct.needsApprovalReasons = ct.needsApproval ? reasons : [];
}

/** Wording comes from the account's own template and is frozen on the
    record, exactly as the app does it. */
function word(account: Account, ct: Contract) {
  if (!ct.customSections) ct.sections = resolveSections(account, ct);
}

export async function createContractRecord(ctx: Ctx, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, createContract, body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const gig = gigOf(account, input.gig_id);
    const settings = account.settings ??= {};
    const rule = depositRule(settings);

    // The fee follows the money that already exists: the linked
    // invoice, then the gig's invoiced total, then the quoted fee.
    const linked = input.invoice_id ? live(account.invoices).find(i => i.id === input.invoice_id) : undefined;
    if (input.invoice_id && !linked) throw notFound("Invoice");
    if (linked && linked.clientId !== gig.clientId) throw unprocessable("That invoice belongs to a different client.");
    const gigInvoices = live(account.invoices).filter(i => i.eventId === gig.id);
    const feeCents = input.fee != null ? toCents(input.fee)
      : linked ? invoiceTotalCents(linked)
      : gigInvoices.length ? gigInvoices.reduce((s, i) => s + invoiceTotalCents(i), 0)
      : toCents(gig.fee || 0);

    const next = nextNumber(settings.contractPrefix, settings.nextContractNumber, "AGR-", (account.contracts ?? []).map(c => c.number));
    settings.nextContractNumber = next.next;

    const depType = input.deposit_type ?? rule.type;
    const depValue = input.deposit_value ?? rule.value;
    const contract: Contract = {
      id: newRecordId(),
      createdAt: today(ctx),
      number: next.number,
      title: input.title ?? (settings.contractTemplate?.title || "Agreement"),
      clientId: gig.clientId,
      eventId: gig.id,
      invoiceId: input.invoice_id,
      date: today(ctx),
      status: "draft",
      customSections: input.sections ? true : undefined,
      sections: input.sections ?? [],
      terms: {
        fee: toDollars(feeCents),
        // depositPercent is what the app and older templates read; the
        // richer rule sits beside it.
        depositPercent: depType === "percent" ? depValue : undefined,
        depositType: depType,
        depositValue: depValue,
        overtimeRate: input.overtime_rate ?? numberSetting(settings.overtimeRate, DEFAULT_OVERTIME_RATE),
        cancelDays: input.cancel_days ?? numberSetting(settings.cancelDays, DEFAULT_CANCEL_DAYS),
        cancelPercent: input.cancel_percent ?? numberSetting(settings.cancelPercent, DEFAULT_CANCEL_PERCENT),
        hotelRequired: input.hotel_required ?? settings.hotelRequired === true,
      },
      updatedAt: toInstant(ctx.now),
    };
    word(account, contract);
    flagContract(ctx, account, contract, input.approved_by);
    account.contracts = [...(account.contracts ?? []), contract];
    return { contract, worded: contract.sections!.length > 0 };
  });

  await audit(ctx, "create", "contract", out.contract.id, {
    fields: ["number", "fee"], after: { number: out.contract.number, fee: out.contract.terms?.fee },
  });
  return { ...contractSummary(out.contract), ...(out.worded ? {} : { warning: NO_WORDING }) };
}

const NO_WORDING = "This account has no contract template yet, so the contract has no wording and cannot be sent. Set one up in the app under Settings → Contract template.";

function contractSummary(ct: Contract) {
  const rule = { type: ct.terms!.depositType ?? "percent", value: ct.terms!.depositValue ?? ct.terms!.depositPercent ?? 0 };
  return {
    contract: contractOut(ct),
    deposit_due: toDollars(depositCents(toCents(ct.terms!.fee), rule)),
    deposit_rule_described: describeDeposit(rule),
  };
}

export async function updateContractRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "write");
  const input = parseBody(ctx, updateContract, body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const ct = live(account.contracts).find(c => c.id === id);
    if (!ct) throw notFound("Contract");
    if (ct.client?.signedAt) throw unprocessable("That contract has been signed and can no longer be changed.");
    if (ct.status === "void") throw unprocessable("That contract is void.");
    const before = structuredClone(ct);

    const t = ct.terms ??= {};
    if (input.title !== undefined) ct.title = input.title;
    if (input.invoice_id !== undefined) {
      const inv = live(account.invoices).find(i => i.id === input.invoice_id);
      if (!inv) throw notFound("Invoice");
      if (inv.clientId !== ct.clientId) throw unprocessable("That invoice belongs to a different client.");
      ct.invoiceId = inv.id;
    }
    if (input.fee != null) t.fee = input.fee;
    if (input.deposit_type !== undefined || input.deposit_value !== undefined) {
      t.depositType = input.deposit_type ?? t.depositType ?? "percent";
      t.depositValue = input.deposit_value ?? t.depositValue ?? t.depositPercent ?? 0;
      if (t.depositType === "percent") {
        if (t.depositValue > 100) throw unprocessable("A percentage deposit cannot be more than 100.");
        t.depositPercent = t.depositValue;
      } else delete t.depositPercent;
    }
    if (input.overtime_rate != null) t.overtimeRate = input.overtime_rate;
    if (input.cancel_days !== undefined) t.cancelDays = input.cancel_days;
    if (input.cancel_percent !== undefined) t.cancelPercent = input.cancel_percent;
    if (input.hotel_required !== undefined) t.hotelRequired = input.hotel_required;
    if (input.sections !== undefined) { ct.sections = input.sections; ct.customSections = true; }

    // Re-word from the template only when something it prints moved.
    if (changedFields(asRecord(before), asRecord(ct)).some(f => f === "terms" || f === "invoiceId") && hasContractTemplate(account.settings ?? {})) {
      word(account, ct);
    }
    const changed = changedFields(asRecord(before), asRecord(ct)).length > 0;
    if (changed && ct.dj) {
      // Rohan signed the old wording, not this one.
      throw unprocessable("You have already signed that contract. Void it in the app and draw up a new one.");
    }
    if (changed && contractLink(ct.share)) assertSendAllowed(ctx, account, input.approved_by, contractReasons(account, ct));
    flagContract(ctx, account, ct, input.approved_by);
    ct.updatedAt = toInstant(ctx.now);
    return { ct, before };
  });

  await audit(ctx, "update", "contract", id, { fields: changedFields(asRecord(out.before), asRecord(out.ct)) });
  return { contract: contractOut(out.ct) };
}

/* ---------------- sending ----------------
   Sending publishes the client's live page — the same document the app
   publishes — and hands back its link. What the API cannot do is email
   it: the Gmail credential exists only in Rohan's signed-in browser
   (api-audit §9.5). Every response says so rather than implying mail
   went out. */

const DELIVERY = "The link is live. No email was sent: pass the link on, or email it from the app.";

const outcome = (resource: string, id: string, at: string, link: string | null) => ({
  resource, id, approved: true, sent_at: at, send_requested_at: at, link, email_sent: false, delivery: DELIVERY,
});

const logSend = (ctx: Ctx, at: string, clientId: string, gigId: string | undefined, channel: Communication["channel"], summary: string) =>
  ctx.store.putCommunication(ctx.uid, {
    id: newRecordId(), clientId, gigId, channel, direction: "outbound", summary, occurredAt: at, actor: ctx.actor, createdAt: at,
  });

/** Sending counts as contact, and starts the clock on the next nudge. */
function touchGig(ctx: Ctx, account: Account, gigId: string | undefined) {
  const gig = gigId ? live(account.events).find(g => g.id === gigId) : undefined;
  if (!gig) return;
  gig.lastContactAt = toInstant(ctx.now);
  gig.nextFollowUpAt = followUpAt(account.settings ?? {}, ctx.now);
  gig.updatedAt = toInstant(ctx.now);
}

const openShare = (ctx: Ctx, share: { id: string; revokedAt?: string } | undefined) =>
  (share?.id && !share.revokedAt ? share as Invoice["share"] : { id: newShareId(), createdAt: toInstant(ctx.now) });

function assertQuotePriced(gig: Gig | undefined): asserts gig is Gig {
  if (!gig?.quoteLines?.length) throw unprocessable("There is no quote on that gig yet.", { gig_id: gig?.id });
  const tbd = gig.quoteLines.filter(l => l.pricingStatus === "tbd").map(l => l.name);
  if (tbd.length) {
    // Not even approval gets past this: there is no number to approve.
    throw unprocessable(`These still have no price: ${tbd.join(", ")}. They need your number first.`, { code_detail: "pricing_tbd", lines: tbd });
  }
}

export async function sendQuote(ctx: Ctx, gigId: string, body: unknown) {
  requireScope(ctx, "send");
  const input = parseBody(ctx, sendRequest, body);
  const at = toInstant(ctx.now);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const gig = gigOf(account, gigId);
    assertQuotePriced(gig);
    assertSendAllowed(ctx, account, input.approved_by, gig.needsApprovalReasons ?? []);
    gig.quoteSentAt = at;
    gig.quoteStatus = "sent";
    gig.quoteShare = gig.quoteShare ? { id: gig.quoteShare.id, createdAt: gig.quoteShare.createdAt } : { id: newShareId(), createdAt: at };
    if (isApproved(ctx, input.approved_by)) approveGigPrice(gig, live(account.packages));
    touchGig(ctx, account, gigId);
    return { gig, account };
  });

  await logSend(ctx, at, out.gig.clientId, gigId, input.channel, `Quote sent for ${out.gig.title}`);
  await audit(ctx, "send", "quote", gigId, { fields: ["quoteSentAt"], after: { approved_by: input.approved_by ?? "rate card" } });
  emit(ctx, "quote.sent", { type: "gig", id: gigId }, { amount: out.gig.quoteAmount });
  return { ...outcome("quote", gigId, at, quoteLink(out.gig.quoteShare)), gig: gigOut(out.gig, out.account, today(ctx)) };
}

/** Rohan has seen the price and said yes to it. */
export function approveGigPrice(gig: Gig, packages: Package[]) {
  gig.quoteReasons = [];
  if (gig.fee !== "" && gig.fee != null) gig.approvedFee = Number(gig.fee);
  refreshGigApproval(gig, packages);
}

export async function sendContract(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "send");
  const input = parseBody(ctx, sendRequest, body);
  const at = toInstant(ctx.now);

  const ct = await ctx.store.updateAccount(ctx.uid, account => {
    const c = live(account.contracts).find(x => x.id === id);
    if (!c) throw notFound("Contract");
    if (c.client?.signedAt) throw unprocessable("That contract is already signed.");
    if (c.status === "void") throw unprocessable("That contract is void.");
    if (!c.sections?.some(s => s.body.trim())) throw unprocessable(NO_WORDING, { code_detail: "no_contract_wording" });
    assertSendAllowed(ctx, account, input.approved_by, c.approvedBy ? [] : contractReasons(account, c));
    c.share = openShare(ctx, c.share);
    c.sentAt ??= at;
    c.sendRequestedAt = at;
    c.sendRequestedBy = ctx.actor;
    c.needsApproval = false;
    c.needsApprovalReasons = [];
    c.updatedAt = at;
    touchGig(ctx, account, c.eventId);
    return c;
  });

  await logSend(ctx, at, ct.clientId, ct.eventId, input.channel, `Contract ${ct.number} sent for signature`);
  await audit(ctx, "send", "contract", id, { fields: ["sentAt", "share"], after: { approved_by: input.approved_by ?? "rate card" } });
  emit(ctx, "contract.sent", { type: "contract", id }, {});
  const link = contractLink(ct.share);
  return { ...outcome("contract", id, at, link), signing_link: link, signed_by_dj: !!ct.dj?.signedAt };
}

export async function sendInvoice(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "send");
  const input = parseBody(ctx, sendRequest, body);
  const at = toInstant(ctx.now);

  const inv = await ctx.store.updateAccount(ctx.uid, account => {
    const i = live(account.invoices).find(x => x.id === id);
    if (!i) throw notFound("Invoice");
    assertSendAllowed(ctx, account, input.approved_by, i.approvedBy ? [] : reasonsForInvoice(account, i));
    i.share = openShare(ctx, i.share);
    i.sendRequestedAt = at;
    i.sendRequestedBy = ctx.actor;
    i.needsApproval = false;
    i.needsApprovalReasons = [];
    if (i.status === "draft") i.status = "sent";
    i.updatedAt = at;
    touchGig(ctx, account, i.eventId);
    return i;
  });

  await logSend(ctx, at, inv.clientId, inv.eventId, input.channel, `Invoice ${inv.number} sent`);
  await audit(ctx, "send", "invoice", id, { fields: ["share", "status"], after: { approved_by: input.approved_by ?? "rate card" } });
  emit(ctx, "invoice.sent", { type: "invoice", id }, { total: toDollars(invoiceTotalCents(inv)) });
  return outcome("invoice", id, at, quoteLink(inv.share));
}

/* ---------------- the booking bundle ----------------
   One call that prepares everything a booking needs, as drafts. The
   invoice carries the whole quote, included items and all, with the
   deposit stated on it: that is how this app does deposits (a first
   payment against one invoice), and it is what keeps the gig's total
   and the dashboard right. */

function bundleOf(account: Account, gigId: string) {
  return {
    contract: live(account.contracts).filter(c => c.bundleGigId === gigId && c.status !== "void").at(-1),
    invoice: live(account.invoices).filter(i => i.bundleGigId === gigId).at(-1),
  };
}

export async function prepareBookingBundle(ctx: Ctx, gigId: string) {
  requireScope(ctx, "write");
  const account = await loadAccount(ctx);
  const gig = gigOf(account, gigId);
  assertQuotePriced(gig);
  if (gig.status === "cancelled" || gig.status === "completed") throw unprocessable(`That gig is ${gig.status}.`);

  const existing = bundleOf(account, gigId);
  if (existing.contract?.sentAt || (existing.invoice && (existing.invoice.status !== "draft" || quoteLink(existing.invoice.share)))) {
    throw conflict("A booking bundle for this gig has already gone out.", {
      existing_contract_id: existing.contract?.id ?? null, existing_invoice_id: existing.invoice?.id ?? null,
    });
  }

  const total = gig.quoteAmount ?? 0;
  const deposit = gig.depositAmount ?? 0;
  const notes = [depositNote(account.settings ?? {}, deposit, total), account.settings?.paymentInstructions].filter(Boolean).join("\n\n");

  // Asked twice, the same two drafts are brought up to date: the numbers
  // on them are not burned again.
  let invoiceId = existing.invoice?.id;
  if (!invoiceId) {
    const made = await createInvoiceRecord(ctx, { client_id: gig.clientId, gig_id: gigId, from_quote: true, notes });
    invoiceId = made.invoice.id;
  }
  let contractId = existing.contract?.id;
  if (!contractId) contractId = (await createContractRecord(ctx, { gig_id: gigId, invoice_id: invoiceId, fee: total })).contract.id;

  const out = await ctx.store.updateAccount(ctx.uid, acc => {
    const g = gigOf(acc, gigId);
    const inv = live(acc.invoices).find(i => i.id === invoiceId)!;
    const ct = live(acc.contracts).find(c => c.id === contractId)!;
    inv.bundleGigId = ct.bundleGigId = gigId;
    if (existing.invoice) {
      inv.groups = quoteGroups(g);
      inv.taxRate = g.quoteTaxRate ?? 0;
      inv.discounts = g.quoteDiscount ? [{ name: "Discount", amount: g.quoteDiscount }] : [];
      inv.notes = notes;
      delete inv.approvedBy;
      flagInvoice(ctx, acc, inv);
    }
    inv.depositDue = deposit;
    if (existing.contract && !ct.dj) {
      ct.terms = { ...ct.terms, fee: total };
      delete ct.approvedBy;
      word(acc, ct);
      flagContract(ctx, acc, ct);
    } else if (existing.contract && toCents(ct.terms?.fee) !== toCents(total)) {
      throw conflict("You have already signed the contract for the earlier price. Void it in the app first.", { existing_contract_id: ct.id });
    }
    inv.updatedAt = ct.updatedAt = toInstant(ctx.now);
    return { inv, ct, settings: acc.settings ?? {}, client: live(acc.clients).find(c => c.id === g.clientId) };
  });

  const checklist: string[] = [];
  if (!out.client?.email) checklist.push("The client has no email address on file. Ask for it first; the contract and invoice go there.");
  if (!out.ct.sections?.length) checklist.push(NO_WORDING);
  if (!out.ct.dj) checklist.push("You have not signed the contract yet. Sign it in the app.");
  for (const r of new Set([...(out.inv.needsApprovalReasons ?? []), ...(out.ct.needsApprovalReasons ?? [])])) checklist.push(`Needs your yes: ${r}.`);
  if (gig.status !== "booked") checklist.push(`The gig is still "${gig.status}". Booking it needs Rohan's approval.`);
  checklist.push("Rohan must approve before the contract or invoice goes to the client.");

  await audit(ctx, "bundle", "gig", gigId, { fields: ["contract", "invoice"] });
  const rule = depositRule(out.settings);
  return {
    gig_id: gigId,
    refreshed: !!(existing.contract || existing.invoice),
    quote_total: total,
    deposit_rule: { type: rule.type, value: rule.value, described: describeDeposit(rule) },
    deposit_due: deposit,
    balance_due: toDollars(toCents(total) - toCents(deposit)),
    contract: contractOut(out.ct),
    invoice: invoiceOut(out.inv, today(ctx), out.settings),
    ready_to_send: false,
    checklist,
    next_step: `POST /api/v1/gigs/${gigId}/booking-bundle/send with "approved_by": "rohan" once he has confirmed.`,
  };
}

export async function sendBookingBundle(ctx: Ctx, gigId: string, body: unknown) {
  requireScope(ctx, "send");
  const account = await loadAccount(ctx);
  gigOf(account, gigId);
  const { contract, invoice } = bundleOf(account, gigId);
  if (!contract || !invoice) throw unprocessable("There is no prepared bundle on that gig yet.");
  // Both go or neither does: the request commits as one.
  return {
    gig_id: gigId,
    contract: await sendContract(ctx, contract.id, body),
    invoice: await sendInvoice(ctx, invoice.id, body),
  };
}

/* Storage is camelCase, because that is what the web app writes.
   The API is snake_case, because that is what the brief asks for and
   what reads naturally from an agent. The translation lives here and
   nowhere else. */

import {
  depositRule, gigDays, isIncludedItem, packageStatus, invoiceBalanceCents, invoicePaidCents, invoiceStatus,
  invoiceSubtotalCents, invoiceTaxCents, invoiceTotalCents, itemAmountCents,
  depositCents,
} from "./domain";
import { toCents, toDollars } from "./money";
import { contractLink, quoteLink } from "./documents";
import type { LocalDate } from "./time";
import type {
  Account, Client, Communication, Contract, Gig, Invoice, InvoiceItem, Package, QuoteLine,
} from "./types";

const money = (cents: number) => toDollars(cents);

export function clientOut(c: Client) {
  return {
    id: c.id,
    name: c.name ?? "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    company: c.company ?? "",
    notes: c.notes ?? "",
    source: c.source ?? "",
    planner_name: c.plannerName ?? "",
    planner_email: c.plannerEmail ?? "",
    lead_source: c.leadSource ?? null,
    referrer_name: c.referrerName ?? "",
    channel_handle: c.channelHandle ?? "",
    preferred_contact: c.preferredContact ?? "email",
    last_contact_at: c.lastContactAt ?? null,
    next_follow_up_at: c.nextFollowUpAt ?? null,
    has_email: !!c.email,
    has_phone: !!c.phone,
    created_at: c.createdAt ?? null,
    updated_at: c.updatedAt ?? null,
    deleted_at: c.deletedAt ?? null,
  };
}

export function gigOut(g: Gig, account?: Account, today?: LocalDate) {
  const invoices = account ? (account.invoices ?? []).filter(i => i.eventId === g.id && !i.deletedAt) : [];
  const invoicedCents = invoices.reduce((sum, i) => sum + invoiceTotalCents(i), 0);
  const paidCents = invoices.reduce((sum, i) => sum + invoicePaidCents(i), 0);
  const expensesCents = (g.expenses ?? []).reduce((sum, e) => sum + toCents(e.amount), 0);
  const quotedCents = g.fee === "" || g.fee == null ? 0 : toCents(g.fee);
  const revenueCents = invoices.length ? invoicedCents : quotedCents;

  return {
    id: g.id,
    client_id: g.clientId,
    title: g.title ?? "",
    type: g.type ?? "",
    status: g.status,
    date: g.date,
    // True when nobody has given a date yet and `date` is a placeholder.
    date_tbd: !!g.dateTbd,
    end_date: g.endDate ?? null,
    start_time: g.startTime ?? null,
    end_time: g.endTime ?? null,
    days: gigDays(g),
    venue: g.venue ?? "",
    address: g.address ?? "",
    guest_count: g.guestCount ?? "",
    needs: g.needs ?? "",
    notes: g.notes ?? "",
    schedule: (g.schedule ?? []).map(r => ({
      id: r.id, date: r.date, name: r.name,
      start_time: r.startTime ?? null, end_time: r.endTime ?? null, venue: r.venue ?? null,
    })),
    expenses: (g.expenses ?? []).map(e => ({ id: e.id, category: e.category, name: e.name, amount: e.amount })),
    // money
    quoted_fee: g.fee === "" || g.fee == null ? null : Number(g.fee),
    quote_amount: g.quoteAmount ?? null,
    invoiced_total: money(invoicedCents),
    paid_total: money(paidCents),
    revenue: money(revenueCents),
    expenses_total: money(expensesCents),
    profit: money(revenueCents - expensesCents),
    deposit_amount: g.depositAmount ?? null,
    deposit_paid_at: g.depositPaidAt ?? null,
    balance_paid_at: g.balancePaidAt ?? null,
    balance_due_at: g.balanceDueAt ?? null,
    // pipeline
    inquiry_received_at: g.inquiryReceivedAt ?? null,
    lead_source: g.leadSource ?? null,
    referrer_name: g.referrerName ?? "",
    channel_handle: g.channelHandle ?? "",
    quote_sent_at: g.quoteSentAt ?? null,
    quote_status: g.quoteStatus ?? "none",
    quote_lines: (g.quoteLines ?? []).map(quoteLineOut),
    quote_discount: g.quoteDiscount ?? 0,
    quote_link: quoteLink(g.quoteShare),
    hold_expires_at: g.holdExpiresAt ?? null,
    decision_deadline: g.decisionDeadline ?? null,
    last_contact_at: g.lastContactAt ?? null,
    next_follow_up_at: g.nextFollowUpAt ?? null,
    travel_miles: g.travelMiles ?? null,
    travel_fee: g.travelFee ?? null,
    load_in_at: g.loadInAt ?? null,
    load_in_contact: g.loadInContact ?? "",
    setup_at: g.setupAt ?? null,
    needs_approval: !!g.needsApproval,
    needs_approval_reasons: g.needsApprovalReasons ?? [],
    approved_by: g.approvedBy ?? null,
    invoice_ids: invoices.map(i => i.id),
    created_at: g.createdAt ?? g.inquiryReceivedAt ?? null,
    updated_at: g.updatedAt ?? null,
    deleted_at: g.deletedAt ?? null,
    ...(today ? { is_upcoming: (g.endDate && g.endDate > g.date ? g.endDate : g.date) >= today } : {}),
  };
}

export const quoteLineOut = (l: QuoteLine) => ({
  package_id: l.packageId ?? null,
  name: l.name,
  qty: l.qty,
  unit_price: l.isIncluded ? null : l.unitPrice,
  amount: l.amount,
  is_included: l.isIncluded,
  included_in_package_id: l.includedInPackageId ?? null,
  pricing_status: l.pricingStatus,
  display_price: l.isIncluded ? "Included" : l.pricingStatus === "tbd" ? "TBD" : undefined,
});

export function itemOut(it: InvoiceItem) {
  const included = isIncludedItem(it);
  return {
    package_id: it.packageId ?? null,
    name: it.name ?? "",
    qty: Number(it.qty) || 1,
    // An included item is shown as included, never as $0 — see api-audit §5.
    is_included: included,
    unit_price: included ? null : Number(it.price) || 0,
    amount: money(itemAmountCents(it)),
    display_price: included ? "Included" : undefined,
    display_amount: included ? "Included" : undefined,
    included_in_package_id: it.includedInPackageId ?? null,
    includes: (it.details ?? []).map(d => ({ name: d.name, qty: Number(d.qty) || 1 })),
  };
}

export function invoiceOut(inv: Invoice, today: LocalDate, settings = {}) {
  const totalCents = invoiceTotalCents(inv);
  const rule = depositRule(settings);
  return {
    id: inv.id,
    number: inv.number,
    client_id: inv.clientId,
    gig_id: inv.eventId ?? null,
    status: invoiceStatus(inv, today),
    stored_status: inv.status,
    issue_date: inv.issueDate,
    due_date: inv.dueDate,
    tax_rate: Number(inv.taxRate) || 0,
    subtotal: money(invoiceSubtotalCents(inv)),
    tax: money(invoiceTaxCents(inv)),
    discount_total: money((inv.discounts ?? []).reduce((s, d) => s + Math.abs(toCents(d.amount)), 0)),
    total: money(totalCents),
    paid: money(invoicePaidCents(inv)),
    balance: money(invoiceBalanceCents(inv)),
    // What was agreed when it was raised. Older invoices never recorded
    // one, so theirs is worked out only while they are still drafts.
    deposit_due: inv.depositDue ?? (inv.status === "draft" ? money(depositCents(totalCents, rule)) : null),
    groups: (inv.groups ?? []).map(g => ({ name: g.name, items: (g.items ?? []).map(itemOut) })),
    items: (inv.groups ?? []).flatMap(g => (g.items ?? []).map(it => ({ section: g.name, ...itemOut(it) }))),
    discounts: (inv.discounts ?? []).map(d => ({ name: d.name, amount: Number(d.amount) || 0 })),
    payments: (inv.payments ?? []).map(p => ({
      id: p.id, date: p.date, amount: Number(p.amount) || 0,
      method: p.method ?? "", note: p.note ?? "", recorded_at: p.recordedAt ?? null,
    })),
    notes: inv.notes ?? "",
    is_uploaded_pdf: inv.kind === "uploaded",
    link: quoteLink(inv.share),
    send_requested_at: inv.sendRequestedAt ?? null,
    needs_approval: !!inv.needsApproval,
    needs_approval_reasons: inv.needsApprovalReasons ?? [],
    created_at: inv.createdAt ?? inv.issueDate ?? null,
    updated_at: inv.updatedAt ?? null,
    deleted_at: inv.deletedAt ?? null,
  };
}

export function contractOut(ct: Contract) {
  const signedByClient = !!ct.client?.signedAt;
  const signedByDj = !!ct.dj?.signedAt;
  return {
    id: ct.id,
    number: ct.number,
    title: ct.title ?? "",
    client_id: ct.clientId,
    gig_id: ct.eventId ?? null,
    invoice_id: ct.invoiceId ?? null,
    date: ct.date,
    status: ct.status === "void" ? "void"
      : signedByClient ? "signed"
      : ct.sentAt ? "sent" : "draft",
    signed_by_dj: signedByDj,
    signed_by_client: signedByClient,
    dj_signed_at: ct.dj?.signedAt ?? null,
    client_signed_at: ct.client?.signedAt ?? null,
    sent_at: ct.sentAt ?? null,
    send_requested_at: ct.sendRequestedAt ?? null,
    terms: {
      fee: ct.terms?.fee ?? null,
      deposit_percent: ct.terms?.depositPercent ?? null,
      deposit_type: ct.terms?.depositType ?? null,
      deposit_value: ct.terms?.depositValue ?? null,
      overtime_rate: ct.terms?.overtimeRate ?? null,
      cancel_days: ct.terms?.cancelDays ?? null,
      cancel_percent: ct.terms?.cancelPercent ?? null,
      hotel_required: !!ct.terms?.hotelRequired,
    },
    sections: (ct.sections ?? []).map(s => ({ heading: s.heading, body: s.body })),
    link: contractLink(ct.share),
    needs_approval: !!ct.needsApproval,
    needs_approval_reasons: ct.needsApprovalReasons ?? [],
    created_at: ct.createdAt ?? ct.date ?? null,
    updated_at: ct.updatedAt ?? null,
    deleted_at: ct.deletedAt ?? null,
  };
}

export function packageOut(p: Package) {
  const priced = !(p.price === "" || p.price == null);
  const status = packageStatus(p);
  return {
    id: p.id,
    name: p.name ?? "",
    description: p.description ?? "",
    qty: Number(p.qty) || 1,
    price: status === "set" && priced ? Number(p.price) : null,
    pricing_status: status,
    display_price: status === "included" ? "Included" : status === "tbd" ? "TBD" : undefined,
    is_included: status === "included",
    included_in_package_id: p.includedInPackageId ?? null,
    standalone_price: p.standalonePrice ?? null,
    event_types: p.eventTypes ?? [],
    active: p.active !== false,
    sort_order: Number(p.sortOrder) || 0,
    includes: (p.details ?? []).map(d => ({ name: d.name, qty: Number(d.qty) || 1 })),
    created_at: p.createdAt ?? null,
    updated_at: p.updatedAt ?? null,
    deleted_at: p.deletedAt ?? null,
  };
}

export function communicationOut(c: Communication) {
  return {
    id: c.id,
    client_id: c.clientId,
    gig_id: c.gigId ?? null,
    channel: c.channel,
    direction: c.direction,
    summary: c.summary,
    body: c.body ?? "",
    occurred_at: c.occurredAt,
    actor: c.actor,
    external_ref: c.externalRef ?? null,
    created_at: c.createdAt,
    updated_at: c.createdAt,
  };
}

export function attentionOut(item: {
  kind: string; severity: string; resource: { type: string; id: string };
  clientId?: string; clientName?: string; gigId?: string; title: string;
  detail: string; dueAt?: string; ageDays?: number | null; suggestedAction: string;
}) {
  return {
    kind: item.kind,
    severity: item.severity,
    resource_type: item.resource.type,
    resource_id: item.resource.id,
    client_id: item.clientId ?? null,
    client_name: item.clientName ?? null,
    gig_id: item.gigId ?? null,
    title: item.title,
    detail: item.detail,
    due_at: item.dueAt ?? null,
    age_days: item.ageDays ?? null,
    suggested_action: item.suggestedAction,
  };
}

export function dashboardOut(d: ReturnType<typeof import("./domain").computeDashboard>) {
  return {
    year: d.year,
    counts: d.counts,
    money: {
      collected_this_year: money(d.money.collectedThisYearCents),
      expenses_this_year: money(d.money.expensesThisYearCents),
      kept_this_year: money(d.money.keptThisYearCents),
      outstanding: money(d.money.outstandingCents),
      invoiced_this_year: money(d.money.invoicedThisYearCents),
    },
    invoices: d.invoices,
    needs_attention: d.needsAttention,
  };
}

/* Pure business rules. No I/O, no Firebase, no clock of its own —
   every function here takes what it needs and returns a value, which
   is why these are the parts that are actually worth unit-testing. */

import { addCents, percentOfCents, toCents, toDollars } from "./money";
import { addDaysLocal, ageInDays, daysBetweenLocal, localParts, minutesOfDay, type Instant, type LocalDate } from "./time";
import type {
  Account, Contract, DepositRule, DerivedInvoiceStatus, Gig, GigStatus,
  Invoice, InvoiceItem, Package, PricingStatus, QuoteLine, Settings,
} from "./types";

/* ---------------- Settings defaults ----------------
   Read through these rather than touching `settings` directly, so a
   field the owner has never set still behaves predictably. */

export const DEFAULT_DEPOSIT: DepositRule = { type: "percent", value: 25 };
export const DEFAULT_FOLLOW_UP_DAYS = [3, 7, 14];
export const DEFAULT_STALE_INQUIRY_DAYS = 7;
export const DEFAULT_HOLD_DURATION_DAYS = 10;

export function depositRule(settings: Settings): DepositRule {
  const d = settings.deposit;
  if (d && (d.type === "percent" || d.type === "flat") && Number.isFinite(Number(d.value))) {
    return { type: d.type, value: Number(d.value) };
  }
  return DEFAULT_DEPOSIT;
}

export const followUpDays = (s: Settings): number[] =>
  Array.isArray(s.followUpCadence?.inquiryDays) && s.followUpCadence!.inquiryDays.length
    ? s.followUpCadence!.inquiryDays : DEFAULT_FOLLOW_UP_DAYS;

export const staleInquiryDays = (s: Settings): number =>
  Number.isFinite(Number(s.staleInquiryDays)) ? Number(s.staleInquiryDays) : DEFAULT_STALE_INQUIRY_DAYS;

export const holdDurationDays = (s: Settings): number =>
  Number.isFinite(Number(s.holdDurationDays)) ? Number(s.holdDurationDays) : DEFAULT_HOLD_DURATION_DAYS;

/** Defaults to true: nothing goes to a client unless Rohan said so. */
export const requireApprovalToSend = (s: Settings): boolean => s.requireApprovalToSend !== false;

/** A stored number, or the default when it was never set. Zero is an
    answer ("no cancellation fee"), not a missing value. */
export function numberSetting(value: unknown, fallback: number): number {
  return value === undefined || value === null || value === "" || !Number.isFinite(Number(value)) ? fallback : Number(value);
}
export const DEFAULT_OVERTIME_RATE = 120;
export const DEFAULT_CANCEL_DAYS = 7;
export const DEFAULT_CANCEL_PERCENT = 25;
export const DEFAULT_DUE_DAYS = 14;

/* ---------------- Invoice maths ----------------
   Mirrors app.js exactly, but in cents. */

/** Shown as "Included", never as $0. A line at $0 is a comped part of the
    package: that is how Rohan writes them. */
export const isIncludedItem = (item: InvoiceItem): boolean => !!item.comp || toCents(item.price) === 0;

export function itemAmountCents(item: InvoiceItem): number {
  if (item.comp) return 0;
  return Math.round(toCents(item.price) * (Number(item.qty) || 1));
}

export function invoiceSubtotalCents(inv: Invoice): number {
  if (inv.kind === "uploaded") return toCents(inv.manualTotal);
  return addCents(...(inv.groups ?? []).flatMap(g => (g.items ?? []).map(itemAmountCents)));
}

export function invoiceTaxCents(inv: Invoice): number {
  if (inv.kind === "uploaded") return 0;
  return percentOfCents(invoiceSubtotalCents(inv), Number(inv.taxRate) || 0);
}

export function invoiceDiscountCents(inv: Invoice): number {
  if (inv.kind === "uploaded") return 0;
  return addCents(...(inv.discounts ?? []).map(d => Math.abs(toCents(d.amount))));
}

export function invoiceTotalCents(inv: Invoice): number {
  return invoiceSubtotalCents(inv) + invoiceTaxCents(inv) - invoiceDiscountCents(inv);
}

export function invoicePaidCents(inv: Invoice): number {
  return addCents(...(inv.payments ?? []).map(p => toCents(p.amount)));
}

export function invoiceBalanceCents(inv: Invoice): number {
  return invoiceTotalCents(inv) - invoicePaidCents(inv);
}

/** The status a client would see. `partial` and `overdue` are never stored. */
export function invoiceStatus(inv: Invoice, today: LocalDate): DerivedInvoiceStatus {
  if (invoiceBalanceCents(inv) <= 0 && invoicePaidCents(inv) > 0) return "paid";
  if (inv.status === "draft") return "draft";
  if (inv.dueDate && inv.dueDate < today) return "overdue";
  if (invoicePaidCents(inv) > 0) return "partial";
  return inv.status ?? "draft";
}

/* ---------------- Deposits ----------------
   One rule, used by both contracts and invoices. */

export function depositCents(totalCents: number, rule: DepositRule): number {
  return rule.type === "flat"
    ? Math.min(Math.max(0, toCents(rule.value)), Math.max(0, totalCents))
    : percentOfCents(totalCents, rule.value);
}

export function describeDeposit(rule: DepositRule): string {
  return rule.type === "flat" ? `$${toDollars(toCents(rule.value)).toFixed(2)} flat` : `${rule.value}%`;
}

/* ---------------- Gig status transitions ---------------- */

export const GIG_STATUSES: GigStatus[] = ["inquiry", "hold", "booked", "completed", "cancelled"];

/** What a gig in each state is allowed to become. */
const TRANSITIONS: Record<GigStatus, GigStatus[]> = {
  inquiry: ["hold", "booked", "cancelled"],
  hold: ["inquiry", "booked", "cancelled"],
  booked: ["completed", "cancelled"],
  completed: [],
  cancelled: ["inquiry"],
};

export interface TransitionCheck { ok: boolean; reason?: string; needsAdmin?: boolean; needsApproval?: boolean }

export function checkTransition(from: GigStatus, to: GigStatus): TransitionCheck {
  if (from === to) return { ok: true };
  if (!GIG_STATUSES.includes(to)) return { ok: false, reason: `${to} is not a gig status` };
  // Un-booking loses money history, so it is an admin decision.
  if (from === "booked" && (to === "inquiry" || to === "hold")) {
    return { ok: false, reason: "un-booking a gig needs an admin key", needsAdmin: true };
  }
  if (from === "completed") {
    return { ok: false, reason: "a completed gig cannot change status", needsAdmin: true };
  }
  // So does walking away from a confirmed booking.
  if (from === "booked" && to === "cancelled") return { ok: true, needsApproval: true };
  if (!TRANSITIONS[from].includes(to)) {
    return { ok: false, reason: `a gig cannot go straight from ${from} to ${to}` };
  }
  return { ok: true };
}

/* ---------------- Approval ----------------
   Anything that touches price, or that commits Rohan, has to be able to
   explain itself. These return reasons, never a bare boolean. */

/** How a package is priced. Older records have no status: a blank price
    is undecided, and $0 is an included extra. */
export function packageStatus(pkg: Package): PricingStatus {
  const blank = pkg.price === "" || pkg.price == null;
  if (pkg.pricingStatus === "included" || pkg.isIncluded) return "included";
  if (pkg.pricingStatus === "tbd" || blank) return "tbd";
  return toCents(pkg.price) === 0 && pkg.pricingStatus === undefined ? "included" : "set";
}

export const rateCardPrice = (pkg: Package): number | null =>
  (packageStatus(pkg) === "set" ? Number(pkg.price) : null);

const usd = (cents: number) => `$${toDollars(cents).toFixed(2)}`;
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const offered = (p: Package) => p.active !== false && !p.deletedAt;

export interface QuoteInput { packageId?: string; name?: string; qty?: number; unitPrice?: number | null; isIncluded?: boolean }

export interface QuoteResult {
  lines: QuoteLine[];
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  depositCents: number;
  balanceCents: number;
  needsApproval: boolean;
  reasons: string[];
}

/** Builds a quote from rate-card packages plus any adjustments, and says
    plainly why it would need Rohan's eyes. */
export function buildQuote(
  inputs: QuoteInput[],
  packages: Package[],
  settings: Settings,
  opts: { discountCents?: number; nonstandardTerms?: boolean } = {},
): QuoteResult {
  const reasons: string[] = [];
  const lines: QuoteLine[] = [];
  const quoted = new Set(inputs.map(i => i.packageId).filter(Boolean));
  const statusOf = (i: QuoteInput) => {
    const p = packages.find(x => x.id === i.packageId);
    return p && packageStatus(p);
  };
  const anythingPaid = inputs.some(i => statusOf(i) === "set" || (i.unitPrice ?? 0) > 0);

  for (const input of inputs) {
    const pkg = input.packageId ? packages.find(p => p.id === input.packageId) : undefined;
    const status = pkg && packageStatus(pkg);
    const card = pkg ? rateCardPrice(pkg) : null;
    const qty = Number(input.qty) || 1;
    const name = input.name ?? pkg?.name ?? "Item";

    if (input.packageId && !pkg) reasons.push(`package ${input.packageId} is not on the rate card`);
    if (!input.packageId) reasons.push(`${name} is not on the rate card`);
    if (pkg && !offered(pkg)) reasons.push(`${name} is no longer offered`);

    let unitPrice: number | null = null;
    let pricingStatus: PricingStatus = "tbd";

    if (status === "included" && input.unitPrice == null) {
      // Free only as part of the package it belongs to.
      const inContext = pkg!.includedInPackageId ? quoted.has(pkg!.includedInPackageId) : anythingPaid;
      if (inContext) pricingStatus = "included";
      else if (pkg!.standalonePrice != null) {
        unitPrice = Number(pkg!.standalonePrice);
        pricingStatus = "set";
      } else {
        reasons.push(`${name} is only free as part of its package — on its own it needs a price from you`);
      }
    } else if (input.isIncluded || input.unitPrice === 0) {
      pricingStatus = "included";
      reasons.push(card != null
        ? `${name} was made free but the rate card says $${card}`
        : `${name} was made free without being an included item`);
    } else if (input.unitPrice != null) {
      unitPrice = Number(input.unitPrice);
      pricingStatus = "set";
      if (status === "tbd") reasons.push(`${name} has no agreed price yet (pricing TBD)`);
      else if (card != null && toCents(card) !== toCents(unitPrice)) {
        reasons.push(`${name} is $${unitPrice} but the rate card says $${card}`);
      } else if (status === "included" && toCents(pkg!.standalonePrice) !== toCents(unitPrice)) {
        reasons.push(`${name} is normally included, not sold for $${unitPrice}`);
      }
    } else if (card != null) {
      unitPrice = card;
      pricingStatus = "set";
    } else {
      // No price anywhere. Never quote this as $0 — flag it.
      reasons.push(`${name} has no price yet — it needs your number before this can go out`);
    }

    const isIncluded = pricingStatus === "included";
    lines.push({
      packageId: pkg?.id, name, qty,
      unitPrice: isIncluded ? 0 : unitPrice,
      isIncluded,
      includedInPackageId: pkg?.includedInPackageId,
      amount: toDollars(isIncluded || unitPrice == null ? 0 : Math.round(toCents(unitPrice) * qty)),
      pricingStatus,
    });
  }

  const subtotalCents = addCents(...lines.map(l => toCents(l.amount)));
  const discountCents = Math.max(0, opts.discountCents ?? 0);
  if (discountCents > 0) reasons.push(`a discount of ${usd(discountCents)} was applied`);
  if (opts.nonstandardTerms) reasons.push("nonstandard terms were requested");

  // The same order as an invoice: tax on the subtotal, then the discount.
  const taxCents = percentOfCents(subtotalCents, Number(settings.taxRate) || 0);
  const totalCents = subtotalCents + taxCents - discountCents;
  const dep = depositCents(totalCents, depositRule(settings));

  return {
    lines, subtotalCents, discountCents, taxCents, totalCents,
    depositCents: dep,
    balanceCents: totalCents - dep,
    needsApproval: reasons.length > 0,
    reasons,
  };
}

/** Why a gig's fee, typed in rather than quoted, is not simply the rate card. */
export function feeReasons(gig: Gig, packages: Package[]): string[] {
  if (gig.fee === "" || gig.fee == null) return [];
  const fee = toCents(gig.fee);
  if (gig.quoteAmount != null && toCents(gig.quoteAmount) === fee) return [];     // the quote answers for itself
  if (gig.approvedFee != null && toCents(gig.approvedFee) === fee) return [];
  if (packages.some(p => offered(p) && rateCardPrice(p) != null && toCents(rateCardPrice(p)) === fee)) return [];
  return [`the fee of ${usd(fee)} does not match a rate-card price or this gig's quote`];
}

/** Sets a gig's approval flag from everything that could raise it. */
export function refreshGigApproval(gig: Gig, packages: Package[]): void {
  gig.needsApprovalReasons = [...(gig.quoteReasons ?? []), ...feeReasons(gig, packages)];
  gig.needsApproval = gig.needsApprovalReasons.length > 0;
}

/** Why an invoice is not an exact match for the rate card. */
export function invoiceReasons(inv: Invoice, packages: Package[]): string[] {
  if (inv.kind === "uploaded") return ["it is an uploaded PDF, so its prices cannot be checked against the rate card"];
  const reasons: string[] = [];
  const items = (inv.groups ?? []).flatMap(g => g.items ?? []);
  const anythingPaid = items.some(it => itemAmountCents(it) > 0);
  for (const item of items) {
    const pkg = packages.find(p => p.id === item.packageId) ?? packages.find(p => sameName(p.name, item.name ?? ""));
    const status = pkg && packageStatus(pkg);
    if (!pkg || !offered(pkg)) reasons.push(`${item.name} is not on the rate card`);
    else if (status === "tbd") reasons.push(`${item.name} has no agreed price yet (pricing TBD)`);
    else if (isIncludedItem(item)) {
      if (status !== "included") reasons.push(`${item.name} was made free but the rate card says $${rateCardPrice(pkg)}`);
      else if (!anythingPaid) reasons.push(`${item.name} is only free as part of a package`);
    } else if (toCents(item.price) !== toCents(rateCardPrice(pkg) ?? pkg.standalonePrice ?? -1)) {
      reasons.push(`${item.name} is ${usd(toCents(item.price))}, not its rate-card price`);
    }
  }
  const discount = invoiceDiscountCents(inv);
  if (discount > 0) reasons.push(`a discount of ${usd(discount)} was applied`);
  return reasons;
}

/* ---------------- Availability ---------------- */

export interface Conflict {
  source: "gig";
  gigId: string;
  title: string;
  status: GigStatus;
  date: LocalDate;
  startTime?: string;
  endTime?: string;
  reason: "same_day" | "overlapping_times" | "within_buffer";
}

const BLOCKING: GigStatus[] = ["hold", "booked"];

/** Days a gig occupies, inclusive of a multi-day run. */
export function gigDays(gig: Gig): LocalDate[] {
  const last = gig.endDate && gig.endDate > gig.date ? gig.endDate : gig.date;
  const days: LocalDate[] = [gig.date];
  let cursor = gig.date;
  while (cursor < last && days.length < 60) {
    cursor = addDaysLocal(cursor, 1);
    days.push(cursor);
  }
  return days;
}

const DAY = 1440;
/** Used when a start is known and an end is not. Six hours covers a
    reception with teardown; guessing short is what double-books. */
export const ASSUMED_LENGTH = 6 * 60;

interface Busy { from: number; to: number; ready: number; wholeDay: boolean }

/** End of a set, in minutes after `start`'s midnight: an end that is not
    later than the start is the small hours of the next morning. */
const endAfter = (start: number, end: number | null) =>
  (end == null ? start + ASSUMED_LENGTH : end > start ? end : end + DAY);

/** When a gig keeps Rohan busy, in minutes from midnight on `date`. */
function busyTimes(gig: Gig, date: LocalDate): Busy[] {
  const offset = (d: LocalDate) => daysBetweenLocal(date, d) * DAY;
  const block = (d: LocalDate, start?: string, end?: string): Busy => {
    const s = start ? minutesOfDay(start) : null;
    if (s == null) return { from: offset(d), to: offset(d) + DAY, ready: offset(d), wholeDay: true };
    return { from: offset(d) + s, to: offset(d) + endAfter(s, end ? minutesOfDay(end) : null), ready: offset(d) + s, wholeDay: false };
  };

  const days = gigDays(gig);
  const overnight = days.length === 2 && !!gig.startTime && !!gig.endTime && gig.endTime <= gig.startTime;
  const out = gig.schedule?.length
    ? days.flatMap(d => {
      const rows = gig.schedule!.filter(r => r.date === d);
      return rows.length ? rows.map(r => block(d, r.startTime, r.endTime)) : [block(d)];
    })
    : days.length === 1 || overnight ? [block(gig.date, gig.startTime, gig.endTime)]
      : days.map(d => block(d));

  // Load-in and setup are part of the job: he is there from then on.
  for (const at of [gig.loadInAt, gig.setupAt]) {
    const local = at ? localParts(at) : null;
    if (!local) continue;
    const ready = offset(local.date) + local.minutes;
    const next = out.filter(b => !b.wholeDay && b.from >= ready).sort((a, b) => a.from - b.from)[0];
    if (next && next.from - ready <= DAY) next.ready = Math.min(next.ready, ready);
  }
  return out;
}

export function findConflicts(
  gigs: Gig[],
  date: LocalDate,
  start?: string,
  end?: string,
  bufferMinutes = 0,
): Conflict[] {
  const s = start ? minutesOfDay(start) : null;
  const wantFrom = s ?? 0;
  const wantTo = s == null ? DAY : endAfter(s, end ? minutesOfDay(end) : null);

  const out: Conflict[] = [];
  for (const gig of gigs) {
    if (gig.deletedAt || !BLOCKING.includes(gig.status)) continue;
    const today = gigDays(gig).includes(date);
    let reason: Conflict["reason"] | null = null;

    if (s == null) {
      // Only a day was asked about, so any gig on that day is the answer.
      if (today) reason = "same_day";
    } else {
      for (const b of busyTimes(gig, date)) {
        if (b.wholeDay) {
          if (wantFrom < b.to && b.from < wantTo) reason ??= "same_day";
        } else if (wantFrom < b.to && b.from < wantTo) reason = "overlapping_times";
        else if (wantFrom - bufferMinutes < b.to + bufferMinutes
          && Math.min(b.ready, b.from - bufferMinutes) < wantTo + bufferMinutes) reason ??= "within_buffer";
      }
    }
    if (reason) {
      out.push({
        source: "gig", gigId: gig.id, title: gig.title, status: gig.status, date: gig.date,
        startTime: gig.startTime, endTime: gig.endTime, reason,
      });
    }
  }
  return out;
}

/* ---------------- Needs attention ---------------- */

export type Severity = "critical" | "high" | "medium" | "low";
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export interface AttentionItem {
  kind: string;
  severity: Severity;
  resource: { type: "invoice" | "contract" | "gig" | "client"; id: string };
  clientId?: string;
  clientName?: string;
  gigId?: string;
  title: string;
  detail: string;
  dueAt?: Instant | LocalDate;
  ageDays?: number;
  suggestedAction: string;
}

export function computeNeedsAttention(account: Account, today: LocalDate, now: Date): AttentionItem[] {
  const items: AttentionItem[] = [];
  const settings = account.settings ?? {};
  const live = <T extends { deletedAt?: Instant }>(xs: T[] | undefined) => (xs ?? []).filter(x => !x.deletedAt);
  const clientName = (id?: string) => live(account.clients).find(c => c.id === id)?.name;

  for (const inv of live(account.invoices)) {
    const status = invoiceStatus(inv, today);
    if (status === "overdue") {
      const days = daysBetweenLocal(inv.dueDate, today);
      items.push({
        kind: "invoice_overdue",
        severity: days > 14 ? "critical" : "high",
        resource: { type: "invoice", id: inv.id },
        clientId: inv.clientId, clientName: clientName(inv.clientId), gigId: inv.eventId,
        title: `${inv.number} is ${days} day${days === 1 ? "" : "s"} overdue`,
        detail: `$${toDollars(invoiceBalanceCents(inv)).toFixed(2)} outstanding since ${inv.dueDate}.`,
        dueAt: inv.dueDate, ageDays: days,
        suggestedAction: "Send a payment reminder.",
      });
    } else if (status === "sent" || status === "partial") {
      const days = inv.dueDate ? daysBetweenLocal(today, inv.dueDate) : Infinity;
      if (days <= 14 && invoiceBalanceCents(inv) > 0) {
        items.push({
          kind: "balance_due_soon",
          severity: days <= 3 ? "high" : "medium",
          resource: { type: "invoice", id: inv.id },
          clientId: inv.clientId, clientName: clientName(inv.clientId), gigId: inv.eventId,
          title: `${inv.number} is due in ${days} day${days === 1 ? "" : "s"}`,
          detail: `$${toDollars(invoiceBalanceCents(inv)).toFixed(2)} due ${inv.dueDate}.`,
          dueAt: inv.dueDate,
          suggestedAction: "Send the balance reminder.",
        });
      }
    }
  }

  for (const ct of live(account.contracts)) {
    const signed = !!ct.client?.signedAt;
    if (ct.sentAt && !signed && ct.status !== "void") {
      const days = ageInDays(ct.sentAt, now) ?? 0;
      items.push({
        kind: "contract_unsigned",
        severity: days > 7 ? "high" : "medium",
        resource: { type: "contract", id: ct.id },
        clientId: ct.clientId, clientName: clientName(ct.clientId), gigId: ct.eventId,
        title: `${ct.number} unsigned after ${days} day${days === 1 ? "" : "s"}`,
        detail: `Sent ${ct.sentAt}, no signature yet.`,
        dueAt: ct.sentAt, ageDays: days,
        suggestedAction: "Nudge the client about signing.",
      });
    }
  }

  const stale = staleInquiryDays(settings);
  for (const gig of live(account.events)) {
    if (gig.status === "inquiry") {
      const last = gig.lastContactAt ?? gig.inquiryReceivedAt ?? gig.updatedAt;
      const days = ageInDays(last, now);
      if (days != null && days >= stale) {
        items.push({
          kind: "inquiry_stale",
          severity: days >= stale * 2 ? "high" : "medium",
          resource: { type: "gig", id: gig.id },
          clientId: gig.clientId, clientName: clientName(gig.clientId), gigId: gig.id,
          title: `No contact on "${gig.title}" for ${days} days`,
          detail: `Inquiry received ${gig.inquiryReceivedAt ?? "—"}.`,
          ageDays: days,
          suggestedAction: "Follow up or mark it lost.",
        });
      }
    }

    if (gig.status === "hold" && gig.holdExpiresAt) {
      const hoursLeft = (Date.parse(gig.holdExpiresAt) - now.getTime()) / 3600000;
      if (hoursLeft <= 48) {
        items.push({
          kind: "hold_expiring",
          severity: hoursLeft <= 0 ? "critical" : "high",
          resource: { type: "gig", id: gig.id },
          clientId: gig.clientId, clientName: clientName(gig.clientId), gigId: gig.id,
          title: hoursLeft <= 0 ? `Hold on "${gig.title}" has expired` : `Hold on "${gig.title}" expires in ${Math.max(0, Math.round(hoursLeft))}h`,
          detail: `Hold expires ${gig.holdExpiresAt}.`,
          dueAt: gig.holdExpiresAt,
          suggestedAction: "Confirm the booking or release the date.",
        });
      }
    }

    const over = (gig.endDate && gig.endDate > gig.date ? gig.endDate : gig.date) < today;
    if (gig.status !== "cancelled" && gig.status !== "completed" && !over && gig.type !== "Client Call") {
      const client = live(account.clients).find(c => c.id === gig.clientId);
      const missing: string[] = [];
      if (!client?.email) missing.push("email");
      if (!client?.phone) missing.push("phone");
      // Not the fee: what a job costs is on its invoice, not on the gig.
      if (missing.length) {
        items.push({
          kind: "missing_details",
          severity: missing.includes("email") ? "high" : "low",
          resource: { type: "gig", id: gig.id },
          clientId: gig.clientId, clientName: clientName(gig.clientId), gigId: gig.id,
          title: `"${gig.title}" is missing ${missing.join(", ")}`,
          detail: "A contract and invoice cannot go out without these.",
          suggestedAction: missing.includes("email")
            ? "Ask for an email first, then a phone number."
            : "Fill in the missing details.",
        });
      }
    }

    if (gig.status === "booked" && gig.balanceDueAt && !gig.balancePaidAt) {
      const days = Math.round((Date.parse(gig.balanceDueAt) - now.getTime()) / 86400000);
      if (days <= 14 && days >= 0) {
        items.push({
          kind: "balance_due_soon",
          severity: days <= 3 ? "high" : "medium",
          resource: { type: "gig", id: gig.id },
          clientId: gig.clientId, clientName: clientName(gig.clientId), gigId: gig.id,
          title: `Balance for "${gig.title}" due in ${days} day${days === 1 ? "" : "s"}`,
          detail: `Due ${gig.balanceDueAt}.`,
          dueAt: gig.balanceDueAt,
          suggestedAction: "Send the balance reminder.",
        });
      }
    }

    if (gig.needsApproval && !over) {
      items.push({
        kind: "needs_approval",
        severity: "medium",
        resource: { type: "gig", id: gig.id },
        clientId: gig.clientId, clientName: clientName(gig.clientId), gigId: gig.id,
        title: `"${gig.title}" needs your approval`,
        detail: (gig.needsApprovalReasons ?? []).join("; "),
        suggestedAction: "Say yes to the price, or change it.",
      });
    }
  }

  for (const item of dueFollowUps(account, now)) items.push(item);

  return items.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    || String(a.dueAt ?? "").localeCompare(String(b.dueAt ?? "")));
}

/** Follow-ups are derived from `nextFollowUpAt` on gigs and clients
    rather than kept in their own collection — one source of truth, and
    nothing to fall out of step. */
export function dueFollowUps(account: Account, now: Date, before?: Instant): AttentionItem[] {
  const cutoff = before ? Date.parse(before) : now.getTime();
  const out: AttentionItem[] = [];
  const clients = (account.clients ?? []).filter(c => !c.deletedAt);
  const nameOf = (id?: string) => clients.find(c => c.id === id)?.name;

  for (const gig of (account.events ?? []).filter(g => !g.deletedAt)) {
    if (!gig.nextFollowUpAt) continue;
    if (gig.status === "completed" || gig.status === "cancelled") continue;
    if (Date.parse(gig.nextFollowUpAt) > cutoff) continue;
    out.push({
      kind: "follow_up_due",
      severity: "medium",
      resource: { type: "gig", id: gig.id },
      clientId: gig.clientId, clientName: nameOf(gig.clientId), gigId: gig.id,
      title: `Follow up on "${gig.title}"`,
      detail: `Due ${gig.nextFollowUpAt}. Status ${gig.status}.`,
      dueAt: gig.nextFollowUpAt,
      suggestedAction: "Send the next follow-up.",
    });
  }

  for (const client of clients) {
    if (!client.nextFollowUpAt) continue;
    if (Date.parse(client.nextFollowUpAt) > cutoff) continue;
    out.push({
      kind: "follow_up_due",
      severity: "low",
      resource: { type: "client", id: client.id },
      clientId: client.id, clientName: client.name,
      title: `Follow up with ${client.name}`,
      detail: `Due ${client.nextFollowUpAt}.`,
      dueAt: client.nextFollowUpAt,
      suggestedAction: "Check in.",
    });
  }
  return out;
}

/* ---------------- Dashboard ----------------
   The single source of truth for the headline numbers. The web app's
   dashboard calls this through /dashboard/summary so the tiles and the
   sections cannot drift apart again. */

export interface DashboardSummary {
  year: number;
  counts: { clients: number; gigs: number; invoices: number; contracts: number; packages: number; upcomingGigs: number; openInquiries: number; holds: number };
  money: {
    collectedThisYearCents: number;
    expensesThisYearCents: number;
    keptThisYearCents: number;
    outstandingCents: number;
    invoicedThisYearCents: number;
  };
  invoices: { draft: number; sent: number; partial: number; overdue: number; paid: number };
  needsAttention: number;
}

export function computeDashboard(account: Account, today: LocalDate, now: Date): DashboardSummary {
  const year = Number(today.slice(0, 4));
  const yearPrefix = String(year);
  const clients = (account.clients ?? []).filter(c => !c.deletedAt);
  const gigs = (account.events ?? []).filter(g => !g.deletedAt);
  const invoices = (account.invoices ?? []).filter(i => !i.deletedAt);
  const contracts = (account.contracts ?? []).filter(c => !c.deletedAt);
  const packages = (account.packages ?? []).filter(p => !p.deletedAt);

  const collected = addCents(...invoices.flatMap(i => (i.payments ?? [])
    .filter(p => String(p.date ?? "").startsWith(yearPrefix))
    .map(p => toCents(p.amount))));

  const expenses = addCents(...gigs
    .filter(g => String(g.date ?? "").startsWith(yearPrefix) && g.status !== "cancelled")
    .flatMap(g => (g.expenses ?? []).map(x => toCents(x.amount))));

  const outstanding = addCents(...invoices
    .filter(i => i.status !== "draft" && invoiceBalanceCents(i) > 0)
    .map(invoiceBalanceCents));

  const invoicedThisYear = addCents(...invoices
    .filter(i => String(i.issueDate ?? "").startsWith(yearPrefix))
    .map(invoiceTotalCents));

  const tally = { draft: 0, sent: 0, partial: 0, overdue: 0, paid: 0 };
  for (const inv of invoices) tally[invoiceStatus(inv, today)]++;

  return {
    year,
    counts: {
      clients: clients.length,
      gigs: gigs.length,
      invoices: invoices.length,
      contracts: contracts.length,
      packages: packages.length,
      upcomingGigs: gigs.filter(g => {
        const last = g.endDate && g.endDate > g.date ? g.endDate : g.date;
        return !g.dateTbd && last >= today && g.status !== "cancelled" && g.status !== "completed";
      }).length,
      openInquiries: gigs.filter(g => g.status === "inquiry").length,
      holds: gigs.filter(g => g.status === "hold").length,
    },
    money: {
      collectedThisYearCents: collected,
      expensesThisYearCents: expenses,
      keptThisYearCents: collected - expenses,
      outstandingCents: outstanding,
      invoicedThisYearCents: invoicedThisYear,
    },
    invoices: tally,
    needsAttention: computeNeedsAttention(account, today, now).length,
  };
}

/* ---------------- Numbering ---------------- */

/** The next number from the account's own counter. A number already on a
    document is stepped over, never issued twice. */
export function nextNumber(prefix: string | undefined, counter: number | undefined, fallbackPrefix: string, taken: Iterable<string> = []) {
  const used = new Set(taken);
  let n = Number.isFinite(Number(counter)) && Number(counter) > 0 ? Number(counter) : 1;
  const at = (k: number) => `${prefix ?? fallbackPrefix}${String(k).padStart(3, "0")}`;
  while (used.has(at(n))) n++;
  return { number: at(n), next: n + 1 };
}

/** The nth follow-up from the cadence setting (3, 7 and 14 days by default). */
export function followUpAt(settings: Settings, from: Date, step = 0): Instant {
  const days = followUpDays(settings);
  return new Date(from.getTime() + days[Math.min(step, days.length - 1)] * 86400000).toISOString();
}
export const firstFollowUp = (settings: Settings, from: Date): Instant => followUpAt(settings, from, 0);

export function holdExpiry(settings: Settings, from: Date): Instant {
  return new Date(from.getTime() + holdDurationDays(settings) * 86400000).toISOString();
}

export { toDollars, toCents };
export type { Contract, Gig, Invoice, Package };

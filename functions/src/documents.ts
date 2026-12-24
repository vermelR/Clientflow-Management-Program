/* What a client's own page reads.

   The app publishes these documents from the browser; the API has to be
   able to publish the very same ones, or a signing link it hands out
   would open on nothing. This mirrors app.js — sharePayload(),
   contractPayload(), contractValues(), resolveSections() — and
   test/parity.test.ts runs the app's real functions beside these on the
   same records and fails if a single character differs. */

import {
  invoiceBalanceCents, invoiceDiscountCents, invoicePaidCents, invoiceStatus, invoiceSubtotalCents,
  invoiceTaxCents, invoiceTotalCents, isIncludedItem, itemAmountCents,
} from "./domain";
import { toCents, toDollars } from "./money";
import type { PublicDoc } from "./store";
import type { LocalDate } from "./time";
import type { Account, Contract, Gig, Invoice, ScheduleRow, Settings } from "./types";

const LOGO_LIMIT = 200_000;
const DOC_LIMIT = 900_000;

/* ---------------- formatting, as the app formats ---------------- */

export function money(settings: Settings, n: number): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: settings.currency || "USD" }).format(n || 0);
  } catch {
    return "$" + (n || 0).toFixed(2);
  }
}

const parts = (iso: LocalDate) => {
  const [y, m, d] = String(iso).split("-").map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1));
};
const show = (iso: LocalDate, o: Intl.DateTimeFormatOptions) =>
  parts(iso).toLocaleDateString("en-US", { ...o, timeZone: "UTC" });

export const fmtDate = (iso?: LocalDate) =>
  (iso ? show(iso, { month: "short", day: "numeric", year: "numeric" }) : "—");

export function fmtDateRange(start: LocalDate, end?: LocalDate): string {
  if (!end || end <= start) return fmtDate(start);
  const a = parts(start), b = parts(end);
  const sameYear = a.getUTCFullYear() === b.getUTCFullYear();
  if (sameYear && a.getUTCMonth() === b.getUTCMonth()) {
    return `${show(start, { month: "short", day: "numeric" })}–${b.getUTCDate()}, ${b.getUTCFullYear()}`;
  }
  return `${show(start, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })} – ${fmtDate(end)}`;
}

export function fmtTime(t?: string): string {
  if (!t) return "";
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

const lastDay = (e: Gig) => (e.endDate && e.endDate > e.date ? e.endDate : e.date);
/** The placeholder date of an undated inquiry is never shown as real. */
const gigDates = (e: Gig) => (e.dateTbd ? "Date to be confirmed" : fmtDateRange(e.date, lastDay(e)));

function eventSchedule(e?: Gig): ScheduleRow[] {
  return (e?.schedule ?? [])
    .filter(r => (r.name || "").trim() || r.startTime)
    .slice()
    .sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.startTime || "").localeCompare(b.startTime || ""));
}

function rowLine(row: ScheduleRow, e: Gig): string {
  const time = row.startTime ? fmtTime(row.startTime) + (row.endTime ? " – " + fmtTime(row.endTime) : "") : "";
  const own = (row.venue || "").trim();
  const where = own && own.toLowerCase() !== (e.venue || "").trim().toLowerCase() ? own : "";
  return [row.name || "Function", time].filter(Boolean).join(": ") + (where ? ` (${where})` : "");
}

function scheduleText(e: Gig): string {
  const rows = eventSchedule(e);
  if (!rows.length) {
    const time = e.startTime ? fmtTime(e.startTime) + (e.endTime ? " – " + fmtTime(e.endTime) : "") : "";
    return [gigDates(e), time].filter(Boolean).join("\n");
  }
  const days: { date: string; rows: ScheduleRow[] }[] = [];
  for (const row of rows) {
    const last = days[days.length - 1];
    if (last && last.date === row.date) last.rows.push(row);
    else days.push({ date: row.date, rows: [row] });
  }
  return days.map(d => [fmtDate(d.date), ...d.rows.map(r => rowLine(r, e))].join("\n")).join("\n\n");
}

function venueText(e: Gig): string {
  const gigName = (e.venue || "").trim();
  const gigFull = [e.venue, e.address].filter(Boolean).join(" — ");
  const rows = eventSchedule(e);
  if (!rows.length) return gigFull || "To be confirmed";
  const groups: { place: string; first: string; last: string }[] = [];
  for (const r of rows) {
    const own = (r.venue || "").trim();
    const place = !own ? gigFull || "To be confirmed"
      : gigName && own.toLowerCase() === gigName.toLowerCase() ? gigFull : own;
    const last = groups[groups.length - 1];
    if (last && last.place === place) last.last = r.date;
    else groups.push({ place, first: r.date, last: r.date });
  }
  return groups.map(g => `${fmtDateRange(g.first, g.last)}: ${g.place}`).join("\n");
}

/* ---------------- contract wording ---------------- */

export const hasContractTemplate = (s: Settings): boolean =>
  !!s.contractTemplate?.sections?.some(sec => (sec.body || "").trim());

export function contractValues(account: Account, ct: Contract): Record<string, string> {
  const s = account.settings ?? {};
  const c = (account.clients ?? []).find(x => x.id === ct.clientId);
  const ev = ct.eventId ? (account.events ?? []).find(x => x.id === ct.eventId) : undefined;
  const inv = ct.invoiceId ? (account.invoices ?? []).find(x => x.id === ct.invoiceId) : undefined;
  const t = ct.terms ?? {};
  const tbc = "To be confirmed";

  return {
    agreementDate: fmtDate(ct.date),
    businessName: s.businessName || "",
    ownerName: s.ownerName || s.businessName || "",
    businessEmail: s.email || "",
    businessPhone: s.phone || "",
    businessAddress: s.address || "",
    clientName: c?.name || "",
    clientEmail: c?.email || "",
    clientPhone: c?.phone || "",
    eventTitle: ev?.title || "",
    eventDate: ev ? gigDates(ev) : tbc,
    eventTime: ev?.startTime ? fmtTime(ev.startTime) + (ev.endTime ? " – " + fmtTime(ev.endTime) : "") : tbc,
    eventVenue: ev ? [ev.venue, ev.address].filter(Boolean).join(" — ") || tbc : tbc,
    eventSchedule: ev ? scheduleText(ev) : tbc,
    eventVenues: ev ? venueText(ev) : tbc,
    fee: money(s, Number(t.fee) || 0),
    // A flat deposit prints as its amount: "0%" in a contract would be
    // worse than wrong, it would be binding.
    depositPercent: t.depositType === "flat" ? money(s, Number(t.depositValue) || 0) : `${Number(t.depositPercent) || 0}%`,
    overtimeRate: money(s, Number(t.overtimeRate) || 0),
    cancelWindow: `${Number(t.cancelDays) || 0} days`,
    cancelPercent: `${Number(t.cancelPercent) || 0}%`,
    hotelClause: t.hotelRequired
      ? (s.hotelText || "")
      : "As discussed between the DJ and the client, accommodation is not required for this event.",
    invoiceRef: inv ? `As agreed, the DJ will provide everything listed on invoice ${inv.number}.` : "",
  };
}

export function resolveSections(account: Account, ct: Contract): { heading: string; body: string }[] {
  const values = contractValues(account, ct);
  const fill = (text?: string) => String(text || "").replace(/\{\{\s*(\w+)\s*\}\}/g,
    (whole, key) => (Object.hasOwn(values, key) ? values[key] : whole));
  return (account.settings?.contractTemplate?.sections ?? [])
    .filter(sec => sec.heading || sec.body)
    .map(sec => ({ heading: fill(sec.heading), body: fill(sec.body).replace(/\n{3,}/g, "\n\n").trim() }))
    .filter(sec => sec.body || sec.heading);
}

/* ---------------- the published documents ---------------- */

const business = (s: Settings) => ({
  name: s.businessName || "",
  ownerName: s.ownerName || "",
  logoText: s.logoText || "",
  logoImg: s.logoImg && s.logoImg.length <= LOGO_LIMIT ? s.logoImg : "",
  address: s.address || "",
  phone: s.phone || "",
  email: s.email || "",
});

export function sharePayload(uid: string, account: Account, inv: Invoice, today: LocalDate) {
  const s = account.settings ?? {};
  const c = (account.clients ?? []).find(x => x.id === inv.clientId);
  const ev = inv.eventId ? (account.events ?? []).find(x => x.id === inv.eventId) : undefined;
  const uploaded = inv.kind === "uploaded";
  const file = (inv as { file?: { name?: string } }).file;

  return {
    v: 1,
    ownerUid: uid,
    revoked: false,
    currency: s.currency || "USD",
    business: business(s),
    doc: {
      heading: inv.status === "draft" ? "Quote" : "Invoice",
      uploaded,
      fileName: file?.name || "",
      number: inv.number || "",
      status: invoiceStatus(inv, today),
      issueDate: inv.issueDate || "",
      dueDate: inv.dueDate || "",
      paidDate: inv.paidDate || "",
      // Deliberately no client email or phone: the link may be forwarded.
      billTo: [
        c?.name, c?.company,
        ev ? `${ev.title} — ${gigDates(ev)}` : "",
        ev?.venue,
      ].filter(Boolean),
      groups: (inv.groups ?? [])
        .filter(g => g.name || (g.items ?? []).length)
        .map(g => ({
          name: g.name || "",
          total: toDollars((g.items ?? []).reduce((sum, it) => sum + itemAmountCents(it), 0)),
          allComp: (g.items ?? []).length > 0 && (g.items ?? []).every(isIncludedItem),
          items: (g.items ?? []).filter(it => it.name).map(it => ({
            name: it.name,
            qty: Number(it.qty) || 1,
            price: Number(it.price) || 0,
            comp: isIncludedItem(it),
            amount: toDollars(itemAmountCents(it)),
            details: (it.details ?? []).filter(d => d.name).map(d => ({ name: d.name, qty: Number(d.qty) || 1 })),
          })),
        })),
      discounts: (inv.discounts ?? []).map(d => ({ name: d.name || "Discount", amount: Math.abs(Number(d.amount) || 0) })),
      payments: (inv.payments ?? []).map(p => ({
        date: p.date || "", note: p.note || "Payment", method: p.method || "", amount: Number(p.amount) || 0,
      })),
      taxRate: Number(inv.taxRate) || 0,
      tax: toDollars(invoiceTaxCents(inv)),
      subtotal: toDollars(invoiceSubtotalCents(inv)),
      discountTotal: toDollars(invoiceDiscountCents(inv)),
      total: toDollars(invoiceTotalCents(inv)),
      paid: toDollars(invoicePaidCents(inv)),
      balance: toDollars(invoiceBalanceCents(inv)),
      fullyPaid: invoiceBalanceCents(inv) <= 0 && invoicePaidCents(inv) > 0,
      notes: inv.notes || "",
      hotelText: inv.hotelEnabled ? (inv.hotelText || "") : "",
      paymentInstructions: s.paymentInstructions || "",
    },
  };
}

export function contractPayload(uid: string, account: Account, ct: Contract) {
  return {
    v: 1,
    ownerUid: uid,
    revoked: false,
    voided: ct.status === "void",
    business: business(account.settings ?? {}),
    contract: {
      title: ct.title || "Agreement",
      number: ct.number || "",
      date: ct.date || "",
      sections: (ct.sections ?? []).map(sec => ({ heading: sec.heading || "", body: sec.body || "" })),
      clientLabel: (account.clients ?? []).find(c => c.id === ct.clientId)?.name ?? "Unknown client",
    },
    dj: ct.dj ? { kind: ct.dj.kind, name: ct.dj.name, dataUrl: ct.dj.dataUrl || "", signedAt: ct.dj.signedAt } : null,
  };
}

/** A gig's quote, as the unnumbered draft invoice the quote page shows. */
export function quoteAsInvoice(gig: Gig, settings: Settings, today: LocalDate): Invoice {
  return {
    id: `quote-${gig.id}`, number: "", clientId: gig.clientId, eventId: gig.id, status: "draft",
    issueDate: (gig.quoteSentAt ?? "").slice(0, 10) || today, dueDate: "",
    taxRate: gig.quoteTaxRate ?? 0, groups: quoteGroups(gig), payments: [],
    discounts: gig.quoteDiscount ? [{ name: "Discount", amount: gig.quoteDiscount }] : [],
    notes: gig.depositAmount ? `Deposit to secure the date: ${money(settings, gig.depositAmount)}.` : "",
  };
}

export const quoteGroups = (gig: Gig) => [{
  name: gig.title,
  items: (gig.quoteLines ?? []).map(l => ({
    name: l.name, qty: l.qty, price: l.isIncluded ? 0 : Number(l.unitPrice) || 0, comp: l.isIncluded,
    packageId: l.packageId, includedInPackageId: l.includedInPackageId, details: [],
  })),
}];

/* ---------------- keeping live pages live ---------------- */

type Share = { id: string; revokedAt?: string } | undefined;
interface Live { collection: PublicDoc["collection"]; body: Record<string, unknown> }

function liveDocs(uid: string, account: Account, today: LocalDate): Map<string, Live> {
  const out = new Map<string, Live>();
  const add = (share: Share, deleted: unknown, collection: Live["collection"], body: () => Record<string, unknown>) => {
    if (share?.id && !share.revokedAt && !deleted) out.set(share.id, { collection, body: body() });
  };
  for (const i of account.invoices ?? []) add(i.share, i.deletedAt, "shared", () => sharePayload(uid, account, i, today));
  for (const c of account.contracts ?? []) add(c.share, c.deletedAt, "contracts", () => contractPayload(uid, account, c));
  for (const g of account.events ?? []) {
    add(g.quoteShare, g.deletedAt, "shared", () => sharePayload(uid, account, quoteAsInvoice(g, account.settings ?? {}, today), today));
  }
  return out;
}

/** What to publish so every open client page matches the account after
    this change, and what to take down because its record is gone. */
export function publicDocChanges(uid: string, before: Account, after: Account, today: LocalDate): PublicDoc[] {
  const was = liveDocs(uid, before, today), now = liveDocs(uid, after, today);
  const out: PublicDoc[] = [];
  for (const [id, doc] of now) {
    const old = was.get(id);
    if (old && JSON.stringify(old.body) === JSON.stringify(doc.body)) continue;
    let body = doc.body;
    if (JSON.stringify(body).length > DOC_LIMIT) body = { ...body, business: { ...(body.business as object), logoImg: "" } };
    const fresh = doc.collection === "contracts" && !old;
    out.push({
      collection: doc.collection, id,
      // The rules key the client's one signing write off this `false`.
      body: fresh ? { ...body, clientSigned: false, clientSignature: null } : body,
      merge: doc.collection === "contracts" && !fresh,
    });
  }
  for (const [id, doc] of was) {
    if (!now.has(id)) out.push({ collection: doc.collection, id, body: { v: 1, ownerUid: uid, revoked: true }, merge: false });
  }
  return out;
}

export const depositNote = (s: Settings, depositDollars: number, totalDollars: number): string =>
  `Deposit due now to secure the date: ${money(s, depositDollars)}. Remaining balance: ${money(s, toDollars(toCents(totalDollars) - toCents(depositDollars)))}.`;

/* ---------------- links ---------------- */

/** Where the client pages are hosted. */
export const siteUrl = (): string =>
  (process.env.DJCF_SITE_URL || "https://vermelr.github.io/Clientflow-Management-Program").replace(/\/+$/, "");

const active = (share: Share) => (share?.id && !share.revokedAt ? share.id : null);
export const quoteLink = (share: Share) => (active(share) ? `${siteUrl()}/quote.html?q=${share!.id}` : null);
export const contractLink = (share: Share) => (active(share) ? `${siteUrl()}/contract.html?c=${share!.id}` : null);

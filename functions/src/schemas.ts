/* Input validation.

   Unknown fields are STRIPPED, not rejected: an agent that sends a
   field we do not know about should not have its whole request fail,
   and silently writing it into the account document would be worse.
   What was dropped is reported back in `ignored_fields` so a caller
   can see it happened. (Documented in docs/API.md.) */

import { z } from "zod";
import { HHMM, ISO_DATE, isLocalDate } from "./time";

export const localDate = z.string().regex(ISO_DATE, "must be YYYY-MM-DD").refine(isLocalDate, "not a real date");
export const hhmm = z.string().regex(HHMM, "must be HH:MM (24-hour)");
export const instant = z.string().refine(s => !Number.isNaN(Date.parse(s)), "must be an ISO 8601 timestamp");

// Deliberately permissive: real addresses are stranger than most regexes
// allow, and the cost of rejecting a client's real email is high.
export const email = z.string().trim().min(3).max(254)
  .refine(s => /^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(s), "not a valid email address");

// Digits, spaces and the usual punctuation; 7–20 digits.
export const phone = z.string().trim().min(7).max(32)
  .refine(s => /^[+()\-.\s\d]+$/.test(s), "not a valid phone number")
  .refine(s => { const d = s.replace(/\D/g, "").length; return d >= 7 && d <= 15; }, "not a valid phone number");

export const money = z.number().finite().min(0, "cannot be negative").max(10_000_000);
export const optionalMoney = money.nullable().optional();

export const leadSource = z.enum(["referral", "text", "instagram", "email", "website", "other"]);
export const preferredContact = z.enum(["email", "phone", "instagram", "text"]);
export const gigStatus = z.enum(["inquiry", "hold", "booked", "completed", "cancelled"]);
export const channel = z.enum(["instagram", "text", "email", "call", "in_person", "other"]);
export const direction = z.enum(["inbound", "outbound"]);
export const paymentMethod = z.enum(["venmo", "zelle", "check", "cash", "card", "other"]);
export const scope = z.enum(["read", "write", "send", "admin"]);

const shortText = z.string().trim().max(500);
const longText = z.string().trim().max(20_000);
const name = z.string().trim().min(1, "required").max(200);

/* ---------------- clients ---------------- */

export const createClient = z.object({
  name,
  email: email.optional(),
  phone: phone.optional(),
  company: shortText.optional(),
  notes: longText.optional(),
  source: shortText.optional(),
  planner_name: shortText.optional(),
  planner_email: email.optional(),
  lead_source: leadSource.optional(),
  referrer_name: shortText.optional(),
  channel_handle: shortText.optional(),
  preferred_contact: preferredContact.optional(),
  next_follow_up_at: instant.optional(),
  allow_duplicate: z.boolean().optional(),
}).strip();

export const updateClient = createClient.partial().extend({
  last_contact_at: instant.optional(),
}).strip();

/* ---------------- gigs ---------------- */

const scheduleRow = z.object({
  date: localDate,
  name: shortText,
  start_time: hhmm.optional(),
  end_time: hhmm.optional(),
  venue: shortText.optional(),
});

const expense = z.object({
  category: shortText.optional(),
  name: shortText.optional(),
  amount: money,
});

export const createGig = z.object({
  client_id: z.string().min(1),
  title: name,
  date: localDate,
  end_date: localDate.optional(),
  type: shortText.optional(),
  status: gigStatus.optional(),
  start_time: hhmm.optional(),
  end_time: hhmm.optional(),
  venue: shortText.optional(),
  address: shortText.optional(),
  guest_count: z.union([z.string().max(20), z.number()]).optional(),
  fee: optionalMoney,
  needs: longText.optional(),
  notes: longText.optional(),
  schedule: z.array(scheduleRow).max(40).optional(),
  expenses: z.array(expense).max(100).optional(),
  lead_source: leadSource.optional(),
  referrer_name: shortText.optional(),
  channel_handle: shortText.optional(),
  inquiry_received_at: instant.optional(),
  hold_expires_at: instant.optional(),
  decision_deadline: instant.optional(),
  next_follow_up_at: instant.optional(),
  travel_miles: z.number().min(0).max(10_000).optional(),
  travel_fee: optionalMoney,
  load_in_at: instant.optional(),
  load_in_contact: shortText.optional(),
  setup_at: instant.optional(),
  balance_due_at: instant.optional(),
  deposit_amount: optionalMoney,
  approved_by: z.literal("rohan").optional(),
  allow_duplicate: z.boolean().optional(),
}).strip().refine(
  v => !v.end_date || v.end_date >= v.date,
  { message: "end_date must not be before date", path: ["end_date"] },
).refine(
  v => !(v.start_time && v.end_time) || v.end_time > v.start_time || !!v.end_date,
  { message: "end_time must be after start_time", path: ["end_time"] },
);

export const updateGig = z.object({
  title: name.optional(),
  client_id: z.string().min(1).optional(),
  date: localDate.optional(),
  end_date: localDate.nullable().optional(),
  type: shortText.optional(),
  status: gigStatus.optional(),
  start_time: hhmm.optional(),
  end_time: hhmm.optional(),
  venue: shortText.optional(),
  address: shortText.optional(),
  guest_count: z.union([z.string().max(20), z.number()]).optional(),
  fee: optionalMoney,
  needs: longText.optional(),
  notes: longText.optional(),
  schedule: z.array(scheduleRow).max(40).optional(),
  lead_source: leadSource.optional(),
  referrer_name: shortText.optional(),
  channel_handle: shortText.optional(),
  hold_expires_at: instant.nullable().optional(),
  decision_deadline: instant.nullable().optional(),
  last_contact_at: instant.optional(),
  next_follow_up_at: instant.nullable().optional(),
  travel_miles: z.number().min(0).max(10_000).optional(),
  travel_fee: optionalMoney,
  load_in_at: instant.optional(),
  load_in_contact: shortText.optional(),
  setup_at: instant.optional(),
  balance_due_at: instant.optional(),
  deposit_amount: optionalMoney,
  quote_status: z.enum(["none", "draft", "sent", "accepted", "declined"]).optional(),
  approved_by: z.literal("rohan").optional(),
}).strip();

/* ---------------- inquiries ---------------- */

export const createInquiry = z.object({
  client: z.object({
    name,
    email: email.optional(),
    phone: phone.optional(),
    channel_handle: shortText.optional(),
    referrer_name: shortText.optional(),
    preferred_contact: preferredContact.optional(),
  }),
  gig: z.object({
    title: name.optional(),
    type: shortText.optional(),
    date: localDate.optional(),
    end_date: localDate.optional(),
    start_time: hhmm.optional(),
    end_time: hhmm.optional(),
    venue: shortText.optional(),
    guest_count: z.union([z.string().max(20), z.number()]).optional(),
    notes: longText.optional(),
  }).optional(),
  lead_source: leadSource,
  communication: z.object({
    channel: channel,
    direction: direction.default("inbound"),
    summary: shortText,
    body: longText.optional(),
    occurred_at: instant.optional(),
    external_ref: shortText.optional(),
  }).optional(),
}).strip();

/* ---------------- packages ---------------- */

export const createPackage = z.object({
  name,
  description: longText.optional(),
  price: optionalMoney,
  pricing_status: z.enum(["set", "tbd", "included"]).optional(),
  is_included: z.boolean().optional(),
  included_in_package_id: z.string().optional(),
  standalone_price: optionalMoney,
  event_types: z.array(shortText).max(20).optional(),
  active: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(9999).optional(),
  qty: z.number().int().min(1).max(999).optional(),
  includes: z.array(z.object({ name: shortText, qty: z.number().int().min(1).max(999).default(1) })).max(50).optional(),
}).strip();

export const updatePackage = createPackage.partial().strip();

/* ---------------- quotes ---------------- */

export const buildQuoteInput = z.object({
  lines: z.array(z.object({
    package_id: z.string().optional(),
    name: shortText.optional(),
    qty: z.number().int().min(1).max(999).default(1),
    unit_price: optionalMoney,
    is_included: z.boolean().optional(),
  })).min(1).max(100),
  discount: money.optional(),
  nonstandard_terms: z.boolean().optional(),
  notes: longText.optional(),
}).strip();

/* ---------------- invoices ---------------- */

const invoiceItem = z.object({
  section: shortText.optional(),
  name,
  qty: z.number().min(0).max(9999).default(1),
  price: money.default(0),
  is_included: z.boolean().optional(),
  included_in_package_id: z.string().optional(),
  includes: z.array(z.object({ name: shortText, qty: z.number().int().min(1).max(999).default(1) })).max(50).optional(),
});

export const createInvoice = z.object({
  client_id: z.string().min(1),
  gig_id: z.string().optional(),
  number: z.string().trim().max(40).optional(),
  status: z.enum(["draft", "sent"]).optional(),
  issue_date: localDate.optional(),
  due_date: localDate.optional(),
  tax_rate: z.number().min(0).max(100).optional(),
  notes: longText.optional(),
  hotel_clause: z.boolean().optional(),
  items: z.array(invoiceItem).min(1).max(200),
  discounts: z.array(z.object({ name: shortText, amount: money })).max(20).optional(),
  from_quote: z.boolean().optional(),
  approved_by: z.literal("rohan").optional(),
}).strip().refine(
  v => !(v.issue_date && v.due_date) || v.due_date >= v.issue_date,
  { message: "due_date must not be before issue_date", path: ["due_date"] },
);

export const updateInvoice = z.object({
  status: z.enum(["draft", "sent", "paid"]).optional(),
  issue_date: localDate.optional(),
  due_date: localDate.optional(),
  notes: longText.optional(),
  gig_id: z.string().nullable().optional(),
  method: paymentMethod.optional(),
  approved_by: z.literal("rohan").optional(),
}).strip();

export const recordPayment = z.object({
  amount: z.number().finite().gt(0, "must be more than zero").max(10_000_000),
  method: paymentMethod.default("other"),
  received_at: localDate.optional(),
  note: shortText.optional(),
}).strip();

/* ---------------- contracts ---------------- */

export const createContract = z.object({
  gig_id: z.string().min(1),
  invoice_id: z.string().optional(),
  title: shortText.optional(),
  fee: optionalMoney,
  deposit_type: z.enum(["percent", "flat"]).optional(),
  deposit_value: money.optional(),
  overtime_rate: optionalMoney,
  cancel_days: z.number().int().min(0).max(365).optional(),
  cancel_percent: z.number().min(0).max(100).optional(),
  hotel_required: z.boolean().optional(),
  sections: z.array(z.object({ heading: shortText, body: longText })).max(40).optional(),
  approved_by: z.literal("rohan").optional(),
}).strip();

export const updateContract = createContract.partial().omit({ gig_id: true }).strip();

/* ---------------- communications ---------------- */

export const createCommunication = z.object({
  client_id: z.string().min(1),
  gig_id: z.string().optional(),
  channel,
  direction,
  summary: shortText,
  body: longText.optional(),
  occurred_at: instant.optional(),
  external_ref: shortText.optional(),
  set_last_contact: z.boolean().default(true),
  next_follow_up_at: instant.nullable().optional(),
}).strip();

/* ---------------- send ---------------- */

export const sendRequest = z.object({
  approved_by: z.literal("rohan").optional(),
  note: shortText.optional(),
}).strip();

/* ---------------- settings ---------------- */

export const updateSettings = z.object({
  business_name: shortText.optional(),
  owner_name: shortText.optional(),
  email: email.optional(),
  phone: phone.optional(),
  deposit: z.object({ type: z.enum(["percent", "flat"]), value: money }).optional(),
  overtime_rate: money.optional(),
  cancel_days: z.number().int().min(0).max(365).optional(),
  cancel_percent: z.number().min(0).max(100).optional(),
  payment_methods: z.array(shortText).max(10).optional(),
  payment_instructions: longText.optional(),
  default_due_days: z.number().int().min(0).max(365).optional(),
  invoice_prefix: z.string().trim().max(10).optional(),
  contract_prefix: z.string().trim().max(10).optional(),
  follow_up_cadence: z.object({ inquiry_days: z.array(z.number().int().min(0).max(365)).min(1).max(10) }).optional(),
  stale_inquiry_days: z.number().int().min(1).max(365).optional(),
  hold_duration_days: z.number().int().min(1).max(365).optional(),
  require_approval_to_send: z.boolean().optional(),
  tax_rate: z.number().min(0).max(100).optional(),
  calendly_url: z.string().trim().max(500).optional(),
  public_inquiries_enabled: z.boolean().optional(),
}).strip();

/* ---------------- webhooks ---------------- */

export const EVENT_TYPES = [
  "inquiry.created", "gig.status_changed", "hold.expiring", "quote.sent",
  "contract.sent", "contract.signed", "invoice.sent", "invoice.paid",
  "invoice.overdue", "follow_up.due", "client.contact_updated",
] as const;

export const createWebhook = z.object({
  url: z.string().url().max(500).refine(u => u.startsWith("https://"), "must be https"),
  events: z.array(z.enum(EVENT_TYPES)).min(1),
  secret: z.string().min(16).max(200).optional(),
  active: z.boolean().default(true),
}).strip();

/* ---------------- query parameters ---------------- */

export const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
  updated_since: instant.optional(),
});

export const availabilityQuery = z.object({
  date: localDate,
  start: hhmm.optional(),
  end: hhmm.optional(),
  buffer_minutes: z.coerce.number().int().min(0).max(1440).default(0),
});

/** zod issues → the `fields` map the error contract promises. */
export function fieldErrors(err: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of err.issues) {
    const path = issue.path.length ? issue.path.join(".") : "_";
    if (!out[path]) out[path] = issue.message;
  }
  return out;
}

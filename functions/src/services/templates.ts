/* Message wording, stored once and filled in per client.

   Defaults live here; Rohan's own versions are kept in
   `settings.emailTemplates` and win. A preview only ever returns text:
   nothing in this file can send anything. */

import { notFound, unprocessable } from "../errors";
import { depositCents, depositRule, invoiceBalanceCents, invoiceStatus, invoiceTotalCents } from "../domain";
import { contractLink, fmtDate, fmtDateRange, fmtTime, money, quoteLink } from "../documents";
import { toCents, toDollars } from "../money";
import { previewTemplate, updateTemplate } from "../schemas";
import { audit, live, loadAccount, parseBody, requireScope, today, type Ctx } from "./context";

interface Template { name: string; subject: string; body: string }

const signoff = "\n\n{{owner_name}}\n{{business_name}}";
const T = (name: string, subject: string, body: string): Template => ({ name, subject, body: body + signoff });

export const DEFAULT_TEMPLATES: Record<string, Template> = {
  first_reply: T("First reply", "Thanks for reaching out, {{client_first_name}}!",
    "Hi {{client_first_name}},\n\nThank you for reaching out about your {{event_type}}. I'd love to hear more.\n\n{{contact_request}}"),
  quote: T("Quote", "Your quote for {{event_title}}",
    "Hi {{client_first_name}},\n\nHere is your quote for {{event_title}} on {{event_date}}:\n{{quote_link}}\n\nThe total is {{quote_total}}. A deposit of {{deposit_due}} secures the date.\n\nLet me know if you'd like anything changed."),
  hold_confirmation: T("Hold confirmation", "I'm holding {{event_date}} for you",
    "Hi {{client_first_name}},\n\nI'm holding {{event_date}} for {{event_title}} until {{hold_expires}}. The signed contract and the deposit confirm the booking."),
  contract_invoice: T("Contract and invoice", "Your contract and invoice for {{event_title}}",
    "Hi {{client_first_name}},\n\nYour contract is ready to read and sign:\n{{contract_link}}\n\nAnd here is your invoice:\n{{invoice_link}}\n\nA deposit of {{deposit_due}} secures the date.\n\n{{payment_instructions}}"),
  follow_up_1: T("Follow-up, first", "Checking in about {{event_title}}",
    "Hi {{client_first_name}},\n\nJust checking in about {{event_title}}. Do you have any questions I can answer?"),
  follow_up_2: T("Follow-up, second", "Still thinking about {{event_title}}?",
    "Hi {{client_first_name}},\n\nI wanted to follow up on {{event_title}}. {{event_date}} is still open on my side; tell me if you'd like me to hold it."),
  follow_up_3: T("Follow-up, last", "Shall I keep {{event_date}} open?",
    "Hi {{client_first_name}},\n\nThis is my last note about {{event_title}}. If your plans have changed, no problem at all. If you'd still like to go ahead, just reply here."),
  payment_reminder: T("Payment reminder", "Reminder: invoice {{invoice_number}}",
    "Hi {{client_first_name}},\n\nA friendly reminder that {{invoice_balance}} on invoice {{invoice_number}} is due {{invoice_due_date}}:\n{{invoice_link}}\n\n{{payment_instructions}}"),
  week_of: T("Week-of logistics", "This week: {{event_title}}",
    "Hi {{client_first_name}},\n\nLooking forward to {{event_title}} on {{event_date}} at {{event_time}}, {{event_venue}}.\n\nCould you confirm the timeline, the load-in details, and who to call on the day?"),
  thank_you: T("Thank you and review", "Thank you, {{client_first_name}}!",
    "Hi {{client_first_name}},\n\nThank you for having me at {{event_title}}. It was a pleasure.\n\nIf you have a minute, a short review would mean a lot."),
};

function current(settings: { emailTemplates?: Record<string, { subject: string; body: string }> }, id: string) {
  const base = Object.hasOwn(DEFAULT_TEMPLATES, id) ? DEFAULT_TEMPLATES[id] : undefined;
  if (!base) throw notFound("Template");
  const own = settings.emailTemplates?.[id];
  return { id, name: base.name, subject: own?.subject ?? base.subject, body: own?.body ?? base.body, customised: !!own };
}

const placeholders = (text: string) => [...new Set([...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map(m => m[1]))];

export async function listTemplates(ctx: Ctx) {
  requireScope(ctx, "read");
  const { settings } = await loadAccount(ctx);
  return {
    data: Object.keys(DEFAULT_TEMPLATES).map(id => {
      const t = current(settings ?? {}, id);
      return { ...t, variables: placeholders(t.subject + t.body) };
    }),
    nextCursor: null,
  };
}

export async function updateTemplateRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "admin");
  const input = parseBody(ctx, updateTemplate, body);
  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const s = account.settings ??= {};
    current(s, id);
    s.emailTemplates = { ...s.emailTemplates, [id]: { subject: input.subject, body: input.body } };
    return current(s, id);
  });
  await audit(ctx, "update", "template", id, { fields: ["subject", "body"] });
  return { template: out };
}

export async function previewTemplateRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "read");
  const input = parseBody(ctx, previewTemplate, body);
  const account = await loadAccount(ctx);
  const s = account.settings ?? {};
  const t = current(s, id);

  const find = <X extends { id: string; deletedAt?: string }>(rows: X[] | undefined, key: string | undefined, what: string) => {
    if (!key) return undefined;
    const row = live(rows).find(r => r.id === key);
    if (!row) throw notFound(what);
    return row;
  };
  const inv0 = find(account.invoices, input.invoice_id, "Invoice");
  const ct0 = find(account.contracts, input.contract_id, "Contract");
  const gig = find(account.events, input.gig_id ?? inv0?.eventId ?? ct0?.eventId, "Gig");
  const inv = inv0 ?? live(account.invoices).filter(i => gig && i.eventId === gig.id).at(-1);
  const ct = ct0 ?? live(account.contracts).filter(c => gig && c.eventId === gig.id && c.status !== "void").at(-1);
  const client = find(account.clients, input.client_id ?? gig?.clientId ?? inv0?.clientId, "Client");
  if (client && [gig, inv, ct].some(x => x && x.clientId !== client.id)) {
    throw unprocessable("Those records belong to different clients.");
  }

  const total = inv ? invoiceTotalCents(inv) : gig?.quoteAmount != null ? toCents(gig.quoteAmount) : undefined;
  const deposit = inv?.depositDue ?? gig?.depositAmount ?? (total === undefined ? undefined : toDollars(depositCents(total, depositRule(s))));
  // Email first, phone second: the contract and invoice go by email.
  const contactRequest = !client?.email
    ? `What's the best email address for you? That's where I'll send the contract and invoice.${client?.phone ? "" : " A phone number would help too."}`
    : !client.phone ? "What's the best phone number to reach you on?" : "When would be a good time to talk it through?";

  const values: Record<string, string | null | undefined> = {
    client_name: client?.name,
    client_first_name: client?.name.trim().split(/\s+/)[0],
    contact_request: contactRequest,
    event_title: gig?.title, event_type: gig?.type || (gig ? "event" : undefined),
    event_date: gig && !gig.dateTbd ? fmtDateRange(gig.date, gig.endDate) : undefined,
    event_time: gig?.startTime ? fmtTime(gig.startTime) : undefined,
    event_venue: gig?.venue,
    hold_expires: gig?.holdExpiresAt ? fmtDate(gig.holdExpiresAt.slice(0, 10)) : undefined,
    quote_total: gig?.quoteAmount != null ? money(s, gig.quoteAmount) : undefined,
    quote_link: quoteLink(gig?.quoteShare),
    deposit_due: deposit === undefined ? undefined : money(s, deposit),
    contract_link: contractLink(ct?.share),
    invoice_number: inv?.number,
    invoice_total: inv ? money(s, toDollars(invoiceTotalCents(inv))) : undefined,
    invoice_balance: inv ? money(s, toDollars(invoiceBalanceCents(inv))) : undefined,
    invoice_due_date: inv ? fmtDate(inv.dueDate) : undefined,
    invoice_status: inv ? invoiceStatus(inv, today(ctx)) : undefined,
    invoice_link: quoteLink(inv?.share),
    payment_instructions: s.paymentInstructions,
    business_name: s.businessName, owner_name: s.ownerName,
    ...input.variables,
  };

  // An unfilled placeholder stays visible and is listed, so a message
  // with a hole in it is noticed before anyone copies it out.
  const fill = (text: string) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, k) => (Object.hasOwn(values, k) && values[k]) || whole);
  const missing = placeholders(t.subject + t.body).filter(k => !(Object.hasOwn(values, k) && values[k]));
  return {
    template_id: id, to: client?.email || null,
    subject: fill(t.subject), body: fill(t.body),
    missing_variables: missing, ready: missing.length === 0 && !!client?.email, sent: false,
  };
}

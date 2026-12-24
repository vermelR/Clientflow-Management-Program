/* MCP tools.

   Each tool is a name, a JSON schema and a call into the SAME service
   function the HTTP route uses. There is no second implementation of
   anything, so a gate cannot be enforced in one place and forgotten in
   the other — the scope checks and approval gates live inside the
   services, below both. */

import type { Ctx } from "../services/context";
import * as clients from "../services/clients";
import * as gigs from "../services/gigs";
import * as catalog from "../services/catalog";
import * as billing from "../services/billing";
import * as ops from "../services/ops";

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Whether this tool is offered at all. Send/book tools are off by default. */
  enabledByDefault: boolean;
  /** Changes something, so it takes an idempotency_key. */
  writes?: boolean;
  run: (ctx: Ctx, args: Record<string, unknown>) => Promise<unknown>;
  example?: Record<string, unknown>;
}

const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const int = (description: string) => ({ type: "integer", description });
const bool = (description: string) => ({ type: "boolean", description });

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
});

const CATALOGUE: McpTool[] = [
  {
    name: "search_clients",
    description: "Find clients by name, email, company or Instagram handle. Use this before creating anyone, to avoid a duplicate.",
    inputSchema: obj({
      search: str("Text to match against name, email, company or handle."),
      lead_source: { ...str("Filter by where they came from."), enum: ["referral", "text", "instagram", "email", "website", "other"] },
      has_email: bool("Only clients who do (true) or do not (false) have an email on file."),
      limit: int("Up to 200. Default 50."),
    }),
    enabledByDefault: true,
    example: { search: "verma" },
    run: (ctx, a) => clients.listClients(ctx, a),
  },
  {
    name: "get_client",
    description: "One client with their gigs, invoices, lifetime paid and what is still open.",
    inputSchema: obj({ id: str("The client's id.") }, ["id"]),
    enabledByDefault: true,
    run: (ctx, a) => clients.getClient(ctx, a.id as string),
  },
  {
    name: "create_client",
    description: "Add a client. Refuses with the existing client's id if the email, phone or handle is already on file, so retries are safe.",
    inputSchema: obj({
      name: str("Their name."),
      email: str("Email — the priority for contracts and invoices."),
      phone: str("Phone number."),
      lead_source: { ...str("Where they came from."), enum: ["referral", "text", "instagram", "email", "website", "other"] },
      referrer_name: str("Who referred them, if it was a referral."),
      channel_handle: str("Instagram handle or similar."),
      notes: str("Anything worth remembering."),
    }, ["name"]),
    enabledByDefault: true,
    example: { name: "Rhea Kapoor", lead_source: "referral", referrer_name: "Anita Verma" },
    run: (ctx, a) => clients.createClientRecord(ctx, a),
  },
  {
    name: "update_client_contact",
    description: "Record contact details when someone replies. Ask for an email first — that is what the contract and invoice need — and a phone number second.",
    inputSchema: obj({
      id: str("The client's id."),
      email: str("Their email address."),
      phone: str("Their phone number."),
      preferred_contact: { ...str("How they would rather be reached."), enum: ["email", "phone", "instagram", "text"] },
      next_follow_up_at: str("ISO 8601 timestamp for the next nudge."),
    }, ["id"]),
    enabledByDefault: true,
    run: (ctx, a) => {
      const { id, ...rest } = a;
      return clients.updateClientRecord(ctx, id as string, rest);
    },
  },
  {
    name: "create_inquiry",
    description:
      "The front door for a new enquiry — a forwarded text, an Instagram DM, a referral. In one step it finds or creates the client, opens an inquiry gig, logs the first message and sets the first follow-up. Safe to retry: pass the same idempotency_key and nothing is duplicated. Tells you what contact details are missing.",
    inputSchema: obj({
      client: obj({
        name: str("Their name."),
        email: str("Email, if they gave one."),
        phone: str("Phone, if they gave one."),
        channel_handle: str("Instagram handle, if that is how they wrote."),
        referrer_name: str("Who referred them."),
      }, ["name"]),
      gig: obj({
        title: str("A short title. One is made up if you leave it out."),
        type: str("Reception, Haldi, Baraat, Sangeet, Corporate…"),
        date: str("The event date, YYYY-MM-DD. Leave it out if they have not said."),
        venue: str("Venue, if known."),
        guest_count: str("Rough headcount, if mentioned."),
        notes: str("Anything else they said."),
      }),
      lead_source: { ...str("How it arrived."), enum: ["referral", "text", "instagram", "email", "website", "other"] },
      communication: obj({
        channel: { ...str("Where the message came from."), enum: ["instagram", "text", "email", "call", "in_person", "other"] },
        direction: { ...str("Usually inbound."), enum: ["inbound", "outbound"] },
        summary: str("One line on what they said."),
        body: str("The message itself, if worth keeping."),
      }, ["channel", "summary"]),
      allow_duplicate: bool("True only if this client really is asking about a second event of the same kind on the same date."),
    }, ["client", "lead_source"]),
    enabledByDefault: true,
    example: {
      client: { name: "Rhea Kapoor", referrer_name: "Anita Verma" },
      lead_source: "referral",
      gig: { type: "Wedding", date: "2027-11-20" },
      communication: { channel: "text", summary: "Asked about a November wedding", direction: "inbound" },
    },
    run: (ctx, a) => gigs.createInquiryRecord(ctx, a),
  },
  {
    name: "list_gigs",
    description: "Gigs and enquiries, filtered by status, client or date range.",
    inputSchema: obj({
      status: { ...str("Pipeline stage."), enum: ["inquiry", "hold", "booked", "completed", "cancelled"] },
      client_id: str("Only this client's gigs."),
      date_from: str("YYYY-MM-DD — gigs ending on or after this."),
      date_to: str("YYYY-MM-DD — gigs starting on or before this."),
      needs_approval: bool("Only gigs flagged for Rohan."),
      limit: int("Up to 200. Default 50."),
    }),
    enabledByDefault: true,
    run: (ctx, a) => gigs.listGigs(ctx, a),
  },
  {
    name: "get_gig",
    description: "One gig with its client, money, contract and invoice state, recent messages and the next actions worth taking.",
    inputSchema: obj({ id: str("The gig's id.") }, ["id"]),
    enabledByDefault: true,
    run: (ctx, a) => gigs.getGig(ctx, a.id as string),
  },
  {
    name: "update_gig",
    description:
      "Change a gig's details or move it along the pipeline (inquiry → hold, booked → completed). It cannot book: booking is Rohan's decision, made in the app.",
    inputSchema: obj({
      id: str("The gig's id."),
      status: { ...str("New stage."), enum: ["inquiry", "hold", "completed", "cancelled"] },
      date: str("Event date, YYYY-MM-DD."),
      start_time: str("HH:MM, 24-hour."),
      end_time: str("HH:MM, 24-hour. Earlier than the start means the next morning."),
      venue: str("Venue."),
      guest_count: str("Headcount."),
      fee: num("Fee in dollars. Anything that is not a rate-card price is flagged for Rohan."),
      next_follow_up_at: str("ISO 8601 timestamp for the next nudge."),
      hold_expires_at: str("ISO 8601 timestamp when a hold lapses."),
      notes: str("Notes."),
    }, ["id"]),
    enabledByDefault: true,
    run: (ctx, a) => {
      const { id, ...rest } = a;
      return gigs.updateGigRecord(ctx, id as string, rest);
    },
  },
  {
    name: "check_availability",
    description: "Whether a date and time is free, allowing for setup and load-out time. Holds and bookings block; enquiries do not.",
    inputSchema: obj({
      date: str("YYYY-MM-DD."),
      start: str("HH:MM, 24-hour."),
      end: str("HH:MM, 24-hour."),
      buffer_minutes: int("Setup/load-out either side. 90 is a sensible default for a full rig."),
    }, ["date"]),
    enabledByDefault: true,
    example: { date: "2027-11-20", start: "18:00", end: "23:30", buffer_minutes: 90 },
    run: (ctx, a) => gigs.checkAvailability(ctx, a),
  },
  {
    name: "list_packages",
    description: "The rate card. Items marked `included` are part of a package and shown for value, never sold on their own; items marked `tbd` have no agreed price and must not be quoted.",
    inputSchema: obj({
      active: bool("Only packages still offered."),
      event_type: str("Narrow to a kind of event, e.g. Wedding."),
    }),
    enabledByDefault: true,
    run: (ctx, a) => catalog.listPackages(ctx, a),
  },
  {
    name: "quote_gig",
    description:
      "Build and save a quote on a gig from rate-card packages. Returns the lines, subtotal, deposit and balance. Anything off the rate card, discounted or unpriced comes back flagged with reasons and is saved as a draft — it is never final and nothing is sent.",
    inputSchema: obj({
      gig_id: str("The gig to quote."),
      lines: {
        type: "array",
        description: "The packages to include.",
        items: obj({
          package_id: str("The package's id from list_packages."),
          qty: int("How many. Default 1."),
          unit_price: num("Only to override the rate card — this always needs Rohan's approval."),
        }, ["package_id"]),
      },
      discount: num("A discount in dollars. Always needs approval."),
    }, ["gig_id", "lines"]),
    enabledByDefault: true,
    example: { gig_id: "abc123", lines: [{ package_id: "pk-reception" }, { package_id: "pk-djmc" }] },
    run: (ctx, a) => catalog.quoteGig(ctx, a.gig_id as string, { lines: a.lines, discount: a.discount }),
  },
  {
    name: "prepare_booking_bundle",
    description:
      "From a gig's saved quote, prepare the contract and the invoice (with the deposit stated on it) as drafts, and return a checklist of what still needs Rohan before anything can go out. Prepares only — it never sends.",
    inputSchema: obj({ gig_id: str("The gig to prepare.") }, ["gig_id"]),
    enabledByDefault: true,
    run: (ctx, a) => billing.prepareBookingBundle(ctx, a.gig_id as string),
  },
  {
    name: "list_needs_attention",
    description:
      "What actually needs Rohan: overdue invoices, unsigned contracts, stale enquiries, holds about to lapse, gigs missing an email or phone number, balances due soon, follow-ups due. Sorted worst first, each with a suggested next action. This is the one to call when asked what needs doing.",
    inputSchema: obj({
      severity: { ...str("Only this severity."), enum: ["critical", "high", "medium", "low"] },
      limit: int("Cap the list."),
    }),
    enabledByDefault: true,
    run: (ctx, a) => ops.needsAttention(ctx, a),
  },
  {
    name: "list_follow_ups_due",
    description: "Everything whose follow-up date has arrived, each with the client, the gig, recent messages and any open invoice — enough to draft the message without another call.",
    inputSchema: obj({ before: str("ISO 8601 timestamp. Defaults to now.") }),
    enabledByDefault: true,
    run: (ctx, a) => ops.followUpsDue(ctx, a),
  },
  {
    name: "log_communication",
    description: "Record that a conversation happened, and optionally set the next follow-up date.",
    inputSchema: obj({
      client_id: str("Who it was with."),
      gig_id: str("The gig it concerned, if any."),
      channel: { ...str("Where."), enum: ["instagram", "text", "email", "call", "in_person", "other"] },
      direction: { ...str("Which way."), enum: ["inbound", "outbound"] },
      summary: str("One line."),
      body: str("The message, if worth keeping."),
      next_follow_up_at: str("ISO 8601 timestamp for the next nudge."),
    }, ["client_id", "channel", "direction", "summary"]),
    enabledByDefault: true,
    run: (ctx, a) => clients.logCommunication(ctx, a),
  },
  {
    name: "list_communications",
    description: "The message history for a client or a gig.",
    inputSchema: obj({
      client_id: str("Filter by client."),
      gig_id: str("Filter by gig."),
      since: str("ISO 8601 timestamp."),
      limit: int("Up to 200. Default 50."),
    }),
    enabledByDefault: true,
    run: (ctx, a) => clients.listCommunications(ctx, a),
  },
  {
    name: "get_dashboard_summary",
    description: "Counts and money totals for the year: collected, outstanding, costs, what is kept, and how many things need attention.",
    inputSchema: obj({}),
    enabledByDefault: true,
    run: ctx => ops.dashboardSummary(ctx),
  },

  /* ---- Off by default. These reach a client or commit Rohan. ---- */

  {
    name: "send_quote",
    description: "Publish a quote's live link for the client. Returns the link; it does not email it. Needs a key with the `send` scope AND approved_by \"rohan\".",
    inputSchema: obj({ gig_id: str("The gig."), approved_by: { ...str('Must be "rohan".'), enum: ["rohan"] } }, ["gig_id"]),
    enabledByDefault: false,
    run: (ctx, a) => billing.sendQuote(ctx, a.gig_id as string, a),
  },
  {
    name: "send_contract",
    description: "Publish a contract's signing link. Returns the link; it does not email it. Needs the `send` scope AND approved_by \"rohan\".",
    inputSchema: obj({ contract_id: str("The contract."), approved_by: { ...str('Must be "rohan".'), enum: ["rohan"] } }, ["contract_id"]),
    enabledByDefault: false,
    run: (ctx, a) => billing.sendContract(ctx, a.contract_id as string, a),
  },
  {
    name: "send_invoice",
    description: "Publish an invoice's live link. Returns the link; it does not email it. Needs the `send` scope AND approved_by \"rohan\".",
    inputSchema: obj({ invoice_id: str("The invoice."), approved_by: { ...str('Must be "rohan".'), enum: ["rohan"] } }, ["invoice_id"]),
    enabledByDefault: false,
    run: (ctx, a) => billing.sendInvoice(ctx, a.invoice_id as string, a),
  },
  {
    name: "mark_booked",
    description: "Move a gig to booked. Needs approved_by \"rohan\" or an admin key.",
    inputSchema: obj({ gig_id: str("The gig."), approved_by: { ...str('Must be "rohan".'), enum: ["rohan"] } }, ["gig_id", "approved_by"]),
    enabledByDefault: false,
    run: (ctx, a) => gigs.updateGigRecord(ctx, a.gig_id as string, { status: "booked", approved_by: a.approved_by }),
  },
];

const WRITES = /^(create|update|log|quote|prepare|send|mark)_/;

export const TOOLS: McpTool[] = CATALOGUE.map(t => {
  if (!WRITES.test(t.name)) return t;
  const schema = t.inputSchema as { properties: Record<string, unknown> };
  return {
    ...t, writes: true,
    inputSchema: {
      ...schema,
      properties: { ...schema.properties, idempotency_key: str("Any string unique to this action. Send the same one when retrying, and nothing happens twice.") },
    },
  };
});

/** Muse's default set: everything that prepares, nothing that sends. */
export const defaultTools = () => TOOLS.filter(t => t.enabledByDefault);

export const toolByName = (name: string) => TOOLS.find(t => t.name === name);

interface Schema { type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[] }

/** Checks arguments against a tool's own schema before anything runs. An
    unknown argument is an error here: an agent that guesses a name should
    hear so, not see it dropped. */
export function argumentProblems(schema: Schema, value: unknown, at = ""): string[] {
  const where = at || "arguments";
  const ok = schema.type === "array" ? Array.isArray(value)
    : schema.type === "object" ? !!value && typeof value === "object" && !Array.isArray(value)
    : schema.type === "integer" ? Number.isInteger(value)
    : typeof value === schema.type;
  if (!ok) return [`${where} must be ${schema.type === "array" || schema.type === "object" || schema.type === "integer" ? "an" : "a"} ${schema.type}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${where} must be one of ${schema.enum.join(", ")}`];
  if (schema.type === "array") return (value as unknown[]).flatMap((v, i) => argumentProblems(schema.items ?? {}, v, `${at}[${i}]`));
  if (schema.type !== "object") return [];
  const given = value as Record<string, unknown>, props = schema.properties ?? {};
  const path = (k: string) => (at ? `${at}.${k}` : k);
  return [
    ...(schema.required ?? []).filter(k => given[k] === undefined).map(k => `${path(k)} is required`),
    ...Object.entries(given).filter(([, v]) => v !== undefined)
      .flatMap(([k, v]) => (Object.hasOwn(props, k) ? argumentProblems(props[k], v, path(k)) : [`${path(k)} is not a known argument`])),
  ];
}

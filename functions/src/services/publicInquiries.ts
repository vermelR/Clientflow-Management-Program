/* The one endpoint a stranger may call: a website enquiry form.

   Off unless BOTH the deployment names an account
   (DJCF_PUBLIC_INQUIRY_UID) and that account's settings switch it on.
   It answers every accepted submission identically, so it can never be
   used to find out who is already a client. */

import { ApiError, notFound } from "../errors";
import { execute } from "../execute";
import { publicInquiry } from "../schemas";
import type { Store } from "../store";
import type { DomainEvent } from "./context";
import { createInquiryRecord } from "./gigs";

export type BotCheck = (token: string | undefined, ip: string | undefined) => Promise<boolean>;

/** Cloudflare Turnstile, used only when a secret is configured. */
export const turnstile = (secret: string): BotCheck => async (token, ip) => {
  if (!token) return false;
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST", signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
  });
  return ((await res.json()) as { success?: boolean }).success === true;
};

export const THANKS = { received: true, message: "Thanks. We'll be in touch soon." };

export async function submitPublicInquiry(
  opts: { store: Store; uid?: string; now: Date; requestId: string; ip?: string; botCheck?: BotCheck },
  body: unknown,
): Promise<DomainEvent[]> {
  const account = opts.uid ? await opts.store.readAccount(opts.uid) : null;
  if (!opts.uid || account?.settings?.publicInquiriesEnabled !== true) throw notFound("Page");

  const input = publicInquiry.parse(body ?? {});
  if (input.website) return [];     // the honeypot: look successful, save nothing
  if (opts.botCheck && !(await opts.botCheck(input.turnstile_token, opts.ip))) {
    throw new ApiError("forbidden_scope", "The spam check did not pass. Reload the page and try again.", { meta: { code_detail: "bot_check_failed" } });
  }

  try {
    const out = await execute({
      store: opts.store, now: opts.now, requestId: opts.requestId,
      auth: { uid: opts.uid, actor: "system", keyName: "website form", scopes: ["write"] },
    }, async ctx => ({
      status: 201,
      body: await createInquiryRecord(ctx, {
        client: { name: input.name, email: input.email, phone: input.phone },
        lead_source: "website",
        gig: {
          type: input.event_type, date: input.date, venue: input.venue,
          guest_count: input.guest_count, notes: input.message,
        },
        communication: { channel: "other", direction: "inbound", summary: "Website enquiry form", body: input.message },
      }, { fromStranger: true }),
    }));
    return out.events;
  } catch (e) {
    // "You already have this enquiry" would tell a stranger who is a client.
    if (e instanceof ApiError && e.code === "conflict") return [];
    throw e;
  }
}

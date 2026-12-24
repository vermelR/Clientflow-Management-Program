import type { z } from "zod";
import { ApiError } from "../errors";
import { requireApprovalToSend } from "../domain";
import type { Store } from "../store";
import { newRecordId } from "../ids";
import { toInstant, todayLocal, type LocalDate } from "../time";
import type { Account, Actor, AuditEntry, Scope } from "../types";

/** Everything a service needs about who is asking and when. */
export interface Ctx {
  uid: string;
  actor: Actor;
  keyName?: string;
  scopes: Scope[];
  store: Store;
  now: Date;
  requestId: string;
  /** Collected during a request and emitted after it commits. */
  events: DomainEvent[];
  /** Fields the caller sent that this API does not know, by path. */
  ignored: string[];
}

/** Validate a body, and remember what was dropped so the caller hears
    about it (`ignored_fields`) instead of assuming it was saved. */
export function parseBody<S extends z.ZodType>(ctx: Ctx, schema: S, body: unknown): z.output<S> {
  const parsed = schema.parse(body ?? {});
  noteIgnored(ctx.ignored, body, parsed, "");
  return parsed;
}

function noteIgnored(out: string[], sent: unknown, kept: unknown, path: string): void {
  if (Array.isArray(sent) && Array.isArray(kept)) {
    sent.forEach((v, i) => noteIgnored(out, v, kept[i], `${path}[${i}]`));
  } else if (sent && kept && typeof sent === "object" && typeof kept === "object") {
    for (const [k, v] of Object.entries(sent)) {
      const at = path ? `${path}.${k}` : k;
      if (v === undefined) continue;
      if (!Object.hasOwn(kept, k)) { if (out.length < 50) out.push(at); }
      else noteIgnored(out, v, (kept as Record<string, unknown>)[k], at);
    }
  }
}

export interface DomainEvent {
  id: string;
  type: string;
  occurredAt: string;
  resource: { type: string; id: string };
  data: Record<string, unknown>;
}

export const today = (ctx: Ctx): LocalDate => todayLocal(ctx.now);

export function requireScope(ctx: Ctx, scope: Scope): void {
  // `admin` is a superset of everything; it is granted deliberately and rarely.
  if (ctx.scopes.includes(scope) || ctx.scopes.includes("admin")) return;
  throw new ApiError("forbidden_scope", `This key does not have the "${scope}" scope.`, {
    meta: { required_scope: scope, key_scopes: ctx.scopes },
  });
}

export const hasScope = (ctx: Ctx, scope: Scope): boolean =>
  ctx.scopes.includes(scope) || ctx.scopes.includes("admin");

export function emit(ctx: Ctx, type: string, resource: { type: string; id: string }, data: Record<string, unknown> = {}): void {
  ctx.events.push({ id: newRecordId(), type, occurredAt: toInstant(ctx.now), resource, data });
}

/* ---------------- Audit ----------------
   Every write says who did it and what changed. Values are recorded for
   fields that are safe to keep; anything that could carry a client's
   contact details is reduced to the field name alone. */

const PII_FIELDS = new Set([
  "email", "phone", "plannerEmail", "channelHandle", "address", "body",
  "summary", "notes", "loadInContact", "clientEmail", "name", "referrerName",
]);

export function redact(obj: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = PII_FIELDS.has(k) ? "[redacted]" : v;
  }
  return out;
}

export async function audit(
  ctx: Ctx,
  action: string,
  resource: string,
  resourceId: string,
  change?: { before?: Record<string, unknown>; after?: Record<string, unknown>; fields?: string[] },
): Promise<void> {
  const entry: AuditEntry = {
    id: newRecordId(),
    at: toInstant(ctx.now),
    actor: ctx.actor,
    keyName: ctx.keyName,
    resource,
    resourceId,
    action,
    fields: change?.fields,
    before: redact(change?.before),
    after: redact(change?.after),
    requestId: ctx.requestId,
  };
  await ctx.store.appendAudit(ctx.uid, entry);
}

/** The field names that actually changed, for the audit trail. */
export function changedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
}

export async function loadAccount(ctx: Ctx): Promise<Account> {
  const account = await ctx.store.readAccount(ctx.uid);
  if (!account) throw new ApiError("not_found", "This key's account has no data yet. Sign in to the app once to create it.");
  return account;
}

/** Live records only: soft-deleted ones stay out of every list by default. */
export const live = <T extends { deletedAt?: string }>(xs: T[] | undefined): T[] =>
  (xs ?? []).filter(x => !x.deletedAt);

/** Widen a typed record for the audit trail's generic field diffing. */
export const asRecord = (v: unknown): Record<string, unknown> => v as Record<string, unknown>;

/** Rohan's say-so: named in the request, or an admin key, which only he holds. */
export const isApproved = (ctx: Ctx, approvedBy: string | undefined): boolean =>
  approvedBy === "rohan" || hasScope(ctx, "admin");

/** The one gate in front of everything a client can see. It needs the
    send scope AND either Rohan's approval or — only once he has switched
    `require_approval_to_send` off — an exact rate-card match. */
export function assertSendAllowed(ctx: Ctx, account: Account, approvedBy: string | undefined, reasons: string[]): void {
  requireScope(ctx, "send");
  if (isApproved(ctx, approvedBy)) return;
  if (!requireApprovalToSend(account.settings ?? {}) && !reasons.length) return;
  throw new ApiError("unprocessable",
    reasons.length ? "This cannot go to the client until Rohan approves it." : "Sending to a client needs Rohan's approval.",
    { meta: {
      code_detail: "approval_required",
      needs_approval_reasons: reasons,
      hint: 'send "approved_by": "rohan" once he has confirmed',
    } });
}

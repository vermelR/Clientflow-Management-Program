import { notFound } from "../errors";
import { DEFAULT_CANCEL_DAYS, DEFAULT_CANCEL_PERCENT, DEFAULT_DUE_DAYS, DEFAULT_OVERTIME_RATE, numberSetting, computeDashboard, computeNeedsAttention, dueFollowUps, depositRule, describeDeposit, followUpDays, holdDurationDays, requireApprovalToSend, staleInquiryDays } from "../domain";
import { attentionQuery, auditQuery, followUpsQuery, updateSettings } from "../schemas";
import { attentionOut, clientOut, contractOut, dashboardOut, gigOut, invoiceOut, packageOut, communicationOut } from "../shape";
import { hasContractTemplate } from "../documents";
import { toInstant } from "../time";
import { audit, asRecord, changedFields, live, loadAccount, parseBody, requireScope, today, type Ctx } from "./context";

/* ---------------- "only ping Rohan when it matters" ---------------- */

export async function needsAttention(ctx: Ctx, query: unknown = {}) {
  requireScope(ctx, "read");
  const q = attentionQuery.parse(query);
  const account = await loadAccount(ctx);
  let items = computeNeedsAttention(account, today(ctx), ctx.now);
  if (q.severity) items = items.filter(i => i.severity === q.severity);
  if (q.kind) items = items.filter(i => i.kind === q.kind);
  const limited = q.limit ? items.slice(0, q.limit) : items;
  return {
    data: limited.map(attentionOut),
    counts: {
      total: items.length,
      critical: items.filter(i => i.severity === "critical").length,
      high: items.filter(i => i.severity === "high").length,
      medium: items.filter(i => i.severity === "medium").length,
      low: items.filter(i => i.severity === "low").length,
    },
    nextCursor: null,
  };
}

/** Follow-ups carry enough context to draft the message without a second call. */
export async function followUpsDue(ctx: Ctx, query: unknown = {}) {
  requireScope(ctx, "read");
  const q = followUpsQuery.parse(query);
  const account = await loadAccount(ctx);
  const t = today(ctx);
  const items = dueFollowUps(account, ctx.now, q.before);

  const data = await Promise.all(items.map(async item => {
    const client = live(account.clients).find(c => c.id === item.clientId);
    const gig = item.gigId ? live(account.events).find(g => g.id === item.gigId) : undefined;
    const comms = await ctx.store.listCommunications(ctx.uid, {
      clientId: item.clientId, gigId: item.gigId, limit: 3,
    });
    return {
      ...attentionOut(item),
      client: client ? clientOut(client) : null,
      gig: gig ? gigOut(gig, account, t) : null,
      recent_communications: comms.data.map(communicationOut),
      open_invoices: live(account.invoices)
        .filter(i => i.clientId === item.clientId && i.status !== "draft")
        .map(i => invoiceOut(i, t, account.settings))
        .filter(i => i.balance > 0),
    };
  }));

  return { data, nextCursor: null };
}

/* ---------------- dashboard ----------------
   The same computation the app's tiles use, so the headline numbers and
   the sections cannot disagree. */

export async function dashboardSummary(ctx: Ctx) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  return dashboardOut(computeDashboard(account, today(ctx), ctx.now));
}

/* ---------------- settings ---------------- */

export async function getSettings(ctx: Ctx) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  const s = account.settings ?? {};
  const rule = depositRule(s);
  return {
    settings: {
      business_name: s.businessName ?? "",
      owner_name: s.ownerName ?? "",
      email: s.email ?? "",
      phone: s.phone ?? "",
      currency: s.currency ?? "USD",
      tax_rate: Number(s.taxRate) || 0,
      deposit: { type: rule.type, value: rule.value, described: describeDeposit(rule) },
      overtime_rate: numberSetting(s.overtimeRate, DEFAULT_OVERTIME_RATE),
      cancel_days: numberSetting(s.cancelDays, DEFAULT_CANCEL_DAYS),
      cancel_percent: numberSetting(s.cancelPercent, DEFAULT_CANCEL_PERCENT),
      payment_methods: s.paymentMethods ?? ["Venmo", "Zelle", "Check"],
      payment_instructions: s.paymentInstructions ?? "",
      default_due_days: numberSetting(s.defaultDueDays, DEFAULT_DUE_DAYS),
      invoice_prefix: s.invoicePrefix ?? "INV-",
      next_invoice_number: Number(s.nextInvoiceNumber) || 1,
      contract_prefix: s.contractPrefix ?? "AGR-",
      next_contract_number: Number(s.nextContractNumber) || 1,
      follow_up_cadence: { inquiry_days: followUpDays(s) },
      stale_inquiry_days: staleInquiryDays(s),
      hold_duration_days: holdDurationDays(s),
      require_approval_to_send: requireApprovalToSend(s),
      public_inquiries_enabled: s.publicInquiriesEnabled === true,
      calendly_url: s.calendlyUrl ?? "",
      hotel_text: s.hotelText ?? "",
      hotel_required: s.hotelRequired === true,
      address: s.address ?? "",
      scheduled_jobs_enabled: s.scheduledJobsEnabled === true,
      has_contract_template: hasContractTemplate(s),
    },
  };
}

export async function patchSettings(ctx: Ctx, body: unknown) {
  requireScope(ctx, "admin");
  const input = parseBody(ctx, updateSettings, body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const s = account.settings ?? {};
    const before = { ...s };

    const map: Record<string, string> = {
      business_name: "businessName", owner_name: "ownerName", email: "email", phone: "phone",
      overtime_rate: "overtimeRate", cancel_days: "cancelDays", cancel_percent: "cancelPercent",
      payment_methods: "paymentMethods", payment_instructions: "paymentInstructions",
      default_due_days: "defaultDueDays", invoice_prefix: "invoicePrefix",
      contract_prefix: "contractPrefix", stale_inquiry_days: "staleInquiryDays",
      hold_duration_days: "holdDurationDays", require_approval_to_send: "requireApprovalToSend",
      tax_rate: "taxRate", calendly_url: "calendlyUrl",
      public_inquiries_enabled: "publicInquiriesEnabled", scheduled_jobs_enabled: "scheduledJobsEnabled",
      address: "address", hotel_text: "hotelText", hotel_required: "hotelRequired",
    };
    for (const [from, to] of Object.entries(map)) {
      const v = asRecord(input)[from];
      if (v !== undefined) s[to] = v;
    }
    if (input.deposit) s.deposit = input.deposit;
    if (input.follow_up_cadence) s.followUpCadence = { inquiryDays: input.follow_up_cadence.inquiry_days };
    // The numbering counters are never reset from here: doing so would
    // reissue invoice numbers that clients already have.
    account.settings = s;
    return { s, before };
  });

  await audit(ctx, "update", "settings", "settings", {
    fields: changedFields(asRecord(out.before), asRecord(out.s)),
  });
  return getSettings(ctx);
}

/* ---------------- audit log ---------------- */

export async function listAudit(ctx: Ctx, query: unknown) {
  requireScope(ctx, "read");
  const q = auditQuery.parse(query);
  const page = await ctx.store.listAudit(ctx.uid, q);
  return {
    data: page.data.map(e => ({
      id: e.id, at: e.at, actor: e.actor, key_name: e.keyName ?? null,
      resource: e.resource, resource_id: e.resourceId, action: e.action,
      fields: e.fields ?? [], before: e.before ?? null, after: e.after ?? null,
      request_id: e.requestId ?? null,
    })),
    nextCursor: page.nextCursor,
  };
}

/* ---------------- export ---------------- */

/** Everything, including what has been soft-deleted. `account` is the
    stored document itself, field for field: that is the backup. The
    lists beside it are the same records in the API's own shape. */
export async function exportAccount(ctx: Ctx) {
  requireScope(ctx, "admin");
  const account = await loadAccount(ctx);
  const t = today(ctx);
  const communications = [];
  let cursor: string | undefined;
  do {
    const page = await ctx.store.listCommunications(ctx.uid, { limit: 500, cursor });
    communications.push(...page.data.map(communicationOut));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  await audit(ctx, "export", "account", ctx.uid, { fields: [] });

  const lists = {
    clients: (account.clients ?? []).map(clientOut),
    gigs: (account.events ?? []).map(g => gigOut(g, account, t)),
    invoices: (account.invoices ?? []).map(i => invoiceOut(i, t, account.settings)),
    contracts: (account.contracts ?? []).map(contractOut),
    packages: (account.packages ?? []).map(packageOut),
    communications,
  };
  return {
    format: "djclientflow.export.v1",
    exported_at: toInstant(ctx.now),
    owner_uid: ctx.uid,
    counts: Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.length])),
    settings: (await getSettings(ctx)).settings,
    ...lists,
    account,
  };
}

/* ---------------- me ---------------- */

export async function whoAmI(ctx: Ctx) {
  requireScope(ctx, "read");
  const account = await ctx.store.readAccount(ctx.uid);
  if (!account) throw notFound("Account");
  const s = account.settings ?? {};
  return {
    owner: {
      uid: ctx.uid,
      business_name: s.businessName ?? "",
      owner_name: s.ownerName ?? "",
      timezone: "America/New_York",
    },
    key: { name: ctx.keyName ?? null, scopes: ctx.scopes, actor: ctx.actor },
    counts: {
      clients: live(account.clients).length,
      gigs: live(account.events).length,
      invoices: live(account.invoices).length,
      contracts: live(account.contracts).length,
      packages: live(account.packages).length,
    },
  };
}

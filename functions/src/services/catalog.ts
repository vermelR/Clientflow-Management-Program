import { notFound, unprocessable } from "../errors";
import { newRecordId } from "../ids";
import { toDollars } from "../money";
import { buildQuote, depositRule, describeDeposit } from "../domain";
import { createPackage, updatePackage, buildQuoteInput } from "../schemas";
import { packageOut, gigOut } from "../shape";
import { toInstant } from "../time";
import type { Package, QuoteLine } from "../types";
import { audit, asRecord, changedFields, live, loadAccount, requireScope, today, type Ctx } from "./context";

/* ---------------- the rate card ---------------- */

export async function listPackages(ctx: Ctx, q: { active?: boolean; event_type?: string }) {
  requireScope(ctx, "read");
  const account = await loadAccount(ctx);
  let rows = live(account.packages);
  if (q.active !== undefined) rows = rows.filter(p => (p.active !== false) === q.active);
  if (q.event_type) {
    const want = q.event_type.toLowerCase();
    rows = rows.filter(p => {
      const types = p.eventTypes ?? [];
      return types.length === 0 || types.some(t => t.toLowerCase() === want);
    });
  }
  rows = rows.slice().sort((a, b) =>
    (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) || a.name.localeCompare(b.name));
  return { data: rows.map(packageOut), nextCursor: null };
}

export async function createPackageRecord(ctx: Ctx, body: unknown) {
  requireScope(ctx, "admin");
  const input = createPackage.parse(body);

  const pkg = await ctx.store.updateAccount(ctx.uid, account => {
    const status = input.pricing_status
      ?? (input.is_included ? "included" : input.price == null ? "tbd" : "set");
    if (status === "set" && input.price == null) {
      throw unprocessable('pricing_status "set" needs a price.');
    }
    const p: Package = {
      id: newRecordId(),
      name: input.name,
      description: input.description ?? "",
      qty: input.qty ?? 1,
      price: status === "set" ? input.price ?? 0 : null,
      pricingStatus: status,
      isIncluded: !!input.is_included,
      includedInPackageId: input.included_in_package_id,
      standalonePrice: input.standalone_price ?? null,
      eventTypes: input.event_types ?? [],
      active: input.active !== false,
      sortOrder: input.sort_order ?? 0,
      details: (input.includes ?? []).map(d => ({ name: d.name, qty: d.qty })),
      createdAt: today(ctx),
      updatedAt: toInstant(ctx.now),
    };
    account.packages = [...(account.packages ?? []), p];
    return p;
  });

  await audit(ctx, "create", "package", pkg.id, { fields: ["name", "price", "pricingStatus"], after: { name: pkg.name, price: pkg.price } });
  return { package: packageOut(pkg) };
}

export async function updatePackageRecord(ctx: Ctx, id: string, body: unknown) {
  requireScope(ctx, "admin");
  const input = updatePackage.parse(body);

  const out = await ctx.store.updateAccount(ctx.uid, account => {
    const pkg = live(account.packages).find(p => p.id === id);
    if (!pkg) throw notFound("Package");
    const before = { ...pkg };

    if (input.name !== undefined) pkg.name = input.name;
    if (input.description !== undefined) pkg.description = input.description;
    if (input.qty !== undefined) pkg.qty = input.qty;
    if (input.is_included !== undefined) pkg.isIncluded = input.is_included;
    if (input.included_in_package_id !== undefined) pkg.includedInPackageId = input.included_in_package_id;
    if (input.standalone_price !== undefined) pkg.standalonePrice = input.standalone_price;
    if (input.event_types !== undefined) pkg.eventTypes = input.event_types;
    if (input.active !== undefined) pkg.active = input.active;
    if (input.sort_order !== undefined) pkg.sortOrder = input.sort_order;
    if (input.includes !== undefined) pkg.details = input.includes.map(d => ({ name: d.name, qty: d.qty }));
    if (input.price !== undefined) {
      pkg.price = input.price;
      if (input.pricing_status === undefined) pkg.pricingStatus = input.price == null ? "tbd" : "set";
    }
    if (input.pricing_status !== undefined) {
      pkg.pricingStatus = input.pricing_status;
      if (input.pricing_status === "tbd") pkg.price = null;
    }
    pkg.updatedAt = toInstant(ctx.now);
    return { pkg, before };
  });

  await audit(ctx, "update", "package", id, {
    fields: changedFields(asRecord(out.before), asRecord(out.pkg)),
    before: asRecord(out.before), after: asRecord(out.pkg),
  });
  return { package: packageOut(out.pkg) };
}

export async function deletePackage(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const pkg = await ctx.store.updateAccount(ctx.uid, account => {
    const p = live(account.packages).find(x => x.id === id);
    if (!p) throw notFound("Package");
    p.deletedAt = toInstant(ctx.now);
    p.updatedAt = p.deletedAt;
    return p;
  });
  await audit(ctx, "delete", "package", id, { fields: ["deletedAt"] });
  return { package: packageOut(pkg), deleted: true };
}

/* ---------------- quoting ----------------
   A quote is saved on the gig. `quote_sent_at` is NOT set here: that
   happens only when it is actually sent, which is a separate, gated
   step. Preparing a quote is safe; sending one is not. */

export async function quoteGig(ctx: Ctx, gigId: string, body: unknown) {
  requireScope(ctx, "write");
  const input = buildQuoteInput.parse(body);
  const account = await loadAccount(ctx);

  const gig = live(account.events).find(g => g.id === gigId);
  if (!gig) throw notFound("Gig");

  const quote = buildQuote(
    input.lines.map(l => ({
      packageId: l.package_id,
      name: l.name,
      qty: l.qty,
      unitPrice: l.unit_price ?? undefined,
      isIncluded: l.is_included,
    })),
    live(account.packages),
    account.settings,
    {
      discountCents: input.discount != null ? Math.round(input.discount * 100) : 0,
      nonstandardTerms: input.nonstandard_terms,
    },
  );

  const saved = await ctx.store.updateAccount(ctx.uid, acc => {
    const g = live(acc.events).find(x => x.id === gigId);
    if (!g) throw notFound("Gig");
    g.quoteLines = quote.lines as QuoteLine[];
    g.quoteAmount = toDollars(quote.subtotalCents);
    g.quoteStatus = "draft";
    g.depositAmount = toDollars(quote.depositCents);
    g.needsApproval = quote.needsApproval;
    g.needsApprovalReasons = quote.reasons;
    // The gig's own fee follows the quote unless it was set by hand to
    // something else; the app shows this figure everywhere.
    if (g.fee === "" || g.fee == null) g.fee = toDollars(quote.subtotalCents);
    g.updatedAt = toInstant(ctx.now);
    return g;
  });

  await audit(ctx, "quote", "gig", gigId, {
    fields: ["quoteLines", "quoteAmount", "needsApproval"],
    after: { subtotal: toDollars(quote.subtotalCents), needs_approval: quote.needsApproval },
  });

  const rule = depositRule(account.settings);
  return {
    gig: gigOut(saved, account, today(ctx)),
    quote: {
      lines: quote.lines.map(l => ({
        package_id: l.packageId ?? null,
        name: l.name,
        qty: l.qty,
        unit_price: l.unitPrice,
        is_included: l.isIncluded,
        included_in_package_id: l.includedInPackageId ?? null,
        pricing_status: l.pricingStatus,
        amount: l.amount,
        display_amount: l.isIncluded ? "Included" : l.pricingStatus === "tbd" ? "TBD" : undefined,
      })),
      subtotal: toDollars(quote.subtotalCents),
      discount: input.discount ?? 0,
      deposit_rule: { type: rule.type, value: rule.value, described: describeDeposit(rule) },
      deposit_due: toDollars(quote.depositCents),
      balance: toDollars(quote.balanceCents),
      needs_approval: quote.needsApproval,
      needs_approval_reasons: quote.reasons,
    },
  };
}

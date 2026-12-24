import { notFound, unprocessable } from "../errors";
import { newRecordId } from "../ids";
import { toCents, toDollars } from "../money";
import { buildQuote, depositRule, describeDeposit, refreshGigApproval } from "../domain";
import { createPackage, updatePackage, buildQuoteInput, packagesQuery } from "../schemas";
import { packageOut, gigOut, quoteLineOut } from "../shape";
import { toInstant } from "../time";
import type { Package } from "../types";
import { audit, asRecord, changedFields, live, loadAccount, parseBody, requireScope, today, type Ctx } from "./context";

/* ---------------- the rate card ---------------- */

export async function listPackages(ctx: Ctx, query: unknown) {
  requireScope(ctx, "read");
  const q = packagesQuery.parse(query);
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
  const input = parseBody(ctx, createPackage, body);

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
      isIncluded: status === "included",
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
  const input = parseBody(ctx, updatePackage, body);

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
    if (input.pricing_status !== undefined && input.is_included === undefined) pkg.isIncluded = input.pricing_status === "included";
    else if (input.is_included) pkg.pricingStatus = "included";
    if (pkg.pricingStatus === "set" && (pkg.price === "" || pkg.price == null)) {
      throw unprocessable('pricing_status "set" needs a price.');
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
  const input = parseBody(ctx, buildQuoteInput, body);

  const { saved, quote, account } = await ctx.store.updateAccount(ctx.uid, acc => {
    const g = live(acc.events).find(x => x.id === gigId);
    if (!g) throw notFound("Gig");
    if (g.status === "completed" || g.status === "cancelled") throw unprocessable(`That gig is ${g.status} and cannot be quoted.`);

    const q = buildQuote(
      input.lines.map(l => ({
        packageId: l.package_id, name: l.name, qty: l.qty,
        unitPrice: l.unit_price ?? undefined, isIncluded: l.is_included,
      })),
      live(acc.packages), acc.settings ?? {},
      { discountCents: toCents(input.discount ?? 0), nonstandardTerms: input.nonstandard_terms },
    );
    if (q.totalCents < 0) throw unprocessable("That discount is more than the quote.");

    const total = toDollars(q.totalCents);
    // The gig's fee follows the quote, unless it was set by hand to
    // something else — in which case the mismatch is flagged.
    if (g.fee === "" || g.fee == null || (g.quoteAmount != null && Number(g.fee) === g.quoteAmount)) g.fee = total;
    g.quoteLines = q.lines;
    g.quoteAmount = total;
    g.quoteDiscount = toDollars(q.discountCents);
    g.quoteTaxRate = Number(acc.settings?.taxRate) || 0;
    g.depositAmount = toDollars(q.depositCents);
    g.quoteReasons = q.reasons;
    // A new price has not been sent, and must not appear on a link the
    // client already has: that page goes dark until this one is sent.
    g.quoteStatus = "draft";
    delete g.quoteSentAt;
    if (g.quoteShare && !g.quoteShare.revokedAt) g.quoteShare.revokedAt = toInstant(ctx.now);
    refreshGigApproval(g, live(acc.packages));
    g.updatedAt = toInstant(ctx.now);
    return { saved: g, quote: q, account: acc };
  });

  await audit(ctx, "quote", "gig", gigId, {
    fields: ["quoteLines", "quoteAmount", "needsApproval"],
    after: { total: toDollars(quote.totalCents), needs_approval: quote.needsApproval },
  });

  const rule = depositRule(account.settings);
  return {
    gig: gigOut(saved, account, today(ctx)),
    quote: {
      lines: quote.lines.map(quoteLineOut),
      subtotal: toDollars(quote.subtotalCents),
      discount: toDollars(quote.discountCents),
      tax: toDollars(quote.taxCents),
      total: toDollars(quote.totalCents),
      deposit_rule: { type: rule.type, value: rule.value, described: describeDeposit(rule) },
      deposit_due: toDollars(quote.depositCents),
      balance: toDollars(quote.balanceCents),
      needs_approval: quote.needsApproval,
      needs_approval_reasons: quote.reasons,
    },
  };
}

export async function restorePackage(ctx: Ctx, id: string) {
  requireScope(ctx, "admin");
  const pkg = await ctx.store.updateAccount(ctx.uid, account => {
    const p = (account.packages ?? []).find(x => x.id === id);
    if (!p) throw notFound("Package");
    delete p.deletedAt;
    p.updatedAt = toInstant(ctx.now);
    return p;
  });
  await audit(ctx, "restore", "package", id);
  return { package: packageOut(pkg) };
}

#!/usr/bin/env node
/* Schema backfill.

   Every addition is optional with a sensible default, so nothing needs
   this to have run. It writes the defaults down where they can be seen,
   and labels each package as priced, included or still to be priced.

   DRY RUN IS THE DEFAULT. Nothing is written unless --apply is passed,
   and it never changes a value that is already there. */

import {
  DEFAULT_DEPOSIT, DEFAULT_FOLLOW_UP_DAYS, DEFAULT_HOLD_DURATION_DAYS, DEFAULT_STALE_INQUIRY_DAYS, packageStatus,
} from "../domain";
import { newRecordId } from "../ids";
import { toCents } from "../money";
import { toInstant } from "../time";
import type { Account, Package, Settings } from "../types";
import type { Store } from "../store";

export interface Change { path: string; to: unknown; why: string; flagged?: boolean }
export interface BackfillOptions { seedRateCard?: boolean }

/** Rohan's standard pricing. Only added when asked for with
    --seed-rate-card, because the packages already in the account may be
    the same things under other names. */
export const STANDARD_RATE_CARD: Omit<Package, "id">[] = [
  { name: "Reception DJ package", price: 2500, pricingStatus: "set", active: true, sortOrder: 1, eventTypes: ["Reception", "Wedding"] },
  { name: "DJ & MC", price: 500, pricingStatus: "set", active: true, sortOrder: 2 },
  { name: "Baraat", price: 500, pricingStatus: "set", active: true, sortOrder: 3, eventTypes: ["Baraat", "Wedding"] },
  { name: "Haldi, basic sound package", price: 950, pricingStatus: "set", active: true, sortOrder: 4, eventTypes: ["Haldi"] },
  { name: "Overtime (per hour)", price: 120, pricingStatus: "set", active: true, sortOrder: 5 },
  { name: "Cold sparklers", price: null, pricingStatus: "tbd", active: true, sortOrder: 6 },
];

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Fills the gaps in `account` and says what it did. The dry run is this
    same function on a copy, so the plan cannot differ from the result. */
export function backfill(account: Account, opts: BackfillOptions = {}): Change[] {
  const changes: Change[] = [];
  const s = account.settings ??= {};
  const setting = <K extends keyof Settings>(key: K, to: Settings[K], why: string) => {
    if (s[key] !== undefined) return;
    s[key] = to;
    changes.push({ path: `settings.${String(key)}`, to, why });
  };
  setting("deposit", DEFAULT_DEPOSIT, "one deposit rule for contracts and invoices; 25% is what contracts already default to");
  setting("followUpCadence", { inquiryDays: DEFAULT_FOLLOW_UP_DAYS }, "days between follow-ups on an enquiry");
  setting("staleInquiryDays", DEFAULT_STALE_INQUIRY_DAYS, "when an enquiry counts as stale");
  setting("holdDurationDays", DEFAULT_HOLD_DURATION_DAYS, "how long a hold lasts");
  setting("requireApprovalToSend", true, "nothing reaches a client without approval");
  setting("paymentMethods", ["Venmo", "Zelle", "Check"], "the methods in use today");

  for (const c of account.clients ?? []) {
    if (c.preferredContact !== undefined) continue;
    c.preferredContact = "email";
    changes.push({ path: `clients.${c.id}.preferredContact`, to: "email", why: "email is the priority for contracts and invoices" });
  }

  for (const p of account.packages ?? []) {
    if (p.pricingStatus !== undefined) continue;
    const status = packageStatus(p);
    p.pricingStatus = status;
    if (status === "included") p.isIncluded = true;
    changes.push({
      path: `packages.${p.id}.pricingStatus`, to: status, flagged: status !== "set",
      why: status === "included" ? `"${p.name}" is $0, so it will read "Included". Check that is right and not a missing price`
        : status === "tbd" ? `"${p.name}" has no price, so it cannot be quoted until you set one`
        : `"${p.name}" is priced at $${p.price}`,
    });
  }

  if (opts.seedRateCard) {
    for (const seed of missingPackages(account)) {
      account.packages = [...(account.packages ?? []), { ...seed.pkg, id: newRecordId(), createdAt: toInstant(new Date()).slice(0, 10) }];
      changes.push({ path: `packages.+ ${seed.pkg.name}`, to: seed.pkg.price ?? "price TBD", why: seed.why, flagged: true });
    }
  }
  return changes;
}

/** Standard packages the account has none of by that name, noting any
    that may be the same thing called something else. */
export function missingPackages(account: Account) {
  const rows = (account.packages ?? []).filter(p => !p.deletedAt);
  return STANDARD_RATE_CARD.filter(seed => !rows.some(p => sameName(p.name, seed.name))).map(pkg => {
    const alike = rows.filter(p => pkg.price != null && toCents(p.price) === toCents(pkg.price)).map(p => `"${p.name}"`);
    return { pkg, why: alike.length ? `no package has this exact name, but ${alike.join(", ")} costs the same` : "no package has this name" };
  });
}

export async function runBackfill(store: Store, uid: string, apply: boolean, opts: BackfillOptions = {}): Promise<Change[]> {
  if (apply) return store.updateAccount(uid, account => backfill(account, opts));
  const account = await store.readAccount(uid);
  if (!account) throw new Error(`No account for uid ${uid}.`);
  return backfill(account, opts);
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply"), seedRateCard = args.includes("--seed-rate-card");
  const uid = args.includes("--uid") ? args[args.indexOf("--uid") + 1] : process.env.DJCF_OWNER_UID;
  if (!uid) throw new Error("Pass --uid <your firebase uid>, or set DJCF_OWNER_UID.");

  const { openStore } = await import("./connect");
  const { store, where } = await openStore();
  const account = await store.readAccount(uid);
  if (!account) throw new Error(`No account for uid ${uid} in: ${where}.`);
  const changes = await runBackfill(store, uid, apply, { seedRateCard });

  console.log(`\n${where}\n${apply ? "APPLIED" : "DRY RUN, nothing was written"}: ${changes.length} change(s)\n`);
  for (const c of changes) console.log(`  ${c.flagged ? "CHECK " : ""}${c.path} = ${JSON.stringify(c.to)}\n      ${c.why}`);
  const missing = seedRateCard ? [] : missingPackages(account);
  if (missing.length) {
    console.log("\nStandard packages this account does not have (--seed-rate-card adds them):");
    for (const m of missing) console.log(`  ${m.pkg.name}, ${m.pkg.price == null ? "price TBD" : `$${m.pkg.price}`}: ${m.why}`);
  }
  if (!apply) console.log("\nRun again with --apply to write these.\n");
}

if (require.main === module) {
  main().catch(err => { console.error(`\n${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); });
}

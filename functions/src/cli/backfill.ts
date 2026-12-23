#!/usr/bin/env node
/* Schema backfill.

   Every addition this pass makes is optional with a sensible default,
   so the app works without this ever being run. What it does is make
   the defaults explicit and seed the rate card, which makes the data
   easier to query and read.

   DRY RUN IS THE DEFAULT. Nothing is written unless --apply is passed. */

import { DEFAULT_DEPOSIT, DEFAULT_FOLLOW_UP_DAYS, DEFAULT_HOLD_DURATION_DAYS, DEFAULT_STALE_INQUIRY_DAYS } from "../domain";
import { newRecordId } from "../ids";
import { toInstant } from "../time";
import type { Account, Package } from "../types";
import type { Store } from "../store";

export interface Change { path: string; from: unknown; to: unknown; why: string }

/** Rohan's standard pricing. Seeded only where a package of that name
    does not already exist; an existing price is NEVER overwritten. */
export const STANDARD_RATE_CARD: Omit<Package, "id">[] = [
  { name: "Reception DJ package", price: 2500, pricingStatus: "set", active: true, sortOrder: 1, eventTypes: ["Reception", "Wedding"] },
  { name: "DJ & MC", price: 500, pricingStatus: "set", active: true, sortOrder: 2 },
  { name: "Baraat", price: 500, pricingStatus: "set", active: true, sortOrder: 3, eventTypes: ["Baraat", "Wedding"] },
  { name: "Haldi, basic sound package", price: 950, pricingStatus: "set", active: true, sortOrder: 4, eventTypes: ["Haldi"] },
  { name: "Overtime (per hour)", price: 120, pricingStatus: "set", active: true, sortOrder: 5 },
  { name: "Cold sparklers", price: null, pricingStatus: "tbd", active: true, sortOrder: 6 },
];

export function planBackfill(account: Account): Change[] {
  const changes: Change[] = [];
  const s = account.settings ?? {};

  if (s.deposit === undefined) {
    changes.push({
      path: "settings.deposit", from: undefined, to: DEFAULT_DEPOSIT,
      why: "one deposit rule for contracts and invoices; 25% matches what contracts already default to",
    });
  }
  if (s.followUpCadence === undefined) {
    changes.push({ path: "settings.followUpCadence", from: undefined, to: { inquiryDays: DEFAULT_FOLLOW_UP_DAYS }, why: "follow-up cadence" });
  }
  if (s.staleInquiryDays === undefined) {
    changes.push({ path: "settings.staleInquiryDays", from: undefined, to: DEFAULT_STALE_INQUIRY_DAYS, why: "when an enquiry counts as stale" });
  }
  if (s.holdDurationDays === undefined) {
    changes.push({ path: "settings.holdDurationDays", from: undefined, to: DEFAULT_HOLD_DURATION_DAYS, why: "default length of a hold" });
  }
  if (s.requireApprovalToSend === undefined) {
    changes.push({ path: "settings.requireApprovalToSend", from: undefined, to: true, why: "nothing reaches a client without approval" });
  }
  if (s.paymentMethods === undefined) {
    changes.push({ path: "settings.paymentMethods", from: undefined, to: ["Venmo", "Zelle", "Check"], why: "the methods in use today" });
  }

  for (const [i, c] of (account.clients ?? []).entries()) {
    if (c.preferredContact === undefined) {
      changes.push({ path: `clients[${i}].preferredContact`, from: undefined, to: "email", why: "email is the priority for contracts and invoices" });
    }
  }

  for (const [i, g] of (account.events ?? []).entries()) {
    if (g.inquiryReceivedAt === undefined) {
      changes.push({ path: `events[${i}].inquiryReceivedAt`, from: undefined, to: `${g.date}T00:00:00.000Z`, why: "so stale-enquiry ageing has something to measure from" });
    }
  }

  // Packages: fill in the status of what is already there, and flag
  // anything that looks like a comped item.
  for (const [i, p] of (account.packages ?? []).entries()) {
    if (p.pricingStatus === undefined) {
      const unpriced = p.price === "" || p.price == null;
      const looksIncluded = !unpriced && Number(p.price) === 0;
      changes.push({
        path: `packages[${i}].pricingStatus`,
        from: undefined,
        to: looksIncluded ? "included" : unpriced ? "tbd" : "set",
        why: looksIncluded
          ? `"${p.name}" is priced at $0 — FLAGGED: check this is an included item, not a missing price`
          : unpriced ? `"${p.name}" has no price` : `"${p.name}" is priced`,
      });
      if (looksIncluded) {
        changes.push({ path: `packages[${i}].isIncluded`, from: undefined, to: true, why: `"${p.name}" will display as "Included" rather than $0` });
      }
    }
    if (p.active === undefined) {
      changes.push({ path: `packages[${i}].active`, from: undefined, to: true, why: "existing packages stay offered" });
    }
  }

  const existingNames = new Set((account.packages ?? []).map(p => p.name.trim().toLowerCase()));
  for (const seed of STANDARD_RATE_CARD) {
    if (!existingNames.has(seed.name.trim().toLowerCase())) {
      changes.push({
        path: `packages[+] ${seed.name}`,
        from: undefined,
        to: { price: seed.price, pricing_status: seed.pricingStatus },
        why: seed.pricingStatus === "tbd"
          ? "standard add-on with no agreed price — flagged so it is never quoted at $0"
          : "standard pricing, added because no package of this name exists",
      });
    }
  }

  return changes;
}

export function applyBackfill(account: Account): Account {
  const s = account.settings ?? {};
  s.deposit ??= DEFAULT_DEPOSIT;
  s.followUpCadence ??= { inquiryDays: DEFAULT_FOLLOW_UP_DAYS };
  s.staleInquiryDays ??= DEFAULT_STALE_INQUIRY_DAYS;
  s.holdDurationDays ??= DEFAULT_HOLD_DURATION_DAYS;
  s.requireApprovalToSend ??= true;
  s.paymentMethods ??= ["Venmo", "Zelle", "Check"];
  account.settings = s;

  for (const c of account.clients ?? []) c.preferredContact ??= "email";
  for (const g of account.events ?? []) g.inquiryReceivedAt ??= `${g.date}T00:00:00.000Z`;

  for (const p of account.packages ?? []) {
    if (p.pricingStatus === undefined) {
      const unpriced = p.price === "" || p.price == null;
      const looksIncluded = !unpriced && Number(p.price) === 0;
      p.pricingStatus = looksIncluded ? "included" : unpriced ? "tbd" : "set";
      if (looksIncluded) p.isIncluded = true;
    }
    p.active ??= true;
  }

  const existingNames = new Set((account.packages ?? []).map(p => p.name.trim().toLowerCase()));
  for (const seed of STANDARD_RATE_CARD) {
    if (!existingNames.has(seed.name.trim().toLowerCase())) {
      account.packages = [...(account.packages ?? []), { ...seed, id: newRecordId(), createdAt: toInstant(new Date()).slice(0, 10) }];
    }
  }

  return account;
}

export async function runBackfill(store: Store, uid: string, apply: boolean) {
  const account = await store.readAccount(uid);
  if (!account) throw new Error(`No account for uid ${uid}.`);
  const changes = planBackfill(account);
  if (apply && changes.length) await store.updateAccount(uid, applyBackfill);
  return changes;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const uidArg = args[args.indexOf("--uid") + 1];
  const uid = args.includes("--uid") ? uidArg : process.env.DJCF_OWNER_UID;
  if (!uid) throw new Error("Pass --uid <your firebase uid>, or set DJCF_OWNER_UID.");

  const { initializeApp, applicationDefault, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  if (!getApps().length) {
    initializeApp({ credential: applicationDefault(), projectId: process.env.GOOGLE_CLOUD_PROJECT ?? process.env.DJCF_PROJECT_ID });
  }
  const { FirestoreStore } = await import("../firestoreStore");
  const store = new FirestoreStore(getFirestore());

  const changes = await runBackfill(store, uid, apply);

  console.log(`\n${apply ? "APPLIED" : "DRY RUN — nothing was written"}: ${changes.length} change(s)\n`);
  for (const c of changes) {
    console.log(`  ${c.path}`);
    console.log(`    → ${JSON.stringify(c.to)}`);
    console.log(`    ${c.why}\n`);
  }
  const flagged = changes.filter(c => c.why.includes("FLAGGED"));
  if (flagged.length) {
    console.log(`⚠  ${flagged.length} package(s) need your eyes before you trust the rate card:\n`);
    for (const f of flagged) console.log(`   ${f.path}: ${f.why}`);
    console.log("");
  }
  if (!apply) console.log("Re-run with --apply to write these.\n");
}

if (require.main === module) {
  main().catch(err => { console.error(`\n${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); });
}

#!/usr/bin/env node
/* API key management.

   The plaintext key is printed once, here, and never stored: Firestore
   only ever holds its SHA-256. Losing it means revoking and minting
   another, which is the point. */

import { newApiKey } from "../ids";
import { hashKey } from "../http/auth";
import { toInstant } from "../time";
import type { ApiKeyRecord, Scope } from "../types";
import type { Store } from "../store";

const VALID: Scope[] = ["read", "write", "send", "admin"];

export interface CliArgs { [key: string]: string | boolean }

export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) { out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

export function parseScopes(raw: string | undefined): Scope[] {
  const scopes = String(raw ?? "read,write").split(",").map(s => s.trim()).filter(Boolean);
  const bad = scopes.filter(s => !VALID.includes(s as Scope));
  if (bad.length) throw new Error(`Unknown scope(s): ${bad.join(", ")}. Valid: ${VALID.join(", ")}`);
  return scopes as Scope[];
}

export async function createKey(store: Store, opts: { uid: string; name: string; scopes: Scope[]; actor?: "rohan" | "muse" | "system" }) {
  const value = newApiKey();
  const record: ApiKeyRecord = {
    hash: hashKey(value),
    uid: opts.uid,
    name: opts.name,
    scopes: opts.scopes,
    actor: opts.actor ?? (opts.name.toLowerCase().includes("muse") ? "muse" : "rohan"),
    createdAt: toInstant(new Date()),
    lastUsedAt: null,
    revokedAt: null,
  };
  await store.putKey(record);
  return { value, record };
}

export async function revokeKey(store: Store, uid: string, name: string) {
  const keys = await store.listKeys(uid);
  const match = keys.filter(k => k.name === name && !k.revokedAt);
  if (!match.length) throw new Error(`No active key called "${name}".`);
  for (const k of match) await store.patchKey(k.hash, { revokedAt: toInstant(new Date()) });
  return match.length;
}

export async function rotateKey(store: Store, uid: string, name: string) {
  const keys = await store.listKeys(uid);
  const current = keys.find(k => k.name === name && !k.revokedAt);
  if (!current) throw new Error(`No active key called "${name}".`);
  const fresh = await createKey(store, { uid, name, scopes: current.scopes, actor: current.actor });
  await store.patchKey(fresh.record.hash, { rotatedFrom: current.hash });
  await store.patchKey(current.hash, { revokedAt: toInstant(new Date()) });
  return fresh;
}

/* ---------------- command line ---------------- */

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  const { initializeApp, applicationDefault, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  if (!getApps().length) {
    initializeApp({
      credential: applicationDefault(),
      projectId: process.env.GOOGLE_CLOUD_PROJECT ?? process.env.DJCF_PROJECT_ID,
    });
  }
  const { FirestoreStore } = await import("../firestoreStore");
  const store = new FirestoreStore(getFirestore());

  const uid = String(args.uid ?? process.env.DJCF_OWNER_UID ?? "");
  if (!uid) throw new Error("Pass --uid <your firebase uid>, or set DJCF_OWNER_UID. It is shown in Settings → Cloud sync.");

  switch (command) {
    case "create": {
      const name = String(args.name ?? "");
      if (!name) throw new Error("Pass --name <label>, e.g. --name muse");
      const scopes = parseScopes(args.scopes as string);
      const { value, record } = await createKey(store, { uid, name, scopes });
      console.log(`\nKey "${record.name}" created with scopes: ${record.scopes.join(", ")}\n`);
      console.log(`  ${value}\n`);
      console.log("This is the only time it is shown. Only its SHA-256 is stored.");
      if (scopes.includes("send") || scopes.includes("admin")) {
        console.log(`\n⚠  This key can ${scopes.includes("send") ? "send things to clients" : ""}${scopes.includes("send") && scopes.includes("admin") ? " and " : ""}${scopes.includes("admin") ? "change settings and delete records" : ""}.`);
      }
      break;
    }
    case "list": {
      const keys = await store.listKeys(uid);
      if (!keys.length) { console.log("No keys."); break; }
      console.log("\nNAME                 SCOPES                 CREATED               LAST USED             STATE");
      for (const k of keys.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
        const state = k.revokedAt ? "REVOKED" : "active";
        console.log(
          `${k.name.padEnd(20)} ${k.scopes.join(",").padEnd(22)} ${k.createdAt.slice(0, 19).padEnd(21)} ${(k.lastUsedAt ?? "never").slice(0, 19).padEnd(21)} ${state}`,
        );
      }
      console.log("\nThe keys themselves are not stored and cannot be shown.");
      break;
    }
    case "revoke": {
      const name = String(args.name ?? "");
      if (!name) throw new Error("Pass --name <label>");
      const n = await revokeKey(store, uid, name);
      console.log(`Revoked ${n} key(s) called "${name}". This takes effect on the next request.`);
      break;
    }
    case "rotate": {
      const name = String(args.name ?? "");
      if (!name) throw new Error("Pass --name <label>");
      const { value, record } = await rotateKey(store, uid, name);
      console.log(`\nRotated "${name}". The old key is revoked as of now.\n`);
      console.log(`  ${value}\n`);
      console.log(`Scopes: ${record.scopes.join(", ")}. Shown once.`);
      break;
    }
    default:
      console.log("Usage: npm run api-key:create -- --name muse --scopes read,write");
      console.log("       npm run api-key:list");
      console.log("       npm run api-key:revoke -- --name muse");
      console.log("       npm run api-key:rotate -- --name muse");
      process.exit(command ? 1 : 0);
  }
}

if (require.main === module) {
  main().catch(err => { console.error(`\n${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); });
}

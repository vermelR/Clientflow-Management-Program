import { createHash, timingSafeEqual } from "node:crypto";
import { ApiError } from "../errors";
import type { Store } from "../store";
import { toInstant } from "../time";
import type { ApiKeyRecord, Scope } from "../types";

/** A key is only ever stored as this. The plaintext is shown once, at
    creation, and never written to Firestore, a log or this repository. */
export function hashKey(value: string): string {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** Constant-time compare, so a wrong key cannot be found byte by byte. */
export function hashesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ab.length !== bb.length) {
    // Still burn a comparison so the mismatch length is not a signal.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export interface Authenticated {
  uid: string;
  keyName: string;
  scopes: Scope[];
  actor: "rohan" | "muse" | "system";
  hash: string;
}

export async function authenticate(store: Store, authHeader: string | undefined): Promise<Authenticated> {
  const presented = parseBearer(authHeader);
  if (!presented) {
    throw new ApiError("unauthenticated", 'Provide a key as "Authorization: Bearer <key>".');
  }

  const hash = hashKey(presented);
  const record: ApiKeyRecord | null = await store.findKeyByHash(hash);
  if (!record) throw new ApiError("unauthenticated", "That key is not recognised.");

  // The lookup is already by hash, but compare explicitly and in
  // constant time so the code does not depend on the store's behaviour.
  if (!hashesEqual(record.hash, hash)) {
    throw new ApiError("unauthenticated", "That key is not recognised.");
  }
  if (record.revokedAt) {
    throw new ApiError("unauthenticated", "That key was revoked.", { meta: { revoked_at: record.revokedAt } });
  }
  if (!record.uid) throw new ApiError("unauthenticated", "That key is not attached to an account.");

  return {
    uid: record.uid,
    keyName: record.name,
    scopes: (record.scopes ?? []) as Scope[],
    actor: record.actor ?? "muse",
    hash,
  };
}

/** Recorded at most once a minute, so a busy agent does not turn every
    read into a write. */
const LAST_TOUCH = new Map<string, number>();
export async function touchKey(store: Store, hash: string, now: Date): Promise<void> {
  const last = LAST_TOUCH.get(hash) ?? 0;
  if (now.getTime() - last < 60_000) return;
  LAST_TOUCH.set(hash, now.getTime());
  try {
    await store.patchKey(hash, { lastUsedAt: toInstant(now) });
  } catch { /* never fail a request because the timestamp did not save */ }
}

export function resetTouchCache() { LAST_TOUCH.clear(); }

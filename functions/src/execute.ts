/* Runs one piece of work for one caller. HTTP and MCP both come through
   here, so retries, idempotency and atomicity cannot differ between them. */

import { createHash } from "node:crypto";
import { ApiError, conflict } from "./errors";
import type { Authenticated } from "./http/auth";
import type { Ctx, DomainEvent } from "./services/context";
import { newIdempotencyRecord, type Store } from "./store";
import { todayLocal } from "./time";
import { UnitOfWork } from "./unitOfWork";

const MAX_ATTEMPTS = 6;

export interface Work { status: number; body: unknown }
export interface Outcome extends Work { replayed: boolean; events: DomainEvent[] }

/** Key order must not make two identical requests look different. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex");

export async function execute(
  opts: {
    store: Store; auth: Pick<Authenticated, "uid" | "actor" | "keyName" | "scopes">;
    now: Date; requestId: string;
    idempotency?: { key: string; route: string; body: unknown };
  },
  run: (ctx: Ctx) => Promise<Work>,
): Promise<Outcome> {
  const { store, auth, now, requestId } = opts;
  // The caller's key is hashed: it may hold anything, and it becomes
  // part of a document path.
  const idem = opts.idempotency && {
    key: sha(opts.idempotency.key), route: opts.idempotency.route, bodyHash: sha(stableJson(opts.idempotency.body)),
  };

  const replay = (seen: { route: string; bodyHash: string; status: number; response: unknown }): Outcome => {
    if (seen.route !== idem!.route || seen.bodyHash !== idem!.bodyHash) {
      throw conflict("That Idempotency-Key was already used with a different request.", { original_route: seen.route });
    }
    return { status: seen.status, body: seen.response, replayed: true, events: [] };
  };

  if (idem) {
    const seen = await store.getIdempotency(auth.uid, idem.key);
    if (seen) return replay(seen);
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const unit = new UnitOfWork(store, auth.uid, todayLocal(now));
    const ctx: Ctx = {
      uid: auth.uid, actor: auth.actor, keyName: auth.keyName, scopes: auth.scopes,
      store: unit, now, requestId, events: [], ignored: [],
    };
    const work = await run(ctx);
    const record = idem && newIdempotencyRecord(auth.uid, idem.key, idem.route, idem.bodyHash, work.status, work.body);
    const done = await unit.flush(record);
    if (done.ok) return { ...work, replayed: false, events: ctx.events };
    if (done.reason === "replay") return replay(done.record);
    // Stale: the app or another request saved in between. Go again on
    // the newer copy, after a short, uneven pause.
    await new Promise(r => setTimeout(r, Math.random() * 40 * attempt));
  }
  throw new ApiError("conflict", "The account is being changed too quickly to save this. Nothing was written; try again.", {
    meta: { retryable: true },
  });
}

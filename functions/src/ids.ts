import { randomBytes, randomUUID } from "node:crypto";

/* Record ids match the web app's own generator (base36 time + random),
   so a record created through the API is indistinguishable from one
   created in the app. */
export function newRecordId(): string {
  return Date.now().toString(36) + randomBytes(4).toString("hex").slice(0, 6);
}

/** 32 hex characters, as the app uses for unguessable share links. */
export function newShareId(): string {
  return randomBytes(16).toString("hex");
}

export function newRequestId(): string {
  return randomUUID();
}

/** A key the owner pastes into an agent. Never stored; only its hash is. */
export function newApiKey(): string {
  return `djcf_${randomBytes(32).toString("base64url")}`;
}

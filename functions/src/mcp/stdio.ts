#!/usr/bin/env node
/* Entry point for an MCP client configured with a command.

   Reads DJCF_API_KEY and the Firebase project from the environment;
   never takes a key on the command line, where it would land in shell
   history and process listings. */

import { serveStdio } from "./server";

async function main() {
  const apiKey = process.env.DJCF_API_KEY;
  if (!apiKey) {
    process.stderr.write("DJCF_API_KEY is not set. See docs/MCP.md.\n");
    process.exit(2);
  }

  const { initializeApp, applicationDefault, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  if (!getApps().length) {
    initializeApp({
      credential: applicationDefault(),
      projectId: process.env.GOOGLE_CLOUD_PROJECT ?? process.env.DJCF_PROJECT_ID,
    });
  }
  const { FirestoreStore } = await import("../firestoreStore");

  await serveStdio({
    store: new FirestoreStore(getFirestore()),
    apiKey,
    enableSendTools: process.env.DJCF_ENABLE_SEND_TOOLS === "true",
  });
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

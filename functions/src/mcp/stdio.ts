#!/usr/bin/env node
/* For MCP clients that start a command rather than call a URL.

   It passes each message to the deployed API's /mcp endpoint, so this
   machine holds nothing but an API key — no Firebase credentials. The
   key comes from the environment, never the command line, where it would
   land in shell history and process listings. */

import { serveStdio, type JsonRpcResponse } from "./server";

async function main() {
  const key = process.env.DJCF_API_KEY, base = process.env.DJCF_API_URL?.replace(/\/+$/, "");
  if (!key || !base) {
    process.stderr.write("Set DJCF_API_KEY and DJCF_API_URL (ending in /api/v1). See docs/MCP.md.\n");
    process.exit(2);
  }
  await serveStdio(async req => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST", body: JSON.stringify(req), signal: AbortSignal.timeout(60_000),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
    });
    if (res.status === 202) return null;
    const body = await res.json() as JsonRpcResponse & { error?: { code: unknown; message: string } };
    if (body.jsonrpc) return body;
    return { jsonrpc: "2.0", id: req.id ?? null, error: { code: -32000, message: `${body.error?.code}: ${body.error?.message}` } };
  });
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

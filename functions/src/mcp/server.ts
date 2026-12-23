/* A minimal MCP server over JSON-RPC 2.0 (stdio or HTTP).

   It authenticates with the same API keys, builds the same Ctx, and
   calls the same services. Scope and approval failures surface as MCP
   errors carrying the API's own error body, so an agent sees exactly
   why it was stopped. */

import { ApiError } from "../errors";
import { newRequestId } from "../ids";
import type { Store } from "../store";
import { authenticate } from "../http/auth";
import { dispatch } from "../services/webhooks";
import type { Ctx } from "../services/context";
import { defaultTools, TOOLS, toolByName, type McpTool } from "./tools";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = { name: "djclientflow", version: "1.0.0" };

export interface JsonRpcRequest { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> }
export interface JsonRpcResponse { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string; data?: unknown } }

export interface McpOptions {
  store: Store;
  apiKey: string;
  now?: () => Date;
  /** Include the send/book tools. Off unless deliberately turned on. */
  enableSendTools?: boolean;
}

const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const INTERNAL = -32603;

export function availableTools(opts: McpOptions): McpTool[] {
  return opts.enableSendTools ? TOOLS : defaultTools();
}

function describe(tool: McpTool) {
  return {
    name: tool.name,
    description: tool.description + (tool.example ? `\n\nExample: ${JSON.stringify(tool.example)}` : ""),
    inputSchema: tool.inputSchema,
  };
}

export async function handleRpc(req: JsonRpcRequest, opts: McpOptions): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;
  const reply = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string, data?: unknown): JsonRpcResponse =>
    ({ jsonrpc: "2.0", id, error: { code, message, data } });

  switch (req.method) {
    case "initialize":
      return reply({
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Tools for running a DJ business: enquiries, availability, quotes, follow-ups and what needs attention. "
          + "Preparing work is always allowed; anything that reaches a client, or books a date, needs Rohan's approval "
          + "and a key with the right scope, and will fail clearly if it does not have it.",
      });

    case "notifications/initialized":
      return null;   // a notification: no response

    case "tools/list":
      return reply({ tools: availableTools(opts).map(describe) });

    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const tool = toolByName(name);
      if (!tool) return fail(METHOD_NOT_FOUND, `No tool called "${name}".`);
      if (!availableTools(opts).some(t => t.name === name)) {
        return fail(METHOD_NOT_FOUND, `"${name}" is not enabled. See docs/MCP.md for how to turn the send tools on.`);
      }

      const now = opts.now?.() ?? new Date();
      let ctx: Ctx;
      try {
        const auth = await authenticate(opts.store, `Bearer ${opts.apiKey}`);
        ctx = {
          uid: auth.uid, actor: auth.actor, keyName: auth.keyName, scopes: auth.scopes,
          store: opts.store, now, requestId: newRequestId(), events: [],
        };
      } catch (e) {
        return toolError(id, e);
      }

      try {
        const result = await tool.run(ctx, args);
        if (ctx.events.length) {
          try { await dispatch(ctx, ctx.events); } catch { /* never fail the tool for a webhook */ }
        }
        return reply({
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        });
      } catch (e) {
        return toolError(id, e);
      }
    }

    default:
      return fail(METHOD_NOT_FOUND, `Unsupported method "${req.method}".`);
  }
}

/** A refusal is a tool result, not a transport error: the agent needs
    to read the reason and act on it. */
function toolError(id: string | number | null, e: unknown): JsonRpcResponse {
  if (e instanceof ApiError) {
    const body = e.toBody(newRequestId());
    return {
      jsonrpc: "2.0", id,
      result: {
        content: [{ type: "text", text: `${e.code}: ${e.message}\n\n${JSON.stringify(body.error, null, 2)}` }],
        structuredContent: body,
        isError: true,
      },
    };
  }
  const message = e && typeof e === "object" && "issues" in e
    ? `invalid_request: ${JSON.stringify((e as { issues: unknown }).issues)}`
    : "Something went wrong running that tool.";
  return { jsonrpc: "2.0", id, error: { code: e && typeof e === "object" && "issues" in e ? INVALID_PARAMS : INTERNAL, message } };
}

/* ---------------- stdio transport ---------------- */

export async function serveStdio(opts: McpOptions): Promise<void> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: JsonRpcRequest;
    try { req = JSON.parse(trimmed); }
    catch { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"); continue; }
    const res = await handleRpc(req, opts);
    if (res) process.stdout.write(JSON.stringify(res) + "\n");
  }
}

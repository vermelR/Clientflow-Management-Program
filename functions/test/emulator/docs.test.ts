/* Runs every curl command in docs/API.md, in order, exactly as printed,
   and checks that no endpoint is missing an example. */

import test, { before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { KEYS, UID } from "../fixtures";
import { PROJECT, seed } from "../seedEmulator";
import { actualRoutes } from "../../src/cli/openapi";

/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies vary by endpoint */
const run = promisify(execFile);
const API = `http://127.0.0.1:5001/${PROJECT}/us-central1/api`;
const text = readFileSync(resolve(__dirname, "../../../../docs/API.md"), "utf8");
const commands = [...text.matchAll(/```bash\n([\s\S]*?)```/g)]
  .flatMap(m => m[1].split(/\n(?=curl |#|$)/))
  .map(c => c.replace(/^(#.*\n?)+/, "").trim()).filter(c => c.startsWith("curl "));

before(async () => {
  const db = await seed();
  await db.doc(`djclientflow/${UID}`).update({
    clients: [...(await db.doc(`djclientflow/${UID}`).get()).data()!.clients, { id: "cl-spare", name: "Spare" }],
  });
});

test("every curl example in API.md works, and every endpoint has one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "djcf-docs-"));
  const env: Record<string, string> = {
    PATH: process.env.PATH!, API, KEY: KEYS.readwrite, SEND_KEY: KEYS.send, ADMIN_KEY: KEYS.admin,
    CLIENT_ID: "cl-anita", SPARE_CLIENT_ID: "cl-spare", GIG_ID: "gig-haldi", SPARE_GIG_ID: "gig-referral",
    PACKAGE_ID: "pk-djmc", CONTRACT_ID: "ct-reception", INVOICE_ID: "inv-overdue",
  };
  const used = new Set<string>();
  for (const command of commands) {
    const { stdout } = await run("bash", ["-c", command.replace(/^curl -s/, "curl -s -w '\\n%{http_code}'")], { env, cwd: dir });
    const at = stdout.lastIndexOf("\n"), status = Number(stdout.slice(at + 1)), body = stdout.slice(0, at);
    assert.ok(status >= 200 && status < 300, `${status} from:\n${command}\n${body}`);

    const method = /-X (\w+)/.exec(command)?.[1] ?? (command.includes("--json") ? "POST" : "GET");
    const path = /\$API\/api\/v1([^"?]*)/.exec(command)![1];
    used.add(`${method} ${path.replace(/\$\w+/g, ":id").replace(/^\/templates\/\w+/, "/templates/:id")}`);

    // Later examples use what earlier ones made, as a reader would.
    const json: any = body ? JSON.parse(body) : {};
    if (method === "POST" && path === "/contracts") env.DRAFT_CONTRACT_ID = json.contract.id;
    if (method === "POST" && path === "/invoices") env.DRAFT_INVOICE_ID = json.invoice.id;
    if (method === "POST" && path === "/webhooks") env.WEBHOOK_ID = json.id ?? json.webhook.id;
  }
  assert.deepEqual(actualRoutes().filter(r => !used.has(r)), [], "endpoints with no example");
});

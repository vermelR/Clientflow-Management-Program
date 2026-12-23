# Muse over MCP

An MCP server that exposes the business as tools. Every tool calls the same
service functions as the HTTP API — the scope checks and approval gates live
*below* both, so a gate cannot hold in one place and be missing in the other.

## What Muse gets

| Tool | What it does |
|---|---|
| `search_clients` | Find clients by name, email, company or handle. |
| `get_client` | One client with gigs, invoices, lifetime paid and what is open. |
| `create_client` | Add one. Refuses with the existing id if already on file. |
| `update_client_contact` | Log an email or phone when a referral replies. |
| `create_inquiry` | **The front door.** Dedupe-or-create client, open the gig, log the first message, set the follow-up. Idempotent. |
| `list_gigs` / `get_gig` | The pipeline, and one gig in full with next actions. |
| `update_gig` | Change details or move along the pipeline. Booking needs approval. |
| `check_availability` | Is this date and time free, allowing for setup and load-out. |
| `list_packages` | The rate card, with `included` and `tbd` items marked. |
| `quote_gig` | Build and save a quote. Flags anything off the rate card. Does not send. |
| `prepare_booking_bundle` | Contract + deposit invoice as drafts, with a checklist. |
| `list_needs_attention` | What actually needs Rohan, worst first. |
| `list_follow_ups_due` | Follow-ups that have come due, with full context. |
| `log_communication` / `list_communications` | Message history. |
| `get_dashboard_summary` | Counts and money for the year. |

## What Muse does not get

`send_quote`, `send_contract`, `send_invoice` and `mark_booked` exist but are
**off by default**. Nothing reaches a client, and no date is committed,
without Rohan.

To turn them on — only when you want that — set `DJCF_ENABLE_SEND_TOOLS=true`
*and* give the key the `send` scope. Even then, each call still needs
`approved_by: "rohan"`, so enabling them makes the tools visible, not
automatic.

## Authentication

The same API keys as HTTP, read from `DJCF_API_KEY`. The key is never passed
on the command line, where it would land in shell history and `ps` output.

OAuth was considered and not used: this is a single-owner server reached by
one agent, so a scoped key the owner can revoke in one command is simpler and
easier to reason about than an authorisation-code flow with no second party
to authorise.

## Configuration

Create a key with only what Muse needs:

```bash
cd functions
npm run api-key:create -- --name muse --scopes read,write
```

Then, in your MCP client's config — **with the real key in your environment,
never written into this file**:

```json
{
  "mcpServers": {
    "djclientflow": {
      "command": "node",
      "args": ["/absolute/path/to/Clientflow-Management-Program/functions/lib/src/mcp/stdio.js"],
      "env": {
        "DJCF_API_KEY": "${DJCF_API_KEY}",
        "DJCF_PROJECT_ID": "your-firebase-project-id",
        "GOOGLE_APPLICATION_CREDENTIALS": "/absolute/path/to/service-account.json"
      }
    }
  }
}
```

Run `npm run build` in `functions/` first — `lib/` is compiled output and is
not committed.

The server talks to Firestore with the Admin SDK, so it needs application
default credentials: either a service-account key file (never commit one;
`functions/.gitignore` already covers `*serviceAccount*.json`) or
`gcloud auth application-default login`.

## Checking it works

```bash
cd functions && npm run build
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | DJCF_API_KEY=$DJCF_API_KEY DJCF_PROJECT_ID=your-project \
    node lib/src/mcp/stdio.js
```

You should see the protocol handshake and 16 tools. The automated smoke test
(`test/mcp.test.ts`, run by `npm test`) lists the tools and calls every
read-only one against seed data, and asserts that the send tools are absent
and that the gates still refuse.

## How a refusal reads

A blocked call comes back as a tool *result* with `isError: true`, not a
transport error, so Muse can read the reason and act on it:

```json
{
  "isError": true,
  "structuredContent": {
    "error": {
      "code": "unprocessable",
      "message": "Booking a gig needs Rohan's approval. Send \"approved_by\": \"rohan\" once he has confirmed, or use an admin key.",
      "code_detail": "approval_required"
    }
  }
}
```

## A worked example

> *"Someone texted asking about a wedding on 20 November — Anita referred
> them."*

1. `create_inquiry` — client, gig and first message in one idempotent call.
   It comes back saying `missing_contact: ["email", "phone"]` and suggesting
   the email-first reply.
2. `check_availability` for `2027-11-20` with a 90-minute buffer.
3. When they reply: `update_client_contact` with the email.
4. `quote_gig` with the reception and DJ & MC packages — $3,000, $750
   deposit, `needs_approval: false` because it is all rate card.
5. `prepare_booking_bundle` — contract and deposit invoice as drafts, plus a
   checklist of what still needs Rohan.
6. Muse stops there and tells Rohan. Sending is his call.

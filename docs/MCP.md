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
| `prepare_booking_bundle` | Contract and itemised invoice as drafts, with a checklist. |
| `list_needs_attention` | What actually needs Rohan, worst first. |
| `list_follow_ups_due` | Follow-ups that have come due, with full context. |
| `log_communication` / `list_communications` | Message history. |
| `get_dashboard_summary` | Counts and money for the year. |

## What Muse does not get

`send_quote`, `send_contract`, `send_invoice` and `mark_booked` exist but are
**off by default**. Nothing reaches a client, and no date is committed,
without Rohan.

To turn them on, set `DJCF_ENABLE_SEND_TOOLS=true` in `functions/.env`, deploy,
*and* give the key the `send` scope. Even then, each call still needs
`approved_by: "rohan"`, so enabling them makes the tools visible, not
automatic. They publish the client's link and mark it sent; none of them emails.

## Authentication

The same API keys as HTTP, sent as `Authorization: Bearer …`. No Firebase
credentials ever leave the server.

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

If the client can call a remote MCP server, give it the address. Take the key
from the client's own secret store, **never written into the file**:

```json
{
  "mcpServers": {
    "djclientflow": {
      "type": "http",
      "url": "https://YOUR-API-ADDRESS/api/v1/mcp",
      "headers": { "Authorization": "Bearer ${DJCF_API_KEY}" }
    }
  }
}
```

If it can only start a command, use the bridge. Run `npm run build` in
`functions/` first. It passes messages to the same address and holds nothing
but the key:

```json
{
  "mcpServers": {
    "djclientflow": {
      "command": "node",
      "args": ["/path/to/Clientflow-Management-Program/functions/lib/mcp/stdio.js"],
      "env": {
        "DJCF_API_URL": "https://YOUR-API-ADDRESS/api/v1",
        "DJCF_API_KEY": "${DJCF_API_KEY}"
      }
    }
  }
}
```

Whether `${…}` is filled in depends on the client; check its documentation.

## Checking it works

```bash
curl -s "$API/api/v1/mcp" -H "Authorization: Bearer $KEY" --json '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

You should see 17 tools and none that send. `npm test` lists the tools and
calls the read-only ones against seed data, and `npm run test:emulator` does it
over HTTP.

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
5. `prepare_booking_bundle` — contract and invoice as drafts, plus a
   checklist of what still needs Rohan.
6. Muse stops there and tells Rohan. Sending is Rohan's call.

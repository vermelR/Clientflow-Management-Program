# ClientFlow API

HTTP API over the same Firestore data the web app syncs to. A change made
here appears in any open copy of the app within seconds, and the app's own
changes are visible here immediately.

Base path: **`/api/v1`**. JSON in, JSON out. The machine-readable spec is
[`openapi.yaml`](openapi.yaml): point an agent at that.

In the examples `$API` is the address the `api` function answers on, and
`$KEY`, `$SEND_KEY` and `$ADMIN_KEY` are keys with those scopes. Keep them in
your shell or a secret store. **Never paste a real key into a file, a commit
or a chat.**

Every curl command here is run against the Firebase emulator by
`npm run test:emulator`, which fails if one stops working or an endpoint has
no example.

---

## Authentication

```
Authorization: Bearer djcf_...
```

Keys are created from the command line (see [DEPLOY.md](DEPLOY.md)). Only the
SHA-256 of a key is stored, so a lost key is revoked and replaced, never
recovered. Revoking takes effect on the very next request.

### Scopes

| Scope | What it allows |
|---|---|
| `read` | Every `GET`. |
| `write` | Creating and changing records: clients, gigs, quotes, invoices, payments, communications. |
| `send` | Anything that reaches a client: sending a quote, contract or invoice. |
| `admin` | Settings, deletions, exports, webhooks, packages. Implies every other scope. |

**Muse's key gets `read` + `write`.** That is enough to log enquiries, check
availability, prepare quotes, draft a booking bundle and track follow-ups —
and not enough to send anything or change a price list.

```bash
curl -s "$API/api/v1/me" -H "Authorization: Bearer $KEY"
```

```json
{
  "owner": { "uid": "…", "business_name": "RND Entertainment", "timezone": "America/New_York" },
  "key": { "name": "muse", "scopes": ["read", "write"], "actor": "muse" },
  "counts": { "clients": 34, "gigs": 51, "invoices": 47, "contracts": 22, "packages": 9 }
}
```

---

## Approval gates

Three things are deliberately not an agent's decision. Each is enforced in
the service layer, so HTTP and MCP behave identically.

**1. Booking a gig, or cancelling a booked one.** Fails with `422` unless the
request carries `"approved_by": "rohan"` (or the key has `admin`).

**2. Sending anything to a client.** Needs the `send` scope *and* approval.
The approval requirement can be relaxed for standard work via
`settings.require_approval_to_send`, which defaults to **on**.

Off means that work matching the rate card exactly may go without asking.
Anything with a changed price, a discount, an unlisted item or nonstandard
terms still needs approval.

**3. Anything off the rate card.** It still saves, as a flagged draft with
the reasons spelled out:

```json
{
  "quote": {
    "total": 800, "deposit_due": 200,
    "needs_approval": true,
    "needs_approval_reasons": ["Haldi, basic sound package is $800 but the rate card says $950"]
  }
}
```

An item with no agreed price cannot be sent at all until it has one, approved
or not (`code_detail: "pricing_tbd"`).

`"approved_by": "rohan"` is the caller's word, not proof: anyone holding a
`send` key can write it. The audit log records which key said so. What really
holds the line is the scope, so give an agent `send` only if you trust it to
ask first.

A refused gate looks like this, and says what to do:

```json
{
  "error": {
    "code": "unprocessable",
    "message": "Booking a gig needs Rohan's approval. Send \"approved_by\": \"rohan\" once he has confirmed, or use an admin key.",
    "code_detail": "approval_required",
    "field": "approved_by",
    "request_id": "…"
  }
}
```

---

## Errors

```json
{ "error": { "code": "invalid_request", "message": "Some fields were not accepted.",
             "fields": { "email": "not a valid email address" }, "request_id": "…" } }
```

| Status | `code` | When |
|---|---|---|
| 400 | `invalid_request` | Validation failed. `fields` names each one. |
| 401 | `unauthenticated` | No key, unknown key, revoked key. |
| 403 | `forbidden_scope` | The key lacks the scope; the body names which. |
| 404 | `not_found` | No such record — including a record belonging to another account. |
| 409 | `conflict` | A duplicate, or an `Idempotency-Key` reused with a different body. |
| 422 | `unprocessable` | A business rule said no: an approval gate, an illegal status jump, an overpayment. |
| 429 | `rate_limited` | Too many requests. See `Retry-After`. |
| 500 | `internal` | Unexpected. The `request_id` is in the logs. |

**Unknown fields are stripped, not rejected.** An agent that sends a field we
do not know about gets its request honoured, minus that field, and the answer
names what was dropped in `ignored_fields`. A misspelt *filter value*, such as
`?status=bookd`, is a `400`.

---

## Pagination

Cursor-based. `?limit=` defaults to 50, maximum 200.

```bash
curl -s "$API/api/v1/clients?limit=50" -H "Authorization: Bearer $KEY"
```

```json
{ "data": [ … ], "next_cursor": "mk3f9a2c" }
```

Pass `next_cursor` back as `?cursor=`. A cursor that no longer resolves
returns `400` rather than silently restarting from the top.

Most list endpoints also take **`?updated_since=<ISO 8601>`**, so an agent can
poll cheaply without re-reading everything.

---

## Idempotency

Every `POST` and `PATCH` accepts an `Idempotency-Key` header.

- Same key + same body within 24 hours → the original response, with
  `Idempotent-Replay: true`. Nothing runs twice.
- Same key + different body → `409`.

The key is stored in the same transaction as the work, so two copies of a
request arriving together still do it once. A request that failed can be
retried with the same key.

---

## Money and dates

- **Money** is a plain number of dollars (`2500`, `237.5`), because that is
  what the web app stores. All arithmetic inside the API is done in integer
  cents and converted back once, so 25% of $950 is exactly $237.50.
- **Timestamps** are ISO 8601. Send any offset (`2027-06-14T18:00:00-04:00`);
  they are stored and returned in UTC. One with no offset is refused.
- **Event dates** are bare local dates: `2027-11-20`. They are never parsed as
  UTC, so a gig cannot slide a day. The owner's timezone is
  `America/New_York`.
- **An enquiry with no date yet** has `date_tbd: true`. Its `date` is only the
  day it arrived, and it cannot be held or booked until a real one is set.
- **An end time earlier than the start** means past midnight, up to 12 hours.

### Included and TBD items

A `$0` line is usually deliberate — a cocktail hour included in the reception
package, shown so the client sees the value.

```json
{ "name": "Cocktail hour coverage", "is_included": true,
  "unit_price": 0, "amount": 0, "display_price": "Included",
  "included_in_package_id": "pk-reception" }
```

An item with **no agreed price** is different, and is never quoted as free:

```json
{ "name": "Cold sparklers", "pricing_status": "tbd", "price": null, "display_price": "TBD" }
```

---

## What the API will not do

**It does not send email.** The Gmail permission lives in your signed-in
browser, not on the server (see [api-audit.md](api-audit.md) §9.5). A `/send`
call checks the scope and approval, publishes the client's live page, marks
the record sent, logs a communication, and hands back the link:

```json
{ "email_sent": false, "link": "https://…/quote.html?q=…",
  "delivery": "No email was sent. …" }
```

Text or email that link yourself, or send it from the app.

**It does not write contract wording.** A contract is drawn from your own
template in Settings, exactly as the app does it. With no template saved, the
API makes the record, warns you, and refuses to send it. A signed contract
cannot be changed.

**It does not take payments.** They are recorded by hand: `venmo`, `zelle`,
`check`, `cash`, `card` or `other`.

**Rate limiting is per server instance.** 120 requests a minute per key, held
in memory, so with several instances warm the real ceiling is higher. It
guards against a runaway agent; it is not a billing control.

---

## Endpoints

Scopes in brackets.

### Health and identity

```bash
curl -s "$API/api/v1/health"                                    # no key needed
curl -s "$API/api/v1/me" -H "Authorization: Bearer $KEY"        # [read]
```

### Enquiries

The front door: finds or creates the client, opens the gig, records the first
message and sets a follow-up, in one step.

```bash
# [write]
curl -s "$API/api/v1/inquiries" -H "Authorization: Bearer $KEY" \
  -H "Idempotency-Key: text-rhea-1" \
  --json '{"client":{"name":"Rhea Kapoor","referrer_name":"Anita Verma"},"lead_source":"referral",
           "gig":{"type":"Wedding","date":"2027-11-20","venue":"Hillcrest Manor"},
           "communication":{"channel":"text","direction":"inbound","summary":"November wedding"}}'
```

The answer says what to do next:

```json
{ "client_created": true, "missing_contact": ["email", "phone"],
  "next_follow_up_at": "2027-03-18T16:00:00.000Z",
  "suggested_next_action": "Reply asking for their email address first — …" }
```

### Clients

```bash
# [read] search, filter, poll
curl -s "$API/api/v1/clients?search=verma&has_email=true&limit=20" -H "Authorization: Bearer $KEY"
curl -s "$API/api/v1/clients/$CLIENT_ID" -H "Authorization: Bearer $KEY"

# [write] a 409 names the existing client if they are already on file
curl -s "$API/api/v1/clients" -H "Authorization: Bearer $KEY" \
  --json '{"name":"Priya Example","lead_source":"instagram","channel_handle":"@priya"}'

# [write] when they reply with their details
curl -s -X PATCH "$API/api/v1/clients/$CLIENT_ID" -H "Authorization: Bearer $KEY" \
  --json '{"email":"new@example.invalid","phone":"212-555-0142"}'

# [read] and [write] that client's messages
curl -s "$API/api/v1/clients/$CLIENT_ID/communications" -H "Authorization: Bearer $KEY"
curl -s "$API/api/v1/clients/$CLIENT_ID/communications" -H "Authorization: Bearer $KEY" \
  --json '{"channel":"instagram","direction":"inbound","summary":"Asked about pricing"}'

# [admin] a client with live gigs or invoices cannot be deleted
curl -s -X DELETE "$API/api/v1/clients/$SPARE_CLIENT_ID" -H "Authorization: Bearer $ADMIN_KEY"
curl -s -X POST "$API/api/v1/clients/$SPARE_CLIENT_ID/restore" -H "Authorization: Bearer $ADMIN_KEY"
```

### Gigs

The lifecycle is `inquiry → hold → booked → completed`, or `cancelled`. Going
from `inquiry` straight to `completed` is refused, and un-booking needs
`admin`.

```bash
# [read]
curl -s "$API/api/v1/gigs?status=inquiry&date_from=2027-01-01" -H "Authorization: Bearer $KEY"
curl -s "$API/api/v1/gigs/$GIG_ID" -H "Authorization: Bearer $KEY"

# [read] holds and bookings block a date; enquiries do not
curl -s "$API/api/v1/availability?date=2027-11-20&start=18:00&end=23:30&buffer_minutes=90" \
  -H "Authorization: Bearer $KEY"

# [write]
curl -s "$API/api/v1/gigs" -H "Authorization: Bearer $KEY" \
  --json '{"client_id":"'$CLIENT_ID'","title":"Verma Sangeet","type":"Sangeet","date":"2027-07-09"}'
curl -s -X PATCH "$API/api/v1/gigs/$GIG_ID" -H "Authorization: Bearer $KEY" --json '{"status":"hold"}'
curl -s "$API/api/v1/gigs/$GIG_ID/expenses" -H "Authorization: Bearer $KEY" \
  --json '{"category":"Labor","name":"Second tech","amount":300}'

# [write + approval]
curl -s -X PATCH "$API/api/v1/gigs/$GIG_ID" -H "Authorization: Bearer $KEY" \
  --json '{"status":"booked","approved_by":"rohan"}'

# [admin]
curl -s -X DELETE "$API/api/v1/gigs/$SPARE_GIG_ID" -H "Authorization: Bearer $ADMIN_KEY"
curl -s -X POST "$API/api/v1/gigs/$SPARE_GIG_ID/restore" -H "Authorization: Bearer $ADMIN_KEY"
```

### Rate card

```bash
curl -s "$API/api/v1/packages?active=true" -H "Authorization: Bearer $KEY"     # [read]

# [admin]
curl -s "$API/api/v1/packages" -H "Authorization: Bearer $ADMIN_KEY" \
  --json '{"name":"Uplighting","price":300,"event_types":["Reception"]}'
curl -s -X PATCH "$API/api/v1/packages/$PACKAGE_ID" -H "Authorization: Bearer $ADMIN_KEY" \
  --json '{"price":600}'
curl -s -X DELETE "$API/api/v1/packages/$PACKAGE_ID" -H "Authorization: Bearer $ADMIN_KEY"
curl -s -X POST "$API/api/v1/packages/$PACKAGE_ID/restore" -H "Authorization: Bearer $ADMIN_KEY"
```

### Quotes and the booking bundle

A quote takes its prices from the rate card. The bundle turns it into a
contract and one invoice for the whole job, which states the deposit due now.
Preparing it again refreshes the same two drafts.

```bash
# [write] saved, not sent
curl -s "$API/api/v1/gigs/$GIG_ID/quote" -H "Authorization: Bearer $KEY" \
  --json '{"lines":[{"package_id":"'$PACKAGE_ID'"}]}'
curl -s -X POST "$API/api/v1/gigs/$GIG_ID/booking-bundle" -H "Authorization: Bearer $KEY"

# [send + approval]
curl -s "$API/api/v1/gigs/$GIG_ID/quote/send" -H "Authorization: Bearer $SEND_KEY" --json '{"approved_by":"rohan"}'
curl -s "$API/api/v1/gigs/$GIG_ID/booking-bundle/send" -H "Authorization: Bearer $SEND_KEY" --json '{"approved_by":"rohan"}'
```

### Contracts

```bash
curl -s "$API/api/v1/contracts?status=sent" -H "Authorization: Bearer $KEY"    # [read]
curl -s "$API/api/v1/contracts/$CONTRACT_ID" -H "Authorization: Bearer $KEY"   # [read]

# [write] deposit, overtime and cancellation terms come from Settings
curl -s "$API/api/v1/contracts" -H "Authorization: Bearer $KEY" --json '{"gig_id":"'$GIG_ID'"}'
curl -s -X PATCH "$API/api/v1/contracts/$DRAFT_CONTRACT_ID" -H "Authorization: Bearer $KEY" \
  --json '{"overtime_rate":150}'

# [send + approval] returns the link the client signs on
curl -s "$API/api/v1/contracts/$DRAFT_CONTRACT_ID/send" -H "Authorization: Bearer $SEND_KEY" --json '{"approved_by":"rohan"}'
```

### Invoices and payments

`status` is worked out from the payments and due date: `draft`, `sent`,
`partial`, `overdue` or `paid`.

```bash
curl -s "$API/api/v1/invoices?overdue=true" -H "Authorization: Bearer $KEY"    # [read]
curl -s "$API/api/v1/invoices/$INVOICE_ID" -H "Authorization: Bearer $KEY"     # [read]

# [write] items keep their sections; a package_id brings its own price
curl -s "$API/api/v1/invoices" -H "Authorization: Bearer $KEY" \
  --json '{"client_id":"'$CLIENT_ID'","items":[
            {"section":"Reception","package_id":"'$PACKAGE_ID'"},
            {"section":"Reception","name":"Cocktail hour coverage","price":0,"is_included":true}]}'

# [write] unsent drafts only, for items, discounts and tax
curl -s -X PATCH "$API/api/v1/invoices/$DRAFT_INVOICE_ID" -H "Authorization: Bearer $KEY" \
  --json '{"notes":"Thank you!"}'

# [write] updates the balance, the status and the gig together
curl -s "$API/api/v1/invoices/$INVOICE_ID/payments" -H "Authorization: Bearer $KEY" \
  --json '{"amount":100,"method":"zelle","received_at":"2027-03-15","note":"Deposit"}'

# [send + approval]
curl -s "$API/api/v1/invoices/$DRAFT_INVOICE_ID/send" -H "Authorization: Bearer $SEND_KEY" --json '{"approved_by":"rohan"}'

# [admin] refused once money has been recorded against it
curl -s -X DELETE "$API/api/v1/invoices/$DRAFT_INVOICE_ID" -H "Authorization: Bearer $ADMIN_KEY"
curl -s -X POST "$API/api/v1/invoices/$DRAFT_INVOICE_ID/restore" -H "Authorization: Bearer $ADMIN_KEY"
```

### Messages and templates

A template preview fills in the wording for you to send. It reports any blank
it could not fill, and never sends anything.

```bash
curl -s "$API/api/v1/communications?gig_id=$GIG_ID" -H "Authorization: Bearer $KEY"   # [read]

# [write]
curl -s "$API/api/v1/communications" -H "Authorization: Bearer $KEY" \
  --json '{"client_id":"'$CLIENT_ID'","channel":"call","direction":"outbound","summary":"Talked through timings"}'

curl -s "$API/api/v1/templates" -H "Authorization: Bearer $KEY"                       # [read]
curl -s "$API/api/v1/templates/first_reply/preview" -H "Authorization: Bearer $KEY" \
  --json '{"gig_id":"'$GIG_ID'"}'                                                      # [read]

# [admin]
curl -s -X PATCH "$API/api/v1/templates/quote" -H "Authorization: Bearer $ADMIN_KEY" \
  --json '{"subject":"Your quote, {{client_first_name}}","body":"Here it is: {{quote_link}}"}'
```

### What needs you

```bash
# [read] overdue invoices, unsigned contracts, stale enquiries, lapsing holds,
# missing details and follow-ups due: worst first, each with a next step
curl -s "$API/api/v1/needs-attention" -H "Authorization: Bearer $KEY"

# [read] with enough context to draft each message
curl -s "$API/api/v1/follow-ups/due" -H "Authorization: Bearer $KEY"

# [read] the same figures as the app's dashboard
curl -s "$API/api/v1/dashboard/summary" -H "Authorization: Bearer $KEY"

# [read] every write: who, which key, what changed. Contact details are redacted
curl -s "$API/api/v1/audit-log?resource=invoice&limit=20" -H "Authorization: Bearer $KEY"
```

### Settings and backup

```bash
curl -s "$API/api/v1/settings" -H "Authorization: Bearer $KEY"                 # [read]
curl -s -X PATCH "$API/api/v1/settings" -H "Authorization: Bearer $ADMIN_KEY" \
  --json '{"deposit":{"type":"percent","value":25}}'                            # [admin]

# [admin] everything, including deleted records
curl -s "$API/api/v1/export" -H "Authorization: Bearer $ADMIN_KEY" -o backup.json
```

`deposit` is one rule for contracts and invoices alike. Use
`{"type":"flat","value":200}` for a flat amount. Changing it affects new
documents only: **saved contracts and invoices keep the deposit they were
made with.**

### Webhooks

```bash
# [admin] the signing secret is in this answer and never shown again
curl -s "$API/api/v1/webhooks" -H "Authorization: Bearer $ADMIN_KEY" \
  --json '{"url":"https://hooks.example.invalid/clientflow","events":["invoice.paid","contract.signed"]}'
curl -s "$API/api/v1/webhooks" -H "Authorization: Bearer $ADMIN_KEY"
curl -s -X POST "$API/api/v1/webhooks/$WEBHOOK_ID/test" -H "Authorization: Bearer $ADMIN_KEY"
curl -s "$API/api/v1/webhooks/deliveries" -H "Authorization: Bearer $ADMIN_KEY"
curl -s -X DELETE "$API/api/v1/webhooks/$WEBHOOK_ID" -H "Authorization: Bearer $ADMIN_KEY"
```

Events: `inquiry.created`, `gig.status_changed`, `hold.expiring`,
`quote.sent`, `contract.sent`, `contract.signed`, `invoice.sent`,
`invoice.paid`, `invoice.overdue`, `follow_up.due`,
`client.contact_updated`. Changes made in the app send them too.

Each delivery carries `X-ClientFlow-Signature: t=<unix>,v1=<hmac-sha256>` over
`<t>.<body>`. Verify it, and reject one more than five minutes old. Payloads
hold ids, never contact details. A failed delivery is retried after 1, 5, 30,
120 and 720 minutes, so handle the same event id arriving twice. Twenty
failures in a row switch the subscription off. The address must be public
`https`.

### MCP and the website form

```bash
# [read, plus whatever each tool needs]
curl -s "$API/api/v1/mcp" -H "Authorization: Bearer $KEY" \
  --json '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

See [MCP.md](MCP.md). `POST /api/v1/public/inquiries` takes the website's
enquiry form with no key. It answers `404` until you switch it on; see
[DEPLOY.md](DEPLOY.md).

# ClientFlow API

HTTP API over the same Firestore data the web app syncs to. A change made
here appears in any open copy of the app within seconds, and the app's own
changes are visible here immediately.

Base path: **`/api/v1`**. JSON in, JSON out. The machine-readable spec is
[`openapi.yaml`](openapi.yaml) — point an agent at that.

Replace `$API` below with the address `firebase deploy` printed, and `$KEY`
with a key from `npm run api-key:create`. **Never paste a real key into a
file, a commit, or a chat.**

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

**1. Booking a gig.** Moving a gig to `booked` fails with `422` unless the
request carries `"approved_by": "rohan"` (or the key has `admin`).

**2. Sending anything to a client.** Needs the `send` scope *and* approval.
The approval requirement can be relaxed for standard work via
`settings.require_approval_to_send`, which defaults to **on**.

**3. Anything off the rate card.** A quote with a nonstandard price, a
discount, or a TBD-priced item still saves — but as a flagged draft:

```json
{
  "quote": {
    "subtotal": 950,
    "needs_approval": true,
    "needs_approval_reasons": ["Cold sparklers has no price yet — it needs your number before this can go out"]
  }
}
```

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
do not know about gets its request honoured, minus that field — it is never
written into the account document.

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

Every `POST` accepts an `Idempotency-Key` header.

- Same key + same body within 24 hours → the original response, with
  `Idempotent-Replay: true`. Nothing runs twice.
- Same key + different body → `409`.

This is what makes a retried enquiry safe:

```bash
curl -s -X POST "$API/api/v1/inquiries" \
  -H "Authorization: Bearer $KEY" \
  -H "Idempotency-Key: dm-2027-03-15-rhea" \
  -H "Content-Type: application/json" \
  -d '{"client":{"name":"Rhea Kapoor","referrer_name":"Anita Verma"},
       "lead_source":"referral",
       "gig":{"type":"Wedding","date":"2027-11-20"},
       "communication":{"channel":"text","direction":"inbound","summary":"Asked about a November wedding"}}'
```

---

## Money and dates

- **Money** is a plain number of dollars (`2500`, `237.5`), because that is
  what the web app stores. All arithmetic inside the API is done in integer
  cents and converted back once, so 25% of $950 is exactly $237.50.
- **Timestamps** are ISO 8601 in UTC: `2027-03-15T16:00:00.000Z`.
- **Event dates** are bare local dates: `2027-11-20`. They are never parsed as
  UTC, so a gig cannot slide a day. The owner's timezone is
  `America/New_York`.

### Included and TBD items

A `$0` line is usually deliberate — a cocktail hour included in the reception
package, shown so the client sees the value.

```json
{ "name": "Cocktail hour coverage", "is_included": true,
  "unit_price": null, "amount": 0, "display_amount": "Included",
  "included_in_package_id": "pk-reception" }
```

An item with **no agreed price** is different, and is never quoted as free:

```json
{ "name": "Cold sparklers", "pricing_status": "tbd", "price": null, "display_price": "TBD" }
```

---

## What the API will not do

**It cannot send email.** The Gmail credential lives in the signed-in browser
tab, not on the server (see [api-audit.md](api-audit.md) §9.5). The `/send`
endpoints enforce the scope and the approval gate, mark the record as cleared
to send, log a communication and set the follow-up — and the app performs
delivery through its existing path. The response says so:

```json
{ "resource": "invoice", "approved": true, "send_requested_at": "2027-03-15T16:00:00.000Z",
  "delivery": "Marked ready to send. Delivery happens in the app, which holds the Gmail credential." }
```

**Contracts cannot be written freely.** Their wording is frozen when they are
created and signed in the app; the API can draw one up from a gig and change
its terms while unsigned, but not rewrite a signed one.

**Rate limiting is per instance.** 120 requests a minute per key, held in
memory. With several warm Cloud Functions instances the real ceiling is a
multiple of that. It is a guard against a runaway agent, not a billing
control.

---

## Endpoints

Everything below is under `$API/api/v1`. Scopes in brackets.

### Health and identity

```bash
curl -s "$API/health"                                    # no auth
curl -s "$API/api/v1/me" -H "Authorization: Bearer $KEY" # [read]
```

### Clients

```bash
# [read] search, filter, poll
curl -s "$API/api/v1/clients?search=verma&has_email=false&limit=20" -H "Authorization: Bearer $KEY"

# [read] one client with everything attached
curl -s "$API/api/v1/clients/CLIENT_ID" -H "Authorization: Bearer $KEY"

# [write] add one — 409 names the existing client if they are already on file
curl -s -X POST "$API/api/v1/clients" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -H "Idempotency-Key: new-client-1" \
  -d '{"name":"Rhea Kapoor","lead_source":"referral","referrer_name":"Anita Verma"}'

# [write] log contact details when a referral replies — email first, phone second
curl -s -X PATCH "$API/api/v1/clients/CLIENT_ID" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"email":"rhea@example.com","phone":"555-0199"}'

# [admin] soft-delete and restore
curl -s -X DELETE "$API/api/v1/clients/CLIENT_ID" -H "Authorization: Bearer $ADMIN_KEY"
curl -s -X POST "$API/api/v1/clients/CLIENT_ID/restore" -H "Authorization: Bearer $ADMIN_KEY"

# [read/write] that client's messages
curl -s "$API/api/v1/clients/CLIENT_ID/communications" -H "Authorization: Bearer $KEY"
curl -s -X POST "$API/api/v1/clients/CLIENT_ID/communications" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"channel":"instagram","direction":"inbound","summary":"Asked about pricing"}'
```

### Enquiries and gigs

The gig lifecycle is `inquiry → hold → booked → completed / cancelled`.
Skipping from `inquiry` straight to `completed` is refused; un-booking needs
`admin`.

```bash
# [write] THE MAIN ONE: dedupe-or-create client + inquiry gig + first message
curl -s -X POST "$API/api/v1/inquiries" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -H "Idempotency-Key: dm-rhea-1" \
  -d '{"client":{"name":"Rhea Kapoor"},"lead_source":"referral",
       "gig":{"type":"Wedding","date":"2027-11-20","venue":"Hillcrest Manor"},
       "communication":{"channel":"text","direction":"inbound","summary":"November wedding"}}'
```

The response tells an agent exactly what to do next:

```json
{ "client_created": true, "missing_contact": ["email", "phone"],
  "next_follow_up_at": "2027-03-18T16:00:00.000Z",
  "suggested_next_action": "Reply asking for their email address first — that is what the contract and invoice need — and their phone number second." }
```

```bash
# [read]
curl -s "$API/api/v1/gigs?status=inquiry&date_from=2027-01-01" -H "Authorization: Bearer $KEY"
curl -s "$API/api/v1/gigs/GIG_ID" -H "Authorization: Bearer $KEY"

# [write] move it along — booking needs approval
curl -s -X PATCH "$API/api/v1/gigs/GIG_ID" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"status":"hold"}'
curl -s -X PATCH "$API/api/v1/gigs/GIG_ID" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"status":"booked","approved_by":"rohan"}'

# [write] costs
curl -s -X POST "$API/api/v1/gigs/GIG_ID/expenses" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"category":"Labor","name":"Second tech","amount":300}'

# [read] is this date free? holds and bookings block, enquiries do not
curl -s "$API/api/v1/availability?date=2027-11-20&start=18:00&end=23:30&buffer_minutes=90" \
  -H "Authorization: Bearer $KEY"
```

### Rate card and quotes

```bash
curl -s "$API/api/v1/packages?active=true" -H "Authorization: Bearer $KEY"   # [read]

# [write] build and save a quote; does NOT send it
curl -s -X POST "$API/api/v1/gigs/GIG_ID/quote" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"lines":[{"package_id":"pk-reception"},{"package_id":"pk-djmc"}]}'

# [send + approval]
curl -s -X POST "$API/api/v1/gigs/GIG_ID/quote/send" -H "Authorization: Bearer $SEND_KEY" \
  -H "Content-Type: application/json" -d '{"approved_by":"rohan"}'
```

### Contracts, invoices, payments

```bash
curl -s "$API/api/v1/invoices?overdue=true" -H "Authorization: Bearer $KEY"       # [read]
curl -s "$API/api/v1/contracts?status=sent" -H "Authorization: Bearer $KEY"       # [read]

# [write] raise an invoice — items keep their section grouping
curl -s -X POST "$API/api/v1/invoices" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"client_id":"CLIENT_ID","gig_id":"GIG_ID","items":[
        {"section":"Reception","name":"Reception DJ package","price":2500},
        {"section":"Reception","name":"Cocktail hour","price":0,"is_included":true}]}'

# [write] record a manual payment; updates status and the gig's milestones in one transaction
curl -s -X POST "$API/api/v1/invoices/INVOICE_ID/payments" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"amount":875,"method":"zelle","received_at":"2027-03-15","note":"Deposit"}'

# [write] prepare contract + deposit invoice as drafts, with a checklist
curl -s -X POST "$API/api/v1/gigs/GIG_ID/booking-bundle" -H "Authorization: Bearer $KEY" \
  -H "Idempotency-Key: bundle-GIG_ID"

# [send + approval] send both
curl -s -X POST "$API/api/v1/gigs/GIG_ID/booking-bundle/send" -H "Authorization: Bearer $SEND_KEY" \
  -H "Content-Type: application/json" -d '{"approved_by":"rohan"}'
```

Payment methods: `venmo`, `zelle`, `check`, `cash`, `card`, `other`. Payment
is recorded manually; there is no payment processor in this pass.

### Operations — "only ping Rohan when it matters"

```bash
# [read] overdue invoices, unsigned contracts, stale enquiries, holds about to
# lapse, gigs missing an email or a fee, balances due soon, follow-ups due.
# Sorted worst first, each with a suggested next action.
curl -s "$API/api/v1/needs-attention" -H "Authorization: Bearer $KEY"

# [read] enough context to draft each follow-up without another call
curl -s "$API/api/v1/follow-ups/due" -H "Authorization: Bearer $KEY"

# [read] headline numbers, computed from the same records the lists return
curl -s "$API/api/v1/dashboard/summary" -H "Authorization: Bearer $KEY"

# [read] every write, append-only; contact details are redacted
curl -s "$API/api/v1/audit-log?resource=invoice&limit=20" -H "Authorization: Bearer $KEY"

# [read] / [admin]
curl -s "$API/api/v1/settings" -H "Authorization: Bearer $KEY"
curl -s -X PATCH "$API/api/v1/settings" -H "Authorization: Bearer $ADMIN_KEY" \
  -H "Content-Type: application/json" -d '{"deposit":{"type":"percent","value":25}}'

# [admin] full backup
curl -s "$API/api/v1/export" -H "Authorization: Bearer $ADMIN_KEY" > backup.json
```

### The deposit rule

One setting, used by contracts and invoices alike:

```json
{ "deposit": { "type": "percent", "value": 25, "described": "25%" } }
```

Set `{"type":"flat","value":200}` for a flat deposit instead. Changing it
affects new quotes, new contracts and the invoice quick-fill. **Contracts and
invoices already saved keep their own stored amounts.**

---

## Webhooks

`POST /webhooks` (admin) with a URL and event types. The signing secret is
returned **once**.

Deliveries carry `X-ClientFlow-Signature: t=<unix>,v1=<hmac-sha256>` over
`<t>.<body>`. Verify it, and reject a timestamp more than five minutes old.

Events: `inquiry.created`, `gig.status_changed`, `hold.expiring`,
`quote.sent`, `contract.sent`, `contract.signed`, `invoice.sent`,
`invoice.paid`, `invoice.overdue`, `follow_up.due`,
`client.contact_updated`.

Payloads carry ids and the event, never a client's contact details — a
webhook URL is a third party. Delivery is attempted three times with backoff;
a subscription is disabled after five consecutive failures.

---

## Versioning

Everything lives under `/api/v1`. Additive changes — new fields, new
endpoints, new optional parameters — happen in place. Anything that would
break a caller (removing a field, changing a type, tightening validation)
goes to `/api/v2`, and `/api/v1` keeps working. `GET /` lists the live routes
at any time.

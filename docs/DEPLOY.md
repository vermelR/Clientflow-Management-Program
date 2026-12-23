# Deploying, and handing Muse a key

Nothing in this guide has been run against your live project. Every command
below is for you to run, in this order, when you are ready.

---

## 0. Before anything

```bash
cd functions
npm install
npm run typecheck
npm test
```

All three must pass. `npm test` runs 149 checks and needs no network, no
Firebase and no credentials.

---

## 1. Publish the Firestore rules — do this first

**This is not optional, and it fixes a live bug.** The shipped `apiKeys` rule
checks a field called `ownerUid`, but key documents have always stored `uid`.
Against the current published rules, creating or listing an API key in the app
is denied. The corrected rules are in `firestore.rules`.

```bash
firebase deploy --only firestore:rules
firebase deploy --only firestore:indexes
```

The rules also now cover the collections this pass added:

| Path | Who can reach it from a browser |
|---|---|
| `djclientflow/{uid}/audit` | owner can read; nobody can write (the Admin SDK bypasses rules) |
| `djclientflow/{uid}/communications` | owner can read and add; never edit or delete |
| `djclientflow/{uid}/webhooks` | **nobody** — these hold signing secrets |
| `djclientflow/{uid}/webhookDeliveries` | **nobody** |
| `idempotencyKeys` | **nobody** — they hold stored responses |

A key minted in the browser can now only ever carry `read` and `write`.
`send` and `admin` come from the CLI, which only you run.

---

## 2. Upgrade to Blaze

Cloud Functions needs the pay-as-you-go plan: Firebase Console → ⚙️ → Usage
and billing → Modify plan. The free allowance covers roughly two million
calls a month, so one agent on one account should cost nothing, but a card
has to be on file.

---

## 3. Deploy the function

```bash
cd functions
npm run build
firebase deploy --only functions:api
```

Deploy writes the address it answers on — something like
`https://api-abc123-uc.a.run.app`. Check it:

```bash
curl -s https://YOUR-ADDRESS/health
# {"status":"ok","version":"1.0.0","time":"…","base_path":"/api/v1"}
```

Paste that address into the app under **Settings → API access** so the
examples shown there are correct.

### The scheduled jobs

`dailySweep` and `retryWebhooks` deploy with the function but **do nothing
until you turn them on**, because each only runs for accounts whose settings
contain `scheduledJobsEnabled: true`. Deploying them changes no behaviour.

To enable, with an admin key:

```bash
curl -s -X PATCH "$API/api/v1/settings" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"scheduled_jobs_enabled":true}'
```

> Not yet wired: `scheduled_jobs_enabled` is not in the settings schema, so
> that call is currently a no-op. Set the field directly in the Firestore
> console (`djclientflow/{your-uid}` → `settings.scheduledJobsEnabled` →
> `true`) until it is added. Listed here so the gap is visible rather than
> silent.

`dailySweep` runs at 08:00 New York time and emits `invoice.overdue`,
`hold.expiring` and `follow_up.due`. It writes nothing and its event ids are
derived from the date, so running it twice in a day is harmless.

---

## 4. Create your keys

```bash
cd functions
export DJCF_OWNER_UID=your-firebase-uid     # Settings → Cloud sync in the app
export DJCF_PROJECT_ID=your-project-id
export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json

npm run api-key:create -- --name muse --scopes read,write
```

The key is printed **once**. Put it straight into your secret store or shell
environment. Only its SHA-256 is saved, so it cannot be recovered.

```bash
npm run api-key:list                          # metadata only; never the keys
npm run api-key:rotate -- --name muse         # new key, old one revoked now
npm run api-key:revoke -- --name muse         # effective on the next request
```

Give Muse `read,write` and nothing else. Add `send` only when you want an
agent able to put things in front of clients — and even then every send still
needs `approved_by: "rohan"`.

---

## 5. Back-fill the schema — dry run first

Everything this pass added is optional with a safe default, so the app works
without this. Running it makes the defaults explicit and seeds the rate card.

```bash
cd functions
npm run backfill -- --uid $DJCF_OWNER_UID            # DRY RUN — writes nothing
npm run backfill -- --uid $DJCF_OWNER_UID --apply    # only after you've read it
```

The dry run prints every change with a reason. Read the lines marked
**FLAGGED**: those are packages priced at $0, which it will treat as
*included* items. If one of them is actually a missing price, fix it in the
app before applying.

It never overwrites an existing value, never resets the invoice or contract
counters, and is idempotent — a second run has nothing to do.

---

## 6. Hand Muse the key

See [MCP.md](MCP.md) for the client configuration. Short version: build
`functions/`, point the MCP client at `functions/lib/src/mcp/stdio.js`, and
pass `DJCF_API_KEY` through the environment.

---

## Verifying it yourself

A checklist you can work through in about five minutes.

```bash
# 1. The emulator, with no cloud involved at all
cd functions
npm run test:emulator        # needs Java; 12 checks against real Firestore

# 2. Health, unauthenticated
curl -s $API/health

# 3. Identity — confirms the key, its scopes and your business
curl -s "$API/api/v1/me" -H "Authorization: Bearer $KEY"

# 4. What needs attention right now
curl -s "$API/api/v1/needs-attention" -H "Authorization: Bearer $KEY" | head -40

# 5. A test enquiry, then check it in the app under Clients
curl -s -X POST "$API/api/v1/inquiries" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -H "Idempotency-Key: my-test-1" \
  -d '{"client":{"name":"Test Enquiry"},"lead_source":"other",
       "gig":{"type":"Test","date":"2028-01-01"}}'

# 6. Send it again with the same Idempotency-Key — no second client appears
#    (the response repeats, with Idempotent-Replay: true)

# 7. Prove a gate holds: this must fail with 422
curl -s -X PATCH "$API/api/v1/gigs/THAT_GIG_ID" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"status":"booked"}'

# 8. Revoke, and watch the next request fail with 401
npm run api-key:revoke -- --name muse
curl -s "$API/api/v1/me" -H "Authorization: Bearer $KEY"
```

Then delete the test client in the app.

---

## Rolling back

**The function.** Cloud Functions keeps previous versions:

```bash
gcloud functions deploy api --source=. --region=us-central1   # redeploy a known-good build
# or remove it entirely:
firebase functions:delete api --region us-central1
```

Deleting the function stops the API dead. The web app is untouched by it —
they share data, not code.

**The rules.** Firebase Console → Firestore → Rules → History, and republish
any earlier version. Note that reverting past this pass's change re-breaks
API-key creation in the app.

**The front-end.** It deploys from GitHub Pages on push:

```bash
git revert <commit> && git push
```

**The data.** Take a backup first — `GET /api/v1/export` with an admin key
gives you the whole account as JSON. The backfill is additive, so there is
nothing to undo structurally; if you want a field gone, remove it in the
Firestore console.

---

## What is not deployed and not running

Stated plainly so nothing here is a surprise:

- Nothing in this pass has been deployed. No function, no rule, no index.
- No migration has been run against your data.
- No email, invoice or contract has been sent to anyone.
- The API has never run against your live Firestore — only against the
  emulator and an in-memory store.

# Deploying, and handing Muse a key

Nothing here has been run against the live project. Work through it in order.
Commands start from the repository's top folder unless they say otherwise.

You need Node 22 and the Firebase CLI (`npm install -g firebase-tools`), signed
in with `firebase login`. The emulator tests also need Java 25 or newer.

---

## 1. Check the build

```bash
cd functions && npm install && npm run typecheck && npm run lint && npm test
```

Optional, with everything local and no cloud involved:

```bash
cd functions && npm run test:emulator
```

## 2. Take a backup

In the app, use the backup export in Settings and keep the file.

## 3. Upgrade the project to Blaze

Firebase console → ⚙ → Usage and billing. Cloud Functions needs the
pay-as-you-go plan. One agent on one account should sit inside the free
allowance, but set a budget alert.

## 4. Release the web app first

The new app merges with changes made elsewhere. **The app as it is live today
saves its whole copy over the top, so it can erase what the API wrote.** Merge
this branch into the default branch, wait for the GitHub Pages deploy, then
close and reopen the app on every phone and computer that uses it.

## 5. Settings for the functions

Create `functions/.env` (it is gitignored; names are in
[`.env.example`](../.env.example)). Every value is optional.

| Name | What it does |
|---|---|
| `DJCF_SITE_URL` | Where client links point. Defaults to the GitHub Pages address. |
| `DJCF_ENABLE_SEND_TOOLS` | `true` lets MCP offer the send and book tools. Leave off for Muse. |
| `DJCF_PUBLIC_INQUIRY_UID` | Your uid, to accept the website form. Leave out to keep it closed. |
| `DJCF_TURNSTILE_SECRET` | Cloudflare Turnstile secret, for the website form's bot check. |

## 6. Deploy

```bash
firebase deploy --only firestore:rules,firestore:indexes
```

```bash
firebase deploy --only functions
```

The rules also fix a live bug: creating or listing an API key in the app is
currently refused. The indexes command also sets the 24-hour expiry on stored
idempotency answers. Indexes take a few minutes to build.

The second command deploys five functions:

| Function | What it does |
|---|---|
| `api` | The HTTP API and MCP endpoint. |
| `onAccountChange` | Sends webhooks for changes made in the app. |
| `onContractSigned` | Copies a client's signature into your account, even with the app closed. |
| `dailySweep` | 9:00 AM New York: overdue invoices, lapsing holds, follow-ups due. |
| `retryWebhooks` | Every 5 minutes: second and later tries at failed webhooks. |

Take the address printed for `api` and check it:

```bash
curl -s "https://YOUR-API-ADDRESS/api/v1/health"
```

## 7. Fill in the new fields

The command line tools need to reach your Firestore. Sign in once with
`gcloud auth application-default login`, then set your project and uid (the
uid is in the Firebase console under Authentication → Users):

```bash
export DJCF_PROJECT_ID=your-project-id DJCF_OWNER_UID=your-uid
```

A dry run lists every change and writes nothing:

```bash
cd functions && npm run backfill
```

Lines marked `CHECK` are $0 packages it would mark as Included. If one is
really a missing price, fix it in the app first. It also lists any standard
rate-card package you do not have. Then:

```bash
cd functions && npm run backfill -- --apply
```

Add `--seed-rate-card` (dry run first) to create the missing packages. It
never replaces a value you already have, and a second run finds nothing to do.

## 8. Create Muse's key

```bash
cd functions && npm run api-key:create -- --name muse --scopes read,write
```

It is shown once. Put it straight into Muse's secret store, never a file or a
chat. Then see [MCP.md](MCP.md).

```bash
cd functions && npm run api-key:list
```

```bash
cd functions && npm run api-key:rotate -- --name muse
```

```bash
cd functions && npm run api-key:revoke -- --name muse
```

Rotating and revoking take effect on the next request. If you want an admin
key for the steps below, make a separate one and never give it to an agent.

## 9. Switch on the daily check, if you want it

`dailySweep` does nothing until you allow it:

```bash
curl -s -X PATCH "$API/api/v1/settings" -H "Authorization: Bearer $ADMIN_KEY" --json '{"scheduled_jobs_enabled":true}'
```

It only produces webhook events; it never messages a client.

## 10. The website form, if you want it

Three things must all be true: `DJCF_PUBLIC_INQUIRY_UID` is set,
`public_inquiries_enabled` is `true` in the API's settings, and the page is
served from the same origin as `DJCF_SITE_URL`. Set
`DJCF_TURNSTILE_SECRET` too before putting it on a public page.

---

## Try it: five minutes

```bash
export API=https://YOUR-API-ADDRESS
```

1. `/me` names your business and shows only `read` and `write`.

   ```bash
   curl -s "$API/api/v1/me" -H "Authorization: Bearer $KEY"
   ```

2. Log a test enquiry. It appears in the open app within seconds.

   ```bash
   curl -s "$API/api/v1/inquiries" -H "Authorization: Bearer $KEY" -H "Idempotency-Key: my-test-1" --json '{"client":{"name":"Test Enquiry"},"lead_source":"other","gig":{"type":"Test","date":"2028-01-01"}}'
   ```

3. Run it again. The same answer comes back and there is still one client.
4. Try to book it, using the gig id from step 2. This must be refused with
   `approval_required`.

   ```bash
   curl -s -X PATCH "$API/api/v1/gigs/THE_GIG_ID" -H "Authorization: Bearer $KEY" --json '{"status":"booked"}'
   ```

5. Edit the test client in the app while it is open on another device. Both
   changes survive.
6. Open an existing invoice, a live quote link and a signed contract. They
   read as they did before.
7. Delete the test gig and client in the app.

---

## Rolling back

- **Stop the agent:** revoke its key.
- **Stop the API:** the app keeps working without it.

  ```bash
  firebase functions:delete api onAccountChange onContractSigned dailySweep retryWebhooks --region us-central1
  ```

- **Go back a version:** check out the earlier commit and deploy again.
- **Rules:** Firebase console → Firestore → Rules → History. The previous
  version brings back the API-key bug.
- **Web app:** `git revert` the commit on the default branch and push. Revoke
  API keys first, because the older app can overwrite what the API writes.
- **Data:** restore the backup from step 2 in the app. The new fields are
  additions, so leaving them in place is harmless.

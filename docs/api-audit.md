# ClientFlow — current-state audit

Sections 1 to 8 describe the repository as it was at commit `86e68ae`, before
the API work: what the code actually did, not what it was supposed to do.
Section 11 lists what has changed since. Where this contradicts the brief, the contradiction is
called out and the existing behaviour wins.

---

## 1. How it is built and hosted

| | |
|---|---|
| Front end | Plain HTML, CSS and JavaScript. **No build step, no bundler, no dependencies.** `app.js` is a single 7.2k-line IIFE. |
| Hosting | GitHub Pages, deployed by `.github/workflows/deploy-pages.yml` on every push to the default branch (`claude/beautiful-albattani-2pb1q7`). |
| Client pages | `index.html` (the app), `quote.html` + `quote.js` (a client's live quote), `contract.html` + `contract.js` (a client signing). |
| Offline | `sw.js`, a network-first service worker. `CACHE` must be bumped on release or stale files are served. |
| Existing server code | `functions/` — plain JavaScript, `core.js` (routing + handlers) and `index.js` (Firestore adapter). Added in the previous pass. **Never deployed.** |
| Lint / typecheck / test / build commands | **None exist in the repository.** No `package.json` at the root, no test runner, no linter, no CI beyond the Pages deploy. The browser suites used during development were kept outside the repo and are gone. |

## 2. Authentication

Firebase Auth, configured in `firebase-config.js` (project `rnd---client-management-b21e5`).

- Email/password and Google sign-in (`signInWithPopup`, with `linkWithPopup` /
  `reauthenticateWithPopup` to attach Google to an email account).
- The signed-in `uid` is the only scoping key. Local cache is namespaced per uid
  (`djclientflow.v1.<uid>`), and signing out clears the Google token so one
  account can never inherit another's session.
- Gmail and Calendar access ride on the **same** Google sign-in, as browser-held
  OAuth access tokens (one hour, silently renewed through Google Identity
  Services using `DJCF_GOOGLE_CLIENT_ID`).

## 3. The data model — the single most important fact

**There is no collection per resource.** One DJ's entire database is a *single
Firestore document*:

```
djclientflow/{uid}
  ├─ settings    (map)
  ├─ clients     (array of maps)
  ├─ events      (array of maps)   ← "gigs"
  ├─ invoices    (array of maps)
  ├─ contracts   (array of maps)
  ├─ packages    (array of maps)
  ├─ deviceId    (string)  which device wrote last
  ├─ updatedAt   (server timestamp)
  └─ schema      (2)
```

Every write is a read-modify-write of that whole document. The web app keeps a
full copy in `localStorage`, syncs it with `onSnapshot`, and pushes the whole
document back on change.

Other collections that do exist:

| Path | Purpose | Who reads it |
|---|---|---|
| `djclientflow/{uid}/files/{fileId}` | uploaded invoice PDFs (≤700 KB sync to cloud) | owner only |
| `shared/{shareId}` | a published snapshot of one quote/invoice for a client's live link | **world-readable by id**, owner-writable |
| `contracts/{contractId}` | a published contract out for signature | world-readable by id; one unauthenticated write allowed (the client's signature) |
| `apiKeys/{sha256}` | API keys (hash only) | owner lists own; server reads via Admin SDK |

### Record shapes (as stored)

**client** — `id, createdAt, name, email, phone, company, source, notes,
plannerName, plannerEmail`

**event (gig)** — `id, clientId, title, type, status, date, endDate, startTime,
endTime, venue, address, guestCount, fee, needs, notes, schedule[], expenses[]`
- `schedule[]`: `{ id, date, name, startTime, endTime, venue }` — the running
  order of a multi-day booking.
- `expenses[]`: `{ id, category, name, amount }`.
- `status` ∈ `inquiry | booked | completed | cancelled`.

**invoice** — `id, number, clientId, eventId, status, issueDate, dueDate,
taxRate, groups[], discounts[], payments[], notes, hotelEnabled, hotelText`
and, for an uploaded PDF, `kind: "uploaded", manualTotal, file{}`.
- `groups[]`: `{ name, items[] }`; `items[]`: `{ name, qty, price, comp, details[] }`.
- `payments[]`: `{ id, date, amount, method, note }`.
- `status` stored as `draft | sent | paid`; `partial` and `overdue` are **derived
  at display time**, never stored.

**contract** — `id, number, title, clientId, eventId, invoiceId, date,
sections[], terms{}, status, sentAt, dj{}, client{}, share{}` where `terms` is
`{ fee, depositPercent, overtimeRate, cancelDays, cancelPercent, hotelRequired }`.

**package** — `id, name, qty, price, details[], createdAt`.

**settings** — `currency, taxRate, invoicePrefix, nextInvoiceNumber,
paymentInstructions, defaultDueDays, hotelText, googleClientId, calendlyUrl,
showGoogleCalendar, contractPrefix, nextContractNumber, contractTemplate,
signature, apiBaseUrl, businessName, ownerName, email, phone, address, logoText,
logoImg`.

## 4. Money, numbering, and the deposit question

- **Money is stored as JavaScript numbers of dollars** (`price: 2400`,
  `amount: 1000`). Not cents. Not strings.
- **Invoice numbers**: `settings.invoicePrefix` + `nextInvoiceNumber` padded to 3
  (`INV-007`). The counter advances only when a number was taken from it.
  Contracts use `contractPrefix` / `nextContractNumber` the same way.
- **Deposit, as it actually stands:**
  - Contracts: `terms.depositPercent`, prefilled **25**, written into the
    contract wording through `{{depositPercent}}`.
  - Invoices: **there is no deposit setting at all.** The payment dialog offers
    quick-fill chips computed inline — 25%, 50%, full balance — and a "Log 50%
    deposit" button.
  - **There is no `$200` flat prefill anywhere in this repository.** The brief
    says new invoices prefill $200 flat; the only `200`s in `app.js` are a
    sample-data payment, `PACKAGE_LIMIT`, a logo size cap and timeouts. See
    §9.2 for how this is resolved.

## 5. Included / comped line items

An invoice item carries a boolean `comp`. When true the invoice prints `COMP` in
both the price and total columns and the item contributes 0 to the subtotal.

There is **no `$0 means included` convention**: `comp` is already an explicit
flag, and a `price: 0` item with `comp: false` would print `$0.00`. The brief's
`is_included` is therefore a rename of an existing concept, not a new one.

## 6. How quotes, contracts and invoices reach a client

- **Live quote link** — a client-safe snapshot of an invoice is published to
  `shared/{32-hex}` and read by `quote.html` over `onSnapshot`, so the page stays
  current. Revoking writes a tombstone.
- **Contract signing** — the contract is published to `contracts/{32-hex}`,
  read by `contract.html`. The client types or draws a signature; the page makes
  **one** write (`clientSigned`, `clientSignature`), which the Firestore rules
  permit only while the contract is live and unsigned. The app's listener copies
  the signature back into the account.
- **Email** — the Gmail REST API, called **from the browser** with the signed-in
  user's own OAuth token. Invoices can carry the uploaded PDF as a MIME
  attachment. The planner is CC'd on quotes and invoices, never on contracts.
- **PDF** — there is no PDF generator; printing uses `window.print()` against a
  hidden `#printArea`.

> **This is the hard constraint on §7's send endpoints.** The credential that can
> send mail exists only inside the signed-in browser tab. A Cloud Function has no
> way to send as Rohan without new Google credentials (a service account with
> domain-wide delegation, or a stored refresh token), which the brief does not
> provide and which is out of scope for this pass. See §9.5.

## 7. Calendar and Calendly today

- **Calendly** is a URL in settings. The app builds prefilled booking links
  (`name`, `email`, `a1`) for a client to pick a time. There is no Calendly API
  call anywhere.
- **Google Calendar** is read-only (`calendar.events.readonly`), fetched in the
  browser for the month being viewed, so that bookings Calendly wrote appear on
  the calendar page. Nothing is ever written to a calendar.

## 8. Security rules as they stand

`firestore.rules` grants: owner-only access to `djclientflow/{uid}` and its
`files` subcollection; public `get` (never `list`) on `shared` and `contracts`
by unguessable id with owner-only writes, plus the single client-signature write;
owner-managed `apiKeys`. Everything else is denied. There is **no
`firestore.indexes.json`** in the repository.

---

## 9. Conflicts with the brief, and how each is resolved

Per §1.3 of the brief: adapt to the existing model, document, never silently
restructure.

**9.1 — Resources are arrays in one document, not collections.**
The API cannot query, index or paginate server-side the way a collection-backed
API would. Resolution: the service layer loads the account document once per
request and filters, sorts and paginates in memory; every write runs inside a
`runTransaction` read-modify-write. Cursor pagination is implemented over a
stable sort key rather than Firestore cursors. Indexes are therefore only
required for the genuinely new collections. Scale is fine for a one-DJ account
(a full account is tens of KB) and the 1 MB document ceiling is already guarded
in the app.

**9.2 — The $200 flat deposit does not exist.**
Resolution: one setting, `settings.deposit = { type: "percent", value: 25 }`,
which matches the contract default exactly and therefore changes nothing that is
already saved. Invoice quick-fill and contract terms both read it. Existing
contracts keep their own stored `terms.depositPercent`; the setting is only a
default for new ones. Flagged again in the final report.

**9.3 — `is_included` vs the existing `comp`.**
Resolution: `comp` stays the stored field. The API exposes `is_included`, and
the mapping is one line in each direction. A package gains
`pricing_status: "set" | "tbd" | "included"` and `included_in_package_id`
additively, so a TBD add-on can be represented without quoting $0.

Later change: a $0 line that is not a TBD item is also treated as included, as
the brief asks, and the app now prints **Included** where it printed `COMP`.

**9.4 — Money in cents.**
Existing data is dollar floats and the web app reads it directly, so converting
storage would break the live app. Resolution: storage stays dollars; all
arithmetic inside the API converts to integer cents, computes, and converts back
once. Rounding is tested (25% of $950 = $237.50).

**9.5 — Sending email cannot happen server-side.**
Resolution: the send endpoints enforce the `send` scope and the approval gate,
publish the client's live page, mark the record sent, log a communication and
return the link. Emailing it still happens in the browser, or by hand.
They never fork the Gmail code. This is a real limitation, not a design
preference, and it is stated in `docs/API.md` and the final report.

**9.6 — There is no `hold` status.**
Resolution: `hold` is added to the shared status list, additively, in both the
API and the app's status picker, with `hold_expires_at` on the gig.

**9.7 — No test/lint/build tooling exists.**
Resolution: TypeScript, a test runner and scripts are added **inside
`functions/` only**, which is already a separate npm package. The zero-build
front end is not touched.

---

## 10. Assumptions being made

1. One owner (`uid`) per deployment; the API is single-tenant in practice but
   scopes every read and write by the key's `uid` regardless.
2. Timezone `America/New_York` for anything where a local date matters; event
   dates are **local date strings** (`YYYY-MM-DD`) and must not be parsed as UTC.
3. The account document stays well under Firestore's 1 MB limit.
4. Nobody edits the account document by hand outside the app and this API.
5. `schema: 2` is current; new fields are additive and read with defaults, so an
   older app build ignores them harmlessly.

---

## 11. What changed since the audit

**The app's sync.** It used to push its whole copy over the cloud, so an API
write made while a device was offline, or had a form open, could be lost. It
now merges both sides inside a transaction (`sync-merge.js`).

**Stored fields, all optional and additive** (`schema` stays `2`):

| Record | Added |
|---|---|
| client | `leadSource, referrerName, channelHandle, preferredContact, lastContactAt, nextFollowUpAt` |
| gig | status `hold`; `inquiryReceivedAt, leadSource, referrerName, channelHandle, dateTbd, holdExpiresAt, decisionDeadline, lastContactAt, nextFollowUpAt, quoteAmount, quoteStatus, quoteSentAt, quoteLines, quoteDiscount, quoteTaxRate, quoteReasons, quoteShare, travelMiles, travelFee, loadInAt, loadInContact, setupAt, depositAmount, depositPaidAt, balanceDueAt, balancePaidAt, needsApproval, needsApprovalReasons, approvedBy, approvedAt, approvedFee` |
| invoice | `depositDue, bundleGigId, sendRequestedAt, sendRequestedBy, needsApproval, needsApprovalReasons, approvedBy`; items gain `packageId, includedInPackageId`; payments gain `recordedAt` |
| contract | `bundleGigId, customSections, sendRequestedAt, sendRequestedBy, needsApproval, needsApprovalReasons, approvedBy`; terms gain `depositType, depositValue` |
| package | `description, isIncluded, includedInPackageId, standalonePrice, pricingStatus, eventTypes, active, sortOrder` |
| settings | `deposit, overtimeRate, cancelDays, cancelPercent, hotelRequired, paymentMethods, followUpCadence, staleInquiryDays, holdDurationDays, requireApprovalToSend, publicInquiriesEnabled, scheduledJobsEnabled, emailTemplates` |
| all lists | `deletedAt, updatedAt` |

**New paths:** `djclientflow/{uid}/audit`, `communications`, `webhooks`,
`webhookDeliveries`, and top-level `idempotencyKeys`.

**A clash to settle.** The open `security-hardening` pull request moves this
same data to a different layout (`schema: 3`). It and this API cannot both go
in as they stand. The app and the API both refuse to write to an account whose
schema is newer than they know, so nothing would be damaged, but the API would
stop working.

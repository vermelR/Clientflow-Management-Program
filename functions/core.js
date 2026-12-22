/* ============================================================
   DJ ClientFlow — the API an agent talks to.

   Everything here is pure: it takes a `store` and returns a
   response. Firestore lives behind that store (see index.js), so
   this file can be exercised without a project, a network or a
   deployment — which is the only way it gets tested honestly.

   One DJ's whole database is a single Firestore document, so every
   write is a read-modify-write. They all go through store.update(),
   which runs inside a transaction: an agent can never land on top of
   what the app is saving at the same moment.
   ============================================================ */

"use strict";

const API_VERSION = "v1";

/* ---------------- Small helpers ---------------- */

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function todayISO(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function addDaysISO(iso, days) {
  const [y, m, d] = String(iso).split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + days);
  return todayISO(dt);
}

function isISODate(v) { return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v); }

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round2(n) { return Math.round(n * 100) / 100; }

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const bad = (msg, details) => new ApiError(400, "invalid_request", msg, details);
const missing = what => new ApiError(404, "not_found", `${what} not found`);

/* ---------------- Invoice maths (mirrors the app) ---------------- */

function itemAmount(it) {
  return it.comp ? 0 : num(it.price) * num(it.qty, 1);
}
function invSubtotal(inv) {
  if (inv.kind === "uploaded") return num(inv.manualTotal);
  return (inv.groups || []).reduce(
    (s, g) => s + (g.items || []).reduce((t, it) => t + itemAmount(it), 0), 0);
}
function invTax(inv) {
  if (inv.kind === "uploaded") return 0;
  return invSubtotal(inv) * (num(inv.taxRate) / 100);
}
function invDiscountTotal(inv) {
  if (inv.kind === "uploaded") return 0;
  return (inv.discounts || []).reduce((s, d) => s + Math.abs(num(d.amount)), 0);
}
function invTotal(inv) { return round2(invSubtotal(inv) + invTax(inv) - invDiscountTotal(inv)); }
function invPaid(inv) { return round2((inv.payments || []).reduce((s, p) => s + num(p.amount), 0)); }
function invBalance(inv) { return round2(invTotal(inv) - invPaid(inv)); }

function invStatus(inv, today) {
  if (invBalance(inv) <= 0 && invPaid(inv) > 0) return "paid";
  if (inv.status === "draft") return "draft";
  if (inv.dueDate && inv.dueDate < today) return "overdue";
  if (invPaid(inv) > 0) return "partial";
  return inv.status || "draft";
}

function eventEnd(e) { return e.endDate && e.endDate > e.date ? e.endDate : e.date; }

function gigExpenseTotal(e) {
  return round2((e.expenses || []).reduce((s, x) => s + num(x.amount), 0));
}

/* ---------------- Shapes returned to the agent ----------------
   Deliberately flatter than what the app stores: an agent should not
   have to know about groups, comp flags or the hotel clause to answer
   "who owes me money". */

function clientOut(c) {
  return {
    id: c.id,
    name: c.name || "",
    email: c.email || "",
    phone: c.phone || "",
    company: c.company || "",
    source: c.source || "",
    notes: c.notes || "",
    plannerName: c.plannerName || "",
    plannerEmail: c.plannerEmail || "",
  };
}

function gigOut(e, state) {
  const invoices = (state.invoices || []).filter(i => i.eventId === e.id);
  const invoiced = round2(invoices.reduce((s, i) => s + invTotal(i), 0));
  return {
    id: e.id,
    title: e.title || "",
    clientId: e.clientId || "",
    type: e.type || "",
    status: e.status || "inquiry",
    date: e.date || "",
    endDate: eventEnd(e),
    startTime: e.startTime || "",
    endTime: e.endTime || "",
    venue: e.venue || "",
    address: e.address || "",
    guestCount: e.guestCount || "",
    quotedFee: num(e.fee),
    invoicedTotal: invoiced,
    revenue: invoices.length ? invoiced : num(e.fee),
    expenses: gigExpenseTotal(e),
    profit: round2((invoices.length ? invoiced : num(e.fee)) - gigExpenseTotal(e)),
    schedule: (e.schedule || []).map(r => ({
      date: r.date || "", name: r.name || "",
      startTime: r.startTime || "", endTime: r.endTime || "", venue: r.venue || "",
    })),
    needs: e.needs || "",
    notes: e.notes || "",
    invoiceIds: invoices.map(i => i.id),
  };
}

function invoiceOut(inv, today) {
  return {
    id: inv.id,
    number: inv.number || "",
    clientId: inv.clientId || "",
    eventId: inv.eventId || "",
    status: invStatus(inv, today),
    issueDate: inv.issueDate || "",
    dueDate: inv.dueDate || "",
    currency: "USD",
    subtotal: round2(invSubtotal(inv)),
    tax: round2(invTax(inv)),
    taxRate: num(inv.taxRate),
    discountTotal: round2(invDiscountTotal(inv)),
    total: invTotal(inv),
    paid: invPaid(inv),
    balance: invBalance(inv),
    items: (inv.groups || []).flatMap(g => (g.items || []).map(it => ({
      section: g.name || "",
      name: it.name || "",
      qty: num(it.qty, 1),
      price: it.comp ? 0 : num(it.price),
      comp: !!it.comp,
      amount: round2(itemAmount(it)),
      includes: (it.details || []).map(d => ({ name: d.name || "", qty: num(d.qty, 1) })),
    }))),
    discounts: (inv.discounts || []).map(d => ({ name: d.name || "", amount: Math.abs(num(d.amount)) })),
    payments: (inv.payments || []).map(p => ({
      id: p.id, date: p.date || "", amount: num(p.amount),
      method: p.method || "", note: p.note || "",
    })),
    notes: inv.notes || "",
    uploaded: inv.kind === "uploaded",
  };
}

function contractOut(ct) {
  return {
    id: ct.id,
    number: ct.number || "",
    title: ct.title || "",
    clientId: ct.clientId || "",
    eventId: ct.eventId || "",
    date: ct.date || "",
    status: ct.status === "void" ? "void"
      : ct.client && ct.client.signedAt ? "signed"
        : ct.sentAt ? "sent" : "draft",
    signedByDj: !!(ct.dj && ct.dj.signedAt),
    signedByClient: !!(ct.client && ct.client.signedAt),
    clientSignedAt: (ct.client && ct.client.signedAt) || "",
    fee: num(ct.terms && ct.terms.fee),
  };
}

function packageOut(p) {
  return {
    id: p.id,
    name: p.name || "",
    price: p.price === "" || p.price == null ? null : num(p.price),
    qty: num(p.qty, 1),
    includes: (p.details || []).map(d => ({ name: d.name || "", qty: num(d.qty, 1) })),
  };
}

/* ---------------- Building records the app will understand ---------------- */

function buildInvoice(body, state, today) {
  if (!body.clientId) throw bad("clientId is required");
  if (!(state.clients || []).some(c => c.id === body.clientId)) throw missing("client");
  if (body.eventId && !(state.events || []).some(e => e.id === body.eventId)) throw missing("gig");

  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw bad("at least one item is required");

  // Items carry their own section name; same name means same section,
  // which is how the app groups them on the page.
  const groups = [];
  items.forEach(raw => {
    if (!raw || typeof raw.name !== "string" || !raw.name.trim()) {
      throw bad("every item needs a name");
    }
    const section = (raw.section || "Services").trim();
    let group = groups.find(g => g.name === section);
    if (!group) { group = { name: section, items: [] }; groups.push(group); }
    group.items.push({
      name: raw.name.trim(),
      qty: num(raw.qty, 1),
      price: raw.comp ? 0 : num(raw.price),
      comp: !!raw.comp,
      details: (Array.isArray(raw.includes) ? raw.includes : [])
        .filter(d => d && d.name)
        .map(d => ({ name: String(d.name), qty: num(d.qty, 1) })),
    });
  });

  const settings = state.settings || {};
  const issueDate = body.issueDate || today;
  if (!isISODate(issueDate)) throw bad("issueDate must look like 2026-07-04");
  const dueDate = body.dueDate || addDaysISO(issueDate, num(settings.defaultDueDays, 14));
  if (!isISODate(dueDate)) throw bad("dueDate must look like 2026-07-04");

  const status = body.status || "draft";
  if (!["draft", "sent", "paid"].includes(status)) {
    throw bad("status must be draft, sent or paid");
  }

  const number = body.number
    || `${settings.invoicePrefix || "INV-"}${String(num(settings.nextInvoiceNumber, 1)).padStart(3, "0")}`;

  return {
    id: newId(),
    number,
    clientId: body.clientId,
    eventId: body.eventId || "",
    status,
    issueDate,
    dueDate,
    taxRate: num(body.taxRate, num(settings.taxRate, 0)),
    groups,
    discounts: (Array.isArray(body.discounts) ? body.discounts : [])
      .filter(d => d && d.name)
      .map(d => ({ name: String(d.name), amount: Math.abs(num(d.amount)) })),
    payments: [],
    notes: typeof body.notes === "string" ? body.notes : (settings.paymentInstructions || ""),
    hotelEnabled: body.hotelClause !== false,
    hotelText: settings.hotelText || "",
  };
}

function buildClient(body) {
  if (!body.name || !String(body.name).trim()) throw bad("name is required");
  const out = { id: newId(), createdAt: todayISO(), name: String(body.name).trim() };
  ["email", "phone", "company", "source", "notes", "plannerName", "plannerEmail"].forEach(k => {
    if (body[k] != null) out[k] = String(body[k]);
  });
  return out;
}

function buildGig(body, state) {
  if (!body.title || !String(body.title).trim()) throw bad("title is required");
  if (!body.clientId) throw bad("clientId is required");
  if (!(state.clients || []).some(c => c.id === body.clientId)) throw missing("client");
  if (!isISODate(body.date)) throw bad("date must look like 2026-07-04");
  if (body.endDate && !isISODate(body.endDate)) throw bad("endDate must look like 2026-07-04");
  if (body.endDate && body.endDate < body.date) throw bad("endDate cannot be before date");

  const status = body.status || "inquiry";
  if (!["inquiry", "booked", "completed", "cancelled"].includes(status)) {
    throw bad("status must be inquiry, booked, completed or cancelled");
  }

  const schedule = (Array.isArray(body.schedule) ? body.schedule : [])
    .filter(r => r && (r.name || r.startTime))
    .map(r => ({
      id: newId(),
      date: isISODate(r.date) ? r.date : body.date,
      name: String(r.name || "").trim(),
      startTime: r.startTime || "",
      endTime: r.endTime || "",
      venue: String(r.venue || "").trim(),
    }))
    .sort((a, b) => (a.date || "").localeCompare(b.date || "")
      || (a.startTime || "").localeCompare(b.startTime || ""));

  const expenses = (Array.isArray(body.expenses) ? body.expenses : [])
    .filter(x => x && (x.name || x.amount))
    .map(x => ({
      id: newId(),
      category: String(x.category || "Other"),
      name: String(x.name || "").trim(),
      amount: num(x.amount),
    }));

  // A running order that runs past the end date widens the booking,
  // exactly as it does in the app.
  let endDate = body.endDate || "";
  schedule.forEach(r => { if (r.date > (endDate || body.date)) endDate = r.date; });

  return {
    id: newId(),
    title: String(body.title).trim(),
    clientId: body.clientId,
    type: String(body.type || "Other"),
    status,
    date: body.date,
    endDate: endDate && endDate > body.date ? endDate : "",
    startTime: body.startTime || "",
    endTime: body.endTime || "",
    venue: String(body.venue || ""),
    address: String(body.address || ""),
    guestCount: body.guestCount == null ? "" : String(body.guestCount),
    fee: body.fee == null ? "" : num(body.fee),
    needs: String(body.needs || ""),
    notes: String(body.notes || ""),
    schedule,
    expenses,
  };
}

/* ---------------- Patching ---------------- */

const CLIENT_FIELDS = ["name", "email", "phone", "company", "source", "notes", "plannerName", "plannerEmail"];
const GIG_FIELDS = ["title", "type", "status", "date", "endDate", "startTime", "endTime",
  "venue", "address", "guestCount", "needs", "notes"];

function applyPatch(record, body, fields) {
  let touched = 0;
  fields.forEach(k => {
    if (Object.prototype.hasOwnProperty.call(body, k)) {
      record[k] = body[k] == null ? "" : (typeof body[k] === "number" ? body[k] : String(body[k]));
      touched++;
    }
  });
  return touched;
}

/* ---------------- The routes ---------------- */

function listRoutes() {
  return [
    ["GET", "/me", "who the key belongs to, and what is in the account"],
    ["GET", "/summary", "money and workload at a glance"],
    ["GET", "/clients", "every client"],
    ["POST", "/clients", "add a client"],
    ["GET", "/clients/:id", "one client, with their gigs and invoices"],
    ["PATCH", "/clients/:id", "change a client"],
    ["GET", "/gigs", "every gig; ?from, ?to, ?status, ?clientId"],
    ["POST", "/gigs", "add a gig"],
    ["GET", "/gigs/:id", "one gig, with what it earns and costs"],
    ["PATCH", "/gigs/:id", "change a gig"],
    ["POST", "/gigs/:id/expenses", "add a cost to a gig"],
    ["GET", "/invoices", "every invoice; ?status, ?clientId, ?eventId"],
    ["POST", "/invoices", "raise an invoice"],
    ["GET", "/invoices/:id", "one invoice"],
    ["PATCH", "/invoices/:id", "change an invoice's status, dates or notes"],
    ["POST", "/invoices/:id/payments", "record a payment or deposit"],
    ["GET", "/contracts", "every contract, and who has signed"],
    ["GET", "/packages", "the saved line items"],
  ];
}

function createApi({ store, now = () => new Date() }) {

  async function handle(req) {
    const method = String(req.method || "GET").toUpperCase();
    const rawPath = String(req.path || "/").replace(/\/+$/, "") || "/";
    const query = req.query || {};
    const body = req.body && typeof req.body === "object" ? req.body : {};

    // An unauthenticated root that says what this is and how to get in.
    if (rawPath === "/" || rawPath === `/${API_VERSION}`) {
      return {
        status: 200,
        body: {
          name: "DJ ClientFlow API",
          version: API_VERSION,
          auth: "Authorization: Bearer <your API key>",
          docs: "/openapi.yaml",
          routes: listRoutes().map(([m, p, what]) => ({ method: m, path: `/${API_VERSION}${p}`, what })),
        },
      };
    }

    const prefix = `/${API_VERSION}`;
    if (!rawPath.startsWith(prefix + "/")) {
      throw new ApiError(404, "not_found", `Unknown path. Everything lives under ${prefix}/`);
    }
    const path = rawPath.slice(prefix.length);

    /* --- who is calling --- */
    const header = req.headers && (req.headers.authorization || req.headers.Authorization);
    const token = /^Bearer\s+(.+)$/i.exec(String(header || "").trim());
    if (!token) {
      throw new ApiError(401, "unauthenticated",
        "Send your key as: Authorization: Bearer <key>");
    }
    const key = await store.findKey(token[1].trim());
    if (!key) throw new ApiError(401, "unauthenticated", "That key is not valid.");
    if (key.revokedAt) throw new ApiError(401, "key_revoked", "That key has been revoked.");

    const scopes = Array.isArray(key.scopes) && key.scopes.length ? key.scopes : ["read", "write"];
    const writing = method !== "GET";
    if (writing && !scopes.includes("write")) {
      throw new ApiError(403, "read_only", "This key may only read.");
    }
    store.touchKey(key).catch(() => { /* a stamp is not worth failing a request over */ });

    const uid = key.uid;
    const today = todayISO(now());

    /* --- read-only routes --- */
    if (method === "GET") {
      const state = await store.read(uid);
      if (!state) throw new ApiError(404, "no_account", "That key's account has no data yet.");
      return { status: 200, body: readRoute(path, query, state, today) };
    }

    /* --- writes, all inside one transaction --- */
    const result = await store.update(uid, state => writeRoute(method, path, body, state, today));
    return { status: result.status, body: result.body };
  }

  /* ---------------- GET ---------------- */

  function readRoute(path, query, state, today) {
    const clients = state.clients || [];
    const events = state.events || [];
    const invoices = state.invoices || [];

    if (path === "/me") {
      const s = state.settings || {};
      return {
        businessName: s.businessName || "",
        ownerName: s.ownerName || "",
        email: s.email || "",
        counts: {
          clients: clients.length,
          gigs: events.length,
          invoices: invoices.length,
          contracts: (state.contracts || []).length,
          packages: (state.packages || []).length,
        },
      };
    }

    if (path === "/summary") {
      const year = today.slice(0, 4);
      const collected = round2(invoices.flatMap(i => i.payments || [])
        .filter(p => String(p.date || "").startsWith(year))
        .reduce((s, p) => s + num(p.amount), 0));
      const outstanding = round2(invoices
        .filter(i => i.status !== "draft" && invBalance(i) > 0)
        .reduce((s, i) => s + invBalance(i), 0));
      const spent = round2(events
        .filter(e => String(e.date || "").startsWith(year) && e.status !== "cancelled")
        .reduce((s, e) => s + gigExpenseTotal(e), 0));
      const upcoming = events
        .filter(e => eventEnd(e) >= today && e.status !== "cancelled" && e.status !== "completed")
        .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
      return {
        year: Number(year),
        collectedThisYear: collected,
        expensesThisYear: spent,
        keptThisYear: round2(collected - spent),
        outstanding,
        overdueInvoices: invoices.filter(i => invStatus(i, today) === "overdue").length,
        upcomingGigs: upcoming.length,
        nextGig: upcoming[0] ? gigOut(upcoming[0], state) : null,
        unsignedContracts: (state.contracts || [])
          .filter(c => contractOut(c).status === "sent").length,
      };
    }

    if (path === "/clients") {
      const q = String(query.q || "").toLowerCase();
      return {
        clients: clients
          .filter(c => !q || `${c.name} ${c.email} ${c.company}`.toLowerCase().includes(q))
          .map(clientOut),
      };
    }

    if (path === "/gigs") {
      let list = events.slice();
      if (query.status) list = list.filter(e => e.status === query.status);
      if (query.clientId) list = list.filter(e => e.clientId === query.clientId);
      if (query.from) list = list.filter(e => eventEnd(e) >= String(query.from));
      if (query.to) list = list.filter(e => (e.date || "") <= String(query.to));
      list.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
      return { gigs: list.map(e => gigOut(e, state)) };
    }

    if (path === "/invoices") {
      let list = invoices.slice();
      if (query.status) list = list.filter(i => invStatus(i, today) === query.status);
      if (query.clientId) list = list.filter(i => i.clientId === query.clientId);
      if (query.eventId) list = list.filter(i => i.eventId === query.eventId);
      list.sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""));
      return { invoices: list.map(i => invoiceOut(i, today)) };
    }

    if (path === "/contracts") return { contracts: (state.contracts || []).map(contractOut) };
    if (path === "/packages") return { packages: (state.packages || []).map(packageOut) };

    let m = /^\/clients\/([^/]+)$/.exec(path);
    if (m) {
      const c = clients.find(x => x.id === m[1]);
      if (!c) throw missing("client");
      return {
        client: clientOut(c),
        gigs: events.filter(e => e.clientId === c.id).map(e => gigOut(e, state)),
        invoices: invoices.filter(i => i.clientId === c.id).map(i => invoiceOut(i, today)),
      };
    }

    m = /^\/gigs\/([^/]+)$/.exec(path);
    if (m) {
      const e = events.find(x => x.id === m[1]);
      if (!e) throw missing("gig");
      return {
        gig: gigOut(e, state),
        expenses: (e.expenses || []).map(x => ({
          id: x.id, category: x.category || "Other", name: x.name || "", amount: num(x.amount),
        })),
        invoices: invoices.filter(i => i.eventId === e.id).map(i => invoiceOut(i, today)),
      };
    }

    m = /^\/invoices\/([^/]+)$/.exec(path);
    if (m) {
      const inv = invoices.find(x => x.id === m[1]);
      if (!inv) throw missing("invoice");
      return { invoice: invoiceOut(inv, today) };
    }

    throw new ApiError(404, "not_found", `No route for GET ${API_VERSION}${path}`);
  }

  /* ---------------- POST / PATCH ---------------- */

  function writeRoute(method, path, body, state, today) {
    state.clients = state.clients || [];
    state.events = state.events || [];
    state.invoices = state.invoices || [];
    state.settings = state.settings || {};

    if (method === "POST" && path === "/clients") {
      const client = buildClient(body);
      state.clients.push(client);
      return { status: 201, body: { client: clientOut(client) } };
    }

    if (method === "POST" && path === "/gigs") {
      const gig = buildGig(body, state);
      state.events.push(gig);
      return { status: 201, body: { gig: gigOut(gig, state) } };
    }

    if (method === "POST" && path === "/invoices") {
      const inv = buildInvoice(body, state, today);
      state.invoices.push(inv);
      // Only step the counter on when the number came from it.
      if (!body.number) {
        state.settings.nextInvoiceNumber = num(state.settings.nextInvoiceNumber, 1) + 1;
      }
      return { status: 201, body: { invoice: invoiceOut(inv, today) } };
    }

    let m = /^\/clients\/([^/]+)$/.exec(path);
    if (m && method === "PATCH") {
      const c = state.clients.find(x => x.id === m[1]);
      if (!c) throw missing("client");
      if (!applyPatch(c, body, CLIENT_FIELDS)) throw bad("nothing to change");
      if (!String(c.name || "").trim()) throw bad("name cannot be emptied");
      return { status: 200, body: { client: clientOut(c) } };
    }

    m = /^\/gigs\/([^/]+)$/.exec(path);
    if (m && method === "PATCH") {
      const e = state.events.find(x => x.id === m[1]);
      if (!e) throw missing("gig");
      if (body.date != null && !isISODate(body.date)) throw bad("date must look like 2026-07-04");
      if (body.status != null && !["inquiry", "booked", "completed", "cancelled"].includes(body.status)) {
        throw bad("status must be inquiry, booked, completed or cancelled");
      }
      let touched = applyPatch(e, body, GIG_FIELDS);
      if (Object.prototype.hasOwnProperty.call(body, "fee")) {
        e.fee = body.fee == null ? "" : num(body.fee);
        touched++;
      }
      if (!touched) throw bad("nothing to change");
      if (e.endDate && e.endDate <= e.date) e.endDate = "";
      return { status: 200, body: { gig: gigOut(e, state) } };
    }

    m = /^\/gigs\/([^/]+)\/expenses$/.exec(path);
    if (m && method === "POST") {
      const e = state.events.find(x => x.id === m[1]);
      if (!e) throw missing("gig");
      if (!body.name && body.amount == null) throw bad("an expense needs a name or an amount");
      const expense = {
        id: newId(),
        category: String(body.category || "Other"),
        name: String(body.name || "").trim(),
        amount: num(body.amount),
      };
      e.expenses = e.expenses || [];
      e.expenses.push(expense);
      return { status: 201, body: { expense, gig: gigOut(e, state) } };
    }

    m = /^\/invoices\/([^/]+)$/.exec(path);
    if (m && method === "PATCH") {
      const inv = state.invoices.find(x => x.id === m[1]);
      if (!inv) throw missing("invoice");
      let touched = 0;
      if (body.status != null) {
        if (!["draft", "sent", "paid"].includes(body.status)) {
          throw bad("status must be draft, sent or paid");
        }
        inv.status = body.status;
        if (body.status === "paid" && invBalance(inv) > 0) {
          // Marking it paid means the money arrived; record it so the
          // books agree with the status.
          inv.payments = inv.payments || [];
          inv.payments.push({
            id: newId(), date: today, amount: invBalance(inv),
            method: String(body.method || ""), note: "Paid in full",
          });
          inv.paidDate = today;
        }
        touched++;
      }
      ["issueDate", "dueDate"].forEach(k => {
        if (body[k] != null) {
          if (!isISODate(body[k])) throw bad(`${k} must look like 2026-07-04`);
          inv[k] = body[k];
          touched++;
        }
      });
      if (body.notes != null) { inv.notes = String(body.notes); touched++; }
      if (body.eventId != null) {
        if (body.eventId && !state.events.some(e => e.id === body.eventId)) throw missing("gig");
        inv.eventId = body.eventId || "";
        touched++;
      }
      if (!touched) throw bad("nothing to change");
      return { status: 200, body: { invoice: invoiceOut(inv, today) } };
    }

    m = /^\/invoices\/([^/]+)\/payments$/.exec(path);
    if (m && method === "POST") {
      const inv = state.invoices.find(x => x.id === m[1]);
      if (!inv) throw missing("invoice");
      const amount = num(body.amount);
      if (!(amount > 0)) throw bad("amount must be greater than zero");
      const date = body.date || today;
      if (!isISODate(date)) throw bad("date must look like 2026-07-04");
      const payment = {
        id: newId(), date, amount: round2(amount),
        method: String(body.method || ""),
        note: String(body.note || (invPaid(inv) ? "Payment" : "Deposit")),
      };
      inv.payments = inv.payments || [];
      inv.payments.push(payment);
      if (inv.status === "draft") inv.status = "sent";
      if (invBalance(inv) <= 0) { inv.status = "paid"; inv.paidDate = date; }
      return { status: 201, body: { payment, invoice: invoiceOut(inv, today) } };
    }

    throw new ApiError(404, "not_found", `No route for ${method} ${API_VERSION}${path}`);
  }

  return { handle, listRoutes };
}

module.exports = {
  createApi, ApiError, API_VERSION,
  // exported for the tests
  invTotal, invBalance, invStatus, todayISO, newId,
};

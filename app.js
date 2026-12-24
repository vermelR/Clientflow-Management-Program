/* ============================================================
   DJ ClientFlow — client, gig & invoice manager for DJs
   Invoice engine & design integrated from RND Invoice Generator
   (github.com/vermelR/Invoice-Generator).
   All data lives in localStorage. No server required.
   ============================================================ */

(() => {
  "use strict";

  const BASE_KEY = "djclientflow.v1";
  const GMAIL_TOKEN_KEY = "djclientflow.gmailToken";
  const GUEST_KEY = "djclientflow.guestMode";

  // Each signed-in account caches into its own slot, so two DJs sharing
  // a laptop never see each other's clients. Guests use the base key.
  let activeUid = null;
  function storageKey() {
    return activeUid ? `${BASE_KEY}.${activeUid}` : BASE_KEY;
  }

  /* ---------------- State ---------------- */

  const RND_HOTEL_TEXT = "Client to provide 1 room with 2 beds for night of events as well as one day before and after at the performance venue. If venue does not have a hotel onsite, accommodations must be made within 3 miles of the venue and approved by RND Entertainment. For any contracts containing larger setups, additional rooms may be required for additional production team members. If parking is not available onsite for oversized vehicles, reimbursements are required.";

  const GENERIC_HOTEL_TEXT = "Client to provide 1 room with 2 beds for the night of the event, as well as one day before and after, at the performance venue. If the venue does not have a hotel onsite, accommodations must be made within 3 miles of the venue and approved in advance. For contracts containing larger setups, additional rooms may be required for additional production team members. If parking is not available onsite for oversized vehicles, reimbursement is required.";

  // When the app is hosted for multiple DJs, every new account starts
  // blank — nobody should inherit another business's details.
  const defaultSettings = () => (accountsMode() ? {
    businessName: "My DJ Business",
    ownerName: "",
    email: "",
    phone: "",
    address: "",
    logoText: "",
    logoImg: "",
    ...sharedDefaults(GENERIC_HOTEL_TEXT),
  } : {
    businessName: "RND Entertainment",
    ownerName: "",
    email: "officialdjrnd@gmail.com",
    phone: "+1 732-535-2244",
    address: "1120 Staghorn Dr., North Brunswick, NJ 08902",
    logoText: "RND",
    logoImg: "",
    ...sharedDefaults(RND_HOTEL_TEXT),
  });

  function sharedDefaults(hotelText) {
    return {
      currency: "USD",
      taxRate: 0,
      invoicePrefix: "INV-",
      nextInvoiceNumber: 1,
      paymentInstructions: "Payment accepted via Venmo, Zelle, or check. Thank you for your business!",
      defaultDueDays: 14,
      hotelText,
      googleClientId: "",
      firebaseConfig: null,
      calendlyUrl: "",
      showGoogleCalendar: false,
      contractPrefix: "AGR-",
      nextContractNumber: 1,
      contractTemplate: defaultContractTemplate(),
      signature: null,          // the DJ's saved signature, reused on every contract
      apiBaseUrl: "",           // where the deployed API answers, for the examples
    };
  }

  /* ---------------- Contract template ----------------
     Nobody is handed somebody else's agreement: an account starts with
     no template at all, and the first contract walks you through
     pasting in the one you already use or building an outline from
     scratch. Hoisted because sharedDefaults() runs at load time,
     before any const in this file exists. */

  function defaultContractTemplate() {
    return { title: "", sections: [] };
  }

  // Standard section names for a services agreement — a scaffold to
  // write into, with no wording of anyone else's in it.
  function blankContractOutline() {
    return {
      title: "DJ Services Agreement",
      sections: [
        "The Parties", "Event Details", "Services", "Fees",
        "Travel & Accommodation", "Cancellation Policy", "Force Majeure",
        "Liability and Insurance", "Miscellaneous", "Agreement",
      ].map(heading => ({ heading, body: "" })),
    };
  }

  function hasContractTemplate(t) {
    return !!(t && Array.isArray(t.sections) && t.sections.some(sec => (sec.body || "").trim()));
  }

  // Convert flat legacy invoices ({items, discount}) to the RND
  // grouped model ({groups, discounts, hotel clause}).
  function migrateInvoice(inv) {
    if (inv.groups) {
      inv.discounts = inv.discounts || [];
      inv.groups.forEach(g => {
        g.items = g.items || [];
        g.items.forEach(it => { it.details = it.details || []; });
      });
      return withPayments(inv);
    }
    const items = (inv.items || []).map(it => ({
      name: it.desc || "", qty: Number(it.qty) || 1,
      price: Number(it.rate) || 0, comp: false, details: [],
    }));
    const migrated = {
      ...inv,
      groups: [{ name: "Services", items }],
      discounts: Number(inv.discount) ? [{ name: "Discount", amount: Number(inv.discount) }] : [],
      hotelEnabled: false,
      hotelText: "",
    };
    delete migrated.items;
    delete migrated.discount;
    return withPayments(migrated);
  }

  // Invoices predating payment tracking: a "paid" one gets a single
  // payment record for its full total so revenue math still adds up.
  function withPayments(inv) {
    if (!Array.isArray(inv.payments)) inv.payments = [];
    if (inv.status === "paid" && !inv.payments.length) {
      inv.payments.push({
        // The same id every time: this runs on every load, and a new one
        // each time would look like an edit.
        id: `legacy-${inv.id}`,
        date: inv.paidDate || inv.issueDate || todayISO(),
        amount: invTotal(inv),
        method: "",
        note: "Paid in full",
      });
    }
    return inv;
  }

  let state = load();

  function emptyState() {
    return { settings: defaultSettings(), clients: [], events: [], invoices: [], contracts: [], packages: [], trash: {} };
  }

  function load() {
    const raw = localStorage.getItem(storageKey());
    if (!raw) return emptyState();

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      // Never silently discard saved work: stash the unreadable copy
      // under its own key so it can still be recovered by hand.
      console.error("Saved data could not be parsed", e);
      try { localStorage.setItem(storageKey() + ".corrupt", raw); } catch { /* quota */ }
      return emptyState();
    }

    const base = {
      settings: { ...defaultSettings(), ...(parsed.settings || {}) },
      clients: parsed.clients || [],
      events: parsed.events || [],
      invoices: parsed.invoices || [],
      contracts: parsed.contracts || [],
      packages: parsed.packages || [],
      trash: parsed.trash || {},
    };
    try {
      base.invoices = base.invoices.map(migrateInvoice);
    } catch (e) {
      // Keep the records as-is rather than losing them to a migration bug.
      console.error("Invoice migration failed — loading records unmigrated", e);
    }
    return base;
  }

  function save() {
    saveLocal();
    queueCloudPush();
    // Anything shared with a client is republished so their page stays live.
    queueSharePush();
  }

  function saveLocal() {
    localStorage.setItem(storageKey(), JSON.stringify(state));
    document.getElementById("sidebarBizName").textContent = state.settings.businessName || "DJ ClientFlow";
  }

  /* ---------------- Utils ---------------- */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  // Declared as a hoisted function: load() runs before this point and
  // migration needs it to mint ids for synthesized payment records.
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function money(n) {
    const cur = state.settings.currency || "USD";
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(n || 0);
    } catch {
      return "$" + (n || 0).toFixed(2);
    }
  }

  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function addDaysISO(iso, days) {
    const d = parseISO(iso);
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  // Parse YYYY-MM-DD as a local date (avoids UTC off-by-one).
  function parseISO(iso) {
    const [y, m, d] = String(iso).split("-").map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }

  function fmtDate(iso) {
    if (!iso) return "—";
    return parseISO(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }

  function fmtDateShort(iso) {
    if (!iso) return "—";
    return parseISO(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  }

  // A gig can run over several days; everything that asks "is this over?"
  // should look at the last day, not the first.
  function eventEnd(e) {
    return e.endDate && e.endDate > e.date ? e.endDate : e.date;
  }
  function isMultiDay(e) { return eventEnd(e) !== e.date; }

  // Calls are colour-coded apart from paying gigs on the calendar, but a
  // cancelled one should still read as cancelled.
  function isCall(e) { return e.type === "Client Call" && e.status !== "cancelled"; }

  function fmtDateRange(start, end) {
    if (!end || end <= start) return fmtDate(start);
    const a = parseISO(start), b = parseISO(end);
    const sameYear = a.getFullYear() === b.getFullYear();
    const sameMonth = sameYear && a.getMonth() === b.getMonth();
    if (sameMonth) {
      return `${a.toLocaleDateString("en-US", { month: "short", day: "numeric" })}–${b.getDate()}, ${b.getFullYear()}`;
    }
    const left = a.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
    return `${left} – ${fmtDate(end)}`;
  }

  // Every date a gig occupies, so multi-day bookings fill the calendar.
  // An inquiry with no date yet is filed under the day it arrived. That
  // day is never shown, least of all to a client, as if it were the gig's.
  function fmtGigDates(e) {
    return e.dateTbd ? "Date to be confirmed" : fmtDateRange(e.date, eventEnd(e));
  }

  function eventDays(e) {
    if (e.dateTbd) return [];
    const days = [e.date];
    let cursor = e.date;
    const last = eventEnd(e);
    while (cursor < last && days.length < 60) {
      cursor = addDaysISO(cursor, 1);
      days.push(cursor);
    }
    return days;
  }

  /* ---------------- A gig's running order ----------------
     A wedding weekend is one booking with several functions, each on
     its own date, at its own time, sometimes at its own venue. The
     schedule holds those, and the contract and calendar read it back. */

  function eventSchedule(e) {
    return (e && Array.isArray(e.schedule) ? e.schedule : [])
      .filter(r => (r.name || "").trim() || r.startTime)
      .slice()
      .sort((a, b) => (a.date || "").localeCompare(b.date || "")
        || (a.startTime || "").localeCompare(b.startTime || ""));
  }

  function hasSchedule(e) { return eventSchedule(e).length > 0; }

  function scheduleForDay(e, iso) {
    return eventSchedule(e).filter(r => r.date === iso);
  }

  // [{ date, rows: [...] }], in date order.
  function scheduleByDate(e) {
    const days = [];
    eventSchedule(e).forEach(row => {
      const last = days[days.length - 1];
      if (last && last.date === row.date) last.rows.push(row);
      else days.push({ date: row.date, rows: [row] });
    });
    return days;
  }

  function scheduleRowTime(row) {
    if (!row.startTime) return "";
    return fmtTime(row.startTime) + (row.endTime ? " – " + fmtTime(row.endTime) : "");
  }

  // The venue is named only when the function moves somewhere other
  // than the gig's own venue — otherwise it just repeats itself.
  function scheduleRowLine(row, e) {
    const time = scheduleRowTime(row);
    const own = (row.venue || "").trim();
    const gigName = ((e && e.venue) || "").trim();
    const where = own && own.toLowerCase() !== gigName.toLowerCase() ? own : "";
    return [row.name || "Function", time].filter(Boolean).join(": ")
      + (where ? ` (${where})` : "");
  }

  // The {{eventSchedule}} placeholder: dates as sub-headings with their
  // functions underneath, which is how a multi-day contract reads.
  function scheduleText(e) {
    if (!e) return "To be confirmed";
    const days = scheduleByDate(e);
    if (!days.length) {
      const time = e.startTime ? fmtTime(e.startTime) + (e.endTime ? " – " + fmtTime(e.endTime) : "") : "";
      return [fmtGigDates(e), time].filter(Boolean).join("\n");
    }
    return days
      .map(day => [fmtDate(day.date), ...day.rows.map(r => scheduleRowLine(r, e))].join("\n"))
      .join("\n\n");
  }

  // Consecutive dates at the same venue collapse into one line. A
  // function with no venue of its own happens at the gig's venue, and
  // naming the gig's venue on a row means the same place as the gig —
  // so both end up on the same line rather than repeated.
  function venueText(e) {
    if (!e) return "To be confirmed";
    const gigName = (e.venue || "").trim();
    const gigFull = [e.venue, e.address].filter(Boolean).join(" — ");
    const rows = eventSchedule(e);
    if (!rows.length) return gigFull || "To be confirmed";

    const placeFor = r => {
      const own = (r.venue || "").trim();
      if (!own) return gigFull || "To be confirmed";
      if (gigName && own.toLowerCase() === gigName.toLowerCase()) return gigFull;
      return own;
    };

    const groups = [];
    rows.forEach(r => {
      const place = placeFor(r);
      const last = groups[groups.length - 1];
      if (last && last.place === place) { last.last = r.date; return; }
      groups.push({ place, first: r.date, last: r.date });
    });

    return groups.map(g => `${fmtDateRange(g.first, g.last)}: ${g.place}`).join("\n");
  }

  /* ---------------- What a gig costs ----------------
     The fee isn't the takeaway: a wedding with two helpers, a van and
     a rented moving head costs real money. Expenses are recorded
     against the gig they belong to, so each one shows what it actually
     earned. */

  const EXPENSE_CATEGORIES = [
    "Labor", "Travel & fuel", "Truck / van", "Rentals", "Lodging",
    "Equipment", "Contractors", "Food", "Other",
  ];

  function gigExpenses(e) {
    return (e && Array.isArray(e.expenses) ? e.expenses : [])
      .filter(x => (x.name || "").trim() || Number(x.amount));
  }

  function expenseTotal(e) {
    return gigExpenses(e).reduce((s, x) => s + (Number(x.amount) || 0), 0);
  }

  // What the gig is worth. Once it has been invoiced the invoices are
  // the answer — the quoted fee was only ever a placeholder for this.
  function gigRevenue(e) {
    if (!e) return 0;
    if (gigIsInvoiced(e)) return gigInvoicedTotal(e);
    return Number(e.fee) || 0;
  }

  // Invoices for a gig, and what they add up to.
  function gigInvoices(e) {
    return e ? state.invoices.filter(i => i.eventId === e.id) : [];
  }
  function gigInvoicedTotal(e) {
    return gigInvoices(e).reduce((s, i) => s + invTotal(i), 0);
  }
  function gigIsInvoiced(e) { return gigInvoices(e).length > 0; }

  function gigProfit(e) {
    return Math.round((gigRevenue(e) - expenseTotal(e)) * 100) / 100;
  }

  function gigMargin(e) {
    const rev = gigRevenue(e);
    if (!rev) return null;
    return Math.round((gigProfit(e) / rev) * 100);
  }

  // Totals by category, biggest first.
  function expensesByCategory(e) {
    const by = new Map();
    gigExpenses(e).forEach(x => {
      const key = x.category || "Other";
      by.set(key, (by.get(key) || 0) + (Number(x.amount) || 0));
    });
    return [...by.entries()]
      .map(([category, amount]) => ({ category, amount }))
      .sort((a, b) => b.amount - a.amount);
  }

  function fmtTime(t) {
    if (!t) return "";
    const [h, m] = t.split(":").map(Number);
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
  }

  function clientById(id) { return state.clients.find(c => c.id === id); }
  function eventById(id) { return state.events.find(e => e.id === id); }
  function invoiceById(id) { return state.invoices.find(i => i.id === id); }
  function clientName(id) { const c = clientById(id); return c ? c.name : "Unknown client"; }

  /* ---------------- Invoice math & status ---------------- */

  // A $0 line is something thrown in, not a missing price: it reads
  // "Included" to the client, never "$0.00" and never "COMP".
  function isIncluded(it) { return !!it.comp || !Number(it.price); }

  function itemAmount(it) {
    if (it.comp) return 0;
    return toCent(toCent(Number(it.price) || 0) * (Number(it.qty) || 1));
  }
  // Every figure is a whole number of cents, as it is in the API, so the
  // two can never show a client totals a penny apart.
  function toCent(n) { return Math.round(n * 100) / 100; }
  function groupSum(g) {
    return toCent((g.items || []).reduce((s, it) => s + itemAmount(it), 0));
  }
  // Hoisted declaration on purpose: load() runs migration before this
  // point in the file, and that path calls invTotal → invSubtotal.
  function isUploaded(inv) { return !!inv && inv.kind === "uploaded"; }

  function invSubtotal(inv) {
    // An uploaded PDF has no line items — its total is typed in by hand.
    if (isUploaded(inv)) return Number(inv.manualTotal) || 0;
    return toCent((inv.groups || []).reduce((s, g) => s + groupSum(g), 0));
  }
  function invTax(inv) {
    if (isUploaded(inv)) return 0;
    return Math.round(Math.round(invSubtotal(inv) * 100) * (Number(inv.taxRate) || 0) / 100) / 100;
  }
  function invDiscountTotal(inv) {
    if (isUploaded(inv)) return 0;
    return toCent((inv.discounts || []).reduce((s, d) => s + Math.abs(Number(d.amount) || 0), 0));
  }
  function invTotal(inv) { return toCent(invSubtotal(inv) + invTax(inv) - invDiscountTotal(inv)); }

  /* ---------------- Dashboard totals ----------------
     One place where the headline figures are worked out. The dashboard
     tiles read this; so does the API's /dashboard/summary, which mirrors
     it exactly. Previously the tiles summed their own way, which is how
     they drifted from the sections underneath them. */

  function dashboardTotals() {
    const today = todayISO();
    const year = String(new Date().getFullYear());
    const invoices = state.invoices || [];
    const events = state.events || [];

    const upcoming = events
      .filter(e => !e.dateTbd && eventEnd(e) >= today && e.status !== "cancelled" && e.status !== "completed")
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      upcoming,
      // Money actually received this year, deposits included.
      paidThisYear: invoices
        .flatMap(i => i.payments || [])
        .filter(p => (p.date || "").startsWith(year))
        .reduce((sum, p) => sum + (Number(p.amount) || 0), 0),
      // What is still owed on anything that has left draft — the same
      // balance each invoice row shows.
      outstanding: invoices
        .filter(i => i.status !== "draft" && !isFullyPaid(i))
        .reduce((sum, i) => sum + invBalance(i), 0),
      // Costs recorded against gigs that happened this year.
      spentThisYear: events
        .filter(e => (e.date || "").startsWith(year) && e.status !== "cancelled")
        .reduce((sum, e) => sum + expenseTotal(e), 0),
      overdueCount: invoices.filter(i => invStatus(i) === "overdue").length,
      depositCount: invoices.filter(i => invStatus(i) === "partial").length,
      counts: {
        clients: (state.clients || []).length,
        gigs: events.length,
        invoices: invoices.length,
        openInquiries: events.filter(e => e.status === "inquiry").length,
        holds: events.filter(e => e.status === "hold").length,
      },
    };
  }

  /* ---------------- The deposit rule ----------------
     One setting, read by contracts, by the invoice quick-fill and by the
     API. It defaults to 25% because that is what contracts have always
     defaulted to, so nothing already saved changes meaning. */

  function depositRule() {
    const d = state.settings?.deposit;
    if (d && (d.type === "percent" || d.type === "flat") && Number.isFinite(Number(d.value))) {
      return { type: d.type, value: Number(d.value) };
    }
    return { type: "percent", value: 25 };
  }

  function depositOn(total) {
    const rule = depositRule();
    const cents = Math.round((Number(total) || 0) * 100);
    const want = rule.type === "flat"
      ? Math.round(Number(rule.value) * 100)
      : Math.round(cents * Number(rule.value)) / 100;
    return Math.max(0, Math.min(Math.round(want), cents)) / 100;
  }

  function depositLabel() {
    const rule = depositRule();
    return rule.type === "flat" ? money(rule.value) : `${rule.value}%`;
  }

  /* ---------------- Payments (deposits & partial payments) ---------------- */

  function invPaid(inv) {
    return toCent((inv.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0));
  }
  // Rounded to cents so float dust never leaves a $0.00 balance "unpaid".
  function invBalance(inv) {
    return Math.round((invTotal(inv) - invPaid(inv)) * 100) / 100;
  }
  function isFullyPaid(inv) { return invBalance(inv) <= 0; }

  const PAYMENT_METHODS = ["Venmo", "Zelle", "Cash", "Check", "Credit card", "Bank transfer", "PayPal", "Other"];

  // Derived display status: a deposit makes an invoice "partial",
  // and anything past its due date with a balance is "overdue".
  function invStatus(inv) {
    if (isFullyPaid(inv) && invPaid(inv) > 0) return "paid";
    if (inv.status === "draft") return "draft";
    if (inv.dueDate && inv.dueDate < todayISO()) return "overdue";
    if (invPaid(inv) > 0) return "partial";
    return inv.status;
  }

  const STATUS_LABEL = {
    draft: "Draft", sent: "Sent", paid: "Paid", overdue: "Overdue", partial: "Partial",
    inquiry: "Inquiry", hold: "Hold", booked: "Booked", completed: "Completed", cancelled: "Cancelled",
    signed: "Signed", void: "Void",
  };

  function badge(status) {
    return `<span class="badge badge-${status}">${STATUS_LABEL[status] || status}</span>`;
  }

  /* ---------------- Toast ---------------- */

  let toastTimer;
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3000);
  }

  /* ---------------- Modal ---------------- */

  function openModal(html, large = false) {
    const overlay = $("#modalOverlay");
    const modal = $("#modal");
    modal.className = "modal" + (large ? " modal-lg" : "");
    modal.innerHTML = html;
    overlay.classList.remove("hidden");
    $(".modal-close", modal)?.addEventListener("click", closeModal);

    // Focus the first field now, not on a timer. A deferred focus lands
    // after the dialog is already usable, so anyone quick enough to
    // click another field first had their opening keystrokes dragged
    // back up here.
    const firstInput = $("input, select, textarea", modal);
    if (firstInput) {
      try { firstInput.focus({ preventScroll: true }); }
      catch { firstInput.focus(); }
    }
  }

  function closeModal() {
    $("#modalOverlay").classList.add("hidden");
    $("#modal").innerHTML = "";
    releaseObjectUrls();
  }

  $("#modalOverlay").addEventListener("click", e => {
    if (e.target === e.currentTarget) closeModal();
  });
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    if (remindersOpen()) closeReminders();
    closeModal();
  });

  function modalShell(title, bodyHtml) {
    return `
      <div class="modal-header">
        <div class="modal-title">${escapeHtml(title)}</div>
        <button class="modal-close" aria-label="Close">&times;</button>
      </div>
      ${bodyHtml}`;
  }

  /* ---------------- Router ---------------- */

  let currentView = "dashboard";
  let calCursor = new Date(); // month shown on calendar

  const views = {
    dashboard: renderDashboard,
    clients: renderClients,
    events: renderEvents,
    invoices: renderInvoices,
    contracts: renderContracts,
    calendar: renderCalendar,
    settings: renderSettings,
  };

  function go(view) {
    if (currentView === "settings" && view !== "settings") {
      commitSettingsRef?.();       // don't lose edits by navigating away
      commitSettingsRef = null;
    }
    currentView = view;
    $$(".nav-item").forEach(b => b.classList.toggle("active", b.dataset.view === view));
    render();
  }

  function render() {
    (views[currentView] || renderDashboard)($("#main"));
    refreshRemindersBadge();
    if (remindersOpen()) renderReminders();
  }

  /* ---------------- Sidebar toggle ---------------- */

  const SIDEBAR_KEY = "djclientflow.sidebarHidden";
  const isNarrow = () => window.matchMedia("(max-width: 860px)").matches;

  function setSidebar(hidden, remember = true) {
    $("#appShell").classList.toggle("sidebar-hidden", hidden);
    $("#menuToggle").setAttribute("aria-expanded", String(!hidden));
    // On phones the sidebar is an overlay, so the choice isn't worth
    // remembering — it should always start out of the way.
    if (remember && !isNarrow()) localStorage.setItem(SIDEBAR_KEY, hidden ? "1" : "0");
  }

  function toggleSidebar() {
    setSidebar(!$("#appShell").classList.contains("sidebar-hidden"));
  }

  $("#menuToggle").addEventListener("click", toggleSidebar);
  $("#sidebarBackdrop").addEventListener("click", () => setSidebar(true, false));

  // Start collapsed on a small screen; otherwise honour the last choice.
  setSidebar(isNarrow() || localStorage.getItem(SIDEBAR_KEY) === "1", false);

  let lastNarrow = isNarrow();
  window.addEventListener("resize", () => {
    const narrow = isNarrow();
    if (narrow === lastNarrow) return;      // only react to crossing the breakpoint
    lastNarrow = narrow;
    setSidebar(narrow ? true : localStorage.getItem(SIDEBAR_KEY) === "1", false);
  });

  $$(".nav-item").forEach(btn => btn.addEventListener("click", () => {
    go(btn.dataset.view);
    if (isNarrow()) setSidebar(true, false);   // drawer closes behind you
  }));

  /* ================= DASHBOARD ================= */

  function renderDashboard(root) {
    const today = todayISO();
    const year = new Date().getFullYear();

    // Every headline number comes from dashboardTotals(), which reads the
    // same records the Clients, Gigs and Invoices sections list. The tiles
    // and the sections cannot disagree because there is only one sum.
    const totals = dashboardTotals();
    const { upcoming, paidThisYear, outstanding, spentThisYear, overdueCount, depositCount } = totals;

    const recentInvoices = [...state.invoices]
      .sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""))
      .slice(0, 6);

    const isEmpty = !state.clients.length && !state.events.length && !state.invoices.length;

    root.innerHTML = `
      <div class="view-header">
        <div>
          <div class="view-title">Dashboard</div>
          <div class="view-sub">Welcome back${state.settings.ownerName ? ", " + escapeHtml(state.settings.ownerName) : ""}! Here's what's happening.</div>
        </div>
        <div class="header-actions">
          <button class="btn" id="dashNewClient">+ Client</button>
          <button class="btn" id="dashNewEvent">+ Gig</button>
          <button class="btn" id="dashUploadInvoice">📎 Add existing invoice</button>
          <button class="btn btn-primary" id="dashNewInvoice">+ Invoice</button>
        </div>
      </div>

      ${isEmpty ? `
        <div class="card card-pad empty-state">
          <div class="big">🎧</div>
          <p><strong>Welcome to ${escapeHtml(state.settings.businessName)}!</strong><br>
          Add your first client to get rolling, or load sample data to explore the app.</p>
          <button class="btn btn-primary" id="loadSample">Load sample data</button>
          <button class="btn" id="emptyAddClient">Add my first client</button>
        </div>` : ""}

      <div class="stat-grid">
        <div class="card stat">
          <div class="stat-label">Upcoming gigs</div>
          <div class="stat-value">${upcoming.length}</div>
          <div class="stat-note">${upcoming[0] ? "Next: " + fmtDateShort(upcoming[0].date) : "Nothing booked yet"}</div>
        </div>
        <div class="card stat">
          <div class="stat-label">Collected in ${year}</div>
          <div class="stat-value pos">${money(paidThisYear)}</div>
          <div class="stat-note">Payments &amp; deposits received</div>
        </div>
        ${spentThisYear > 0 ? `
        <div class="card stat">
          <div class="stat-label">Kept in ${year}</div>
          <div class="stat-value ${paidThisYear - spentThisYear >= 0 ? "pos" : "warn"}">${money(paidThisYear - spentThisYear)}</div>
          <div class="stat-note">After ${money(spentThisYear)} of gig costs</div>
        </div>` : ""}
        <div class="card stat">
          <div class="stat-label">Outstanding balance</div>
          <div class="stat-value ${outstanding > 0 ? "warn" : ""}">${money(outstanding)}</div>
          <div class="stat-note">${overdueCount ? `⚠️ ${overdueCount} overdue` : depositCount ? `${depositCount} partly paid` : "Awaiting payment"}</div>
        </div>
        <div class="card stat">
          <div class="stat-label">Clients</div>
          <div class="stat-value">${state.clients.length}</div>
          <div class="stat-note">In your book</div>
        </div>
      </div>

      <div class="two-col">
        <div class="card card-pad">
          <div class="card-title">Next gigs</div>
          ${upcoming.length ? `<div class="table-wrap"><table>
            <thead><tr><th>Date</th><th>Event</th><th>Client</th><th></th></tr></thead>
            <tbody>
              ${upcoming.slice(0, 6).map(e => `
                <tr class="clickable" data-open-event="${e.id}">
                  <td class="nowrap">${e.dateTbd ? "Date TBD" : fmtDateShort(e.date)}${isMultiDay(e) ? `<span class="sub">through ${fmtDateShort(eventEnd(e))}</span>` : e.startTime ? `<span class="sub">${fmtTime(e.startTime)}</span>` : ""}</td>
                  <td>${escapeHtml(e.title)}<span class="sub">${escapeHtml(e.venue || "")}</span></td>
                  <td>${escapeHtml(clientName(e.clientId))}</td>
                  <td>${badge(e.status)}</td>
                </tr>`).join("")}
            </tbody></table></div>`
          : `<div class="empty-state"><p>No upcoming gigs. Time to book some!</p></div>`}
        </div>

        <div class="card card-pad">
          <div class="card-title">Recent invoices</div>
          ${recentInvoices.length ? `<div class="table-wrap"><table>
            <thead><tr><th>#</th><th>Client</th><th class="right">Amount</th><th></th></tr></thead>
            <tbody>
              ${recentInvoices.map(i => `
                <tr class="clickable" data-open-invoice="${i.id}">
                  <td class="nowrap">${escapeHtml(i.number)}</td>
                  <td>${escapeHtml(clientName(i.clientId))}<span class="sub">${fmtDate(i.issueDate)}</span></td>
                  <td class="right nowrap">${money(invTotal(i))}${invPaid(i) > 0 && !isFullyPaid(i) ? `<span class="sub">${money(invBalance(i))} left</span>` : ""}</td>
                  <td>${badge(invStatus(i))}</td>
                </tr>`).join("")}
            </tbody></table></div>`
          : `<div class="empty-state"><p>No invoices yet.</p></div>`}
        </div>
      </div>`;

    $("#dashNewClient", root).addEventListener("click", () => openClientForm());
    $("#dashNewEvent", root).addEventListener("click", () => openEventForm());
    $("#dashNewInvoice", root).addEventListener("click", () => openInvoiceForm());
    $("#dashUploadInvoice", root).addEventListener("click", () => openUploadInvoiceForm());
    $("#loadSample", root)?.addEventListener("click", loadSampleData);
    $("#emptyAddClient", root)?.addEventListener("click", () => openClientForm());
    bindRowOpeners(root);
  }

  function bindRowOpeners(root) {
    $$("[data-open-event]", root).forEach(el =>
      el.addEventListener("click", () => openEventDetail(el.dataset.openEvent)));
    $$("[data-open-invoice]", root).forEach(el =>
      el.addEventListener("click", () => openInvoiceDetail(el.dataset.openInvoice)));
    $$("[data-open-client]", root).forEach(el =>
      el.addEventListener("click", () => openClientDetail(el.dataset.openClient)));
    $$("[data-open-contract]", root).forEach(el =>
      el.addEventListener("click", () => openContractDetail(el.dataset.openContract)));
  }

  /* ================= CLIENTS ================= */

  let clientSearch = "";
  // Set while the Settings view is mounted; lets cards that re-render the
  // page flush any typing in the main form first.
  let commitSettingsRef = null;

  function renderClients(root) {
    const q = clientSearch.toLowerCase();
    const list = state.clients
      .filter(c => !q || [c.name, c.email, c.phone, c.company].join(" ").toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));

    root.innerHTML = `
      <div class="view-header">
        <div>
          <div class="view-title">Clients</div>
          <div class="view-sub">${state.clients.length} client${state.clients.length === 1 ? "" : "s"} in your book</div>
        </div>
        <div class="header-actions">
          <input class="search-input" id="clientSearch" placeholder="Search clients…" value="${escapeHtml(clientSearch)}">
          <button class="btn btn-primary" id="addClient">+ New client</button>
        </div>
      </div>

      <div class="card">
        ${list.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Contact</th><th>Gigs</th><th class="right">Lifetime paid</th><th></th></tr></thead>
          <tbody>
            ${list.map(c => {
              const gigs = state.events.filter(e => e.clientId === c.id);
              const paid = state.invoices.filter(i => i.clientId === c.id)
                .reduce((s, i) => s + invPaid(i), 0);
              return `
              <tr class="clickable" data-open-client="${c.id}">
                <td><strong>${escapeHtml(c.name)}</strong>${c.company ? `<span class="sub">${escapeHtml(c.company)}</span>` : ""}</td>
                <td>${escapeHtml(c.email || "—")}<span class="sub">${escapeHtml(c.phone || "")}</span>${gapsHtml(missingContact(c))}</td>
                <td>${gigs.length}</td>
                <td class="right nowrap">${money(paid)}</td>
                <td class="right nowrap">
                  <button class="btn btn-sm" data-edit-client="${c.id}">Edit</button>
                </td>
              </tr>`;
            }).join("")}
          </tbody></table></div>`
        : `<div class="empty-state"><div class="big">👥</div><p>${q ? "No clients match your search." : "No clients yet. Add your first one!"}</p>
           ${q ? "" : `<button class="btn btn-primary" id="emptyAddClient2">+ New client</button>`}</div>`}
      </div>`;

    $("#addClient", root).addEventListener("click", () => openClientForm());
    $("#emptyAddClient2", root)?.addEventListener("click", () => openClientForm());
    const search = $("#clientSearch", root);
    search.addEventListener("input", () => {
      clientSearch = search.value;
      renderClients(root);
      const s = $("#clientSearch", root);
      s.focus();
      s.setSelectionRange(s.value.length, s.value.length);
    });
    $$("[data-edit-client]", root).forEach(b => b.addEventListener("click", e => {
      e.stopPropagation();
      openClientForm(b.dataset.editClient);
    }));
    bindRowOpeners(root);
  }

  function openClientForm(id, onSaved) {
    const c = id ? clientById(id) : null;
    openModal(modalShell(c ? "Edit client" : "New client", `
      <form id="clientForm">
        <div class="form-grid">
          <div class="field full"><label>Name *</label><input name="name" required value="${escapeHtml(c?.name || "")}" placeholder="e.g. Sarah Johnson"></div>
          <div class="field"><label>Email</label><input name="email" type="email" value="${escapeHtml(c?.email || "")}" placeholder="sarah@email.com"></div>
          <div class="field"><label>Phone</label><input name="phone" value="${escapeHtml(c?.phone || "")}" placeholder="(555) 123-4567"></div>
          <div class="field"><label>Company / Organization</label><input name="company" value="${escapeHtml(c?.company || "")}" placeholder="Optional"></div>
          <div class="field"><label>How they found you</label><input name="source" value="${escapeHtml(c?.source || "")}" placeholder="Referral, Instagram…"></div>
          <div class="field"><label>Lead source</label>
            <select name="leadSource">
              ${["", "referral", "text", "instagram", "email", "website", "other"].map(v =>
                `<option value="${v}" ${(c?.leadSource || "") === v ? "selected" : ""}>${v ? v[0].toUpperCase() + v.slice(1) : "—"}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Referred by</label><input name="referrerName" value="${escapeHtml(c?.referrerName || "")}" placeholder="Who sent them your way"></div>
          <div class="field"><label>Instagram / handle</label><input name="channelHandle" value="${escapeHtml(c?.channelHandle || "")}" placeholder="@theirhandle"></div>
          <div class="field"><label>Prefers to be reached by</label>
            <select name="preferredContact">
              ${["email", "phone", "instagram", "text"].map(v =>
                `<option value="${v}" ${(c?.preferredContact || "email") === v ? "selected" : ""}>${v[0].toUpperCase() + v.slice(1)}</option>`).join("")}
            </select>
          </div>
          <div class="field full"><label>Notes</label><textarea name="notes" placeholder="Preferences, music taste, do-not-play list…">${escapeHtml(c?.notes || "")}</textarea></div>
        </div>

        <div class="section-label">Wedding planner / coordinator
          <span class="section-hint">Copied on quotes and invoices so they can see the money. Never copied on the contract — that's between you and the client.</span>
        </div>
        <div class="form-grid">
          <div class="field"><label>Planner's name</label>
            <input name="plannerName" value="${escapeHtml(c?.plannerName || "")}" placeholder="e.g. Harper Events">
          </div>
          <div class="field"><label>Planner's email</label>
            <input name="plannerEmail" type="email" value="${escapeHtml(c?.plannerEmail || "")}" placeholder="planner@email.com">
          </div>
        </div>
        <div class="modal-actions">
          ${c ? `<button type="button" class="btn btn-danger" id="deleteClient">Delete</button>` : ""}
          <button type="button" class="btn" id="cancelModal">Cancel</button>
          <button type="submit" class="btn btn-primary">${c ? "Save changes" : "Add client"}</button>
        </div>
      </form>`));

    $("#cancelModal").addEventListener("click", closeModal);
    $("#deleteClient")?.addEventListener("click", () => {
      const hasData = state.events.some(e => e.clientId === id) || state.invoices.some(i => i.clientId === id);
      const msg = hasData
        ? "This client has gigs and/or invoices linked to them, which will be kept but unlinked. Delete anyway?"
        : "Delete this client?";
      if (!confirm(msg)) return;
      state.clients = state.clients.filter(x => x.id !== id);
      save(); closeModal(); render(); toast("Client deleted");
    });
    $("#clientForm").addEventListener("submit", e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const data = Object.fromEntries(fd.entries());
      if (c) Object.assign(c, data);
      else state.clients.push({ id: uid(), createdAt: todayISO(), ...data });
      save(); closeModal(); render();
      toast(c ? "Client updated" : "Client added");
      onSaved?.();
    });
  }

  function openClientDetail(id) {
    const c = clientById(id);
    if (!c) return;
    const gigs = state.events.filter(e => e.clientId === id).sort((a, b) => b.date.localeCompare(a.date));
    const invs = state.invoices.filter(i => i.clientId === id).sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""));
    const cts = (state.contracts || []).filter(ct => ct.clientId === id).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    const paid = invs.reduce((s, i) => s + invPaid(i), 0);
    const owed = invs.filter(i => i.status !== "draft").reduce((s, i) => s + Math.max(0, invBalance(i)), 0);

    openModal(modalShell(c.name, `
      <div class="detail-grid">
        <div class="detail-item"><div class="lbl">Email</div><div class="val">${c.email ? `<a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>` : "—"}</div></div>
        <div class="detail-item"><div class="lbl">Phone</div><div class="val">${escapeHtml(c.phone || "—")}</div></div>
        <div class="detail-item"><div class="lbl">Company</div><div class="val">${escapeHtml(c.company || "—")}</div></div>
        <div class="detail-item"><div class="lbl">Source</div><div class="val">${escapeHtml(c.source || "—")}</div></div>
        ${c.leadSource ? `<div class="detail-item"><div class="lbl">Lead source</div><div class="val">${escapeHtml(c.leadSource[0].toUpperCase() + c.leadSource.slice(1))}${c.referrerName ? `<span class="sub">Referred by ${escapeHtml(c.referrerName)}</span>` : ""}</div></div>` : ""}
        ${c.channelHandle ? `<div class="detail-item"><div class="lbl">Handle</div><div class="val">${escapeHtml(c.channelHandle)}</div></div>` : ""}
        <div class="detail-item"><div class="lbl">Reach them by</div><div class="val">${escapeHtml(c.preferredContact || "email")}</div></div>
        ${plannerEmail(c) ? `<div class="detail-item"><div class="lbl">Planner</div>
          <div class="val">${plannerName(c) ? escapeHtml(plannerName(c)) + "<br>" : ""}<a href="mailto:${escapeHtml(plannerEmail(c))}">${escapeHtml(plannerEmail(c))}</a>
          <span class="sub">Copied on quotes &amp; invoices, not contracts</span></div>
        </div>` : ""}
        <div class="detail-item"><div class="lbl">Lifetime paid</div><div class="val"><strong>${money(paid)}</strong></div></div>
        ${owed > 0 ? `<div class="detail-item"><div class="lbl">Still owed</div><div class="val"><strong style="color:var(--amber)">${money(owed)}</strong></div></div>` : ""}
      </div>
      ${c.notes ? `<div class="section-label">Notes</div><div class="notes-box">${escapeHtml(c.notes)}</div>` : ""}

      <div class="section-label">Gigs (${gigs.length})</div>
      ${gigs.length ? `<div class="table-wrap"><table><tbody>
        ${gigs.map(e => `<tr class="clickable" data-open-event="${e.id}">
          <td class="nowrap">${escapeHtml(fmtGigDates(e))}</td><td>${escapeHtml(e.title)}</td><td>${badge(e.status)}</td>
        </tr>`).join("")}
      </tbody></table></div>` : `<div class="notes-box">No gigs yet for this client.</div>`}

      <div class="section-label">Invoices (${invs.length})</div>
      ${invs.length ? `<div class="table-wrap"><table><tbody>
        ${invs.map(i => `<tr class="clickable" data-open-invoice="${i.id}">
          <td class="nowrap">${escapeHtml(i.number)}</td>
          <td class="right nowrap">${money(invTotal(i))}${invPaid(i) > 0 && !isFullyPaid(i) ? `<span class="sub">${money(invBalance(i))} left</span>` : ""}</td>
          <td>${badge(invStatus(i))}</td>
        </tr>`).join("")}
      </tbody></table></div>` : `<div class="notes-box">No invoices yet for this client.</div>`}

      <div class="section-label">Contracts (${cts.length})</div>
      ${cts.length ? `<div class="table-wrap"><table><tbody>
        ${cts.map(ct => `<tr class="clickable" data-open-contract="${ct.id}">
          <td class="nowrap">${escapeHtml(ct.number || "—")}</td>
          <td>${escapeHtml(ct.title || "Agreement")}</td>
          <td>${badge(contractStatus(ct))}</td>
        </tr>`).join("")}
      </tbody></table></div>` : `<div class="notes-box">No contracts yet for this client.</div>`}

      <div class="modal-actions" style="flex-wrap:wrap">
        <button class="btn" id="detailScheduleCall">📅 Send booking link</button>
        <button class="btn" id="detailNewContract">📝 New contract</button>
        <button class="btn" id="detailNewGig">+ Gig for this client</button>
        <button class="btn" id="detailUploadInv">📎 Add existing invoice</button>
        <button class="btn" id="detailNewInv">+ Invoice</button>
        <button class="btn btn-primary" id="detailEdit">Edit client</button>
      </div>`), true);

    $("#detailEdit").addEventListener("click", () => openClientForm(id));
    $("#detailNewGig").addEventListener("click", () => openEventForm(null, id));
    $("#detailNewInv").addEventListener("click", () => openInvoiceForm(null, { clientId: id }));
    $("#detailUploadInv").addEventListener("click", () => openUploadInvoiceForm(null, { clientId: id }));
    $("#detailScheduleCall").addEventListener("click", () => openBookingLinkModal({ clientId: id }));
    $("#detailNewContract").addEventListener("click", () => openContractForm(null, { clientId: id }));
    bindRowOpeners($("#modal"));
  }

  /* ================= EVENTS / GIGS ================= */

  let eventFilter = "upcoming";

  const EVENT_TYPES = ["Wedding", "Sangeet", "Mehndi", "Baraat", "Reception", "Birthday", "Corporate", "Club Night", "School Dance", "Private Party", "Festival", "Client Call", "Other"];

  function renderEvents(root) {
    const today = todayISO();
    let list = [...state.events];
    if (eventFilter === "upcoming") list = list.filter(e => (e.dateTbd || eventEnd(e) >= today) && e.status !== "cancelled");
    else if (eventFilter === "past") list = list.filter(e => !e.dateTbd && eventEnd(e) < today);
    else if (eventFilter !== "all") list = list.filter(e => e.status === eventFilter);
    list.sort((a, b) => eventFilter === "past" ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date));

    const chips = [
      ["upcoming", "Upcoming"], ["all", "All"], ["inquiry", "Inquiries"],
      ["hold", "Holds"], ["booked", "Booked"], ["completed", "Completed"], ["past", "Past"],
    ];

    root.innerHTML = `
      <div class="view-header">
        <div>
          <div class="view-title">Gigs &amp; Events</div>
          <div class="view-sub">Track every booking from inquiry to encore</div>
        </div>
        <div class="header-actions">
          <button class="btn btn-primary" id="addEvent">+ New gig</button>
        </div>
      </div>

      <div class="filter-row">
        ${chips.map(([k, lbl]) => `<button class="chip ${eventFilter === k ? "active" : ""}" data-filter="${k}">${lbl}</button>`).join("")}
      </div>

      <div class="card">
        ${list.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>Event</th><th>Client</th><th>Venue</th><th class="right">Fee</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${list.map(e => `
              <tr class="clickable" data-open-event="${e.id}">
                <td class="nowrap">${e.dateTbd ? "Date TBD" : isMultiDay(e) ? escapeHtml(fmtGigDates(e)) : fmtDateShort(e.date)}${e.startTime ? `<span class="sub">${fmtTime(e.startTime)}${e.endTime ? " – " + fmtTime(e.endTime) : ""}</span>` : ""}</td>
                <td><strong>${escapeHtml(e.title)}</strong><span class="sub">${escapeHtml(e.type || "")}</span>${isOpenGig(e) ? gapsHtml(gigGaps(e)) : ""}${e.needsApproval ? `<span class="sub gap">Needs your OK</span>` : ""}</td>
                <td>${escapeHtml(clientName(e.clientId))}</td>
                <td>${escapeHtml(e.venue || "—")}</td>
                <td class="right nowrap">${gigRevenue(e) ? money(gigRevenue(e)) : "—"}</td>
                <td>${badge(e.status)}</td>
                <td class="right nowrap"><button class="btn btn-sm" data-edit-event="${e.id}">Edit</button></td>
              </tr>`).join("")}
          </tbody></table></div>`
        : `<div class="empty-state"><div class="big">🎶</div><p>No gigs here yet.</p>
           <button class="btn btn-primary" id="emptyAddEvent">+ New gig</button></div>`}
      </div>`;

    $("#addEvent", root).addEventListener("click", () => openEventForm());
    $("#emptyAddEvent", root)?.addEventListener("click", () => openEventForm());
    $$("[data-filter]", root).forEach(ch => ch.addEventListener("click", () => {
      eventFilter = ch.dataset.filter;
      renderEvents(root);
    }));
    $$("[data-edit-event]", root).forEach(b => b.addEventListener("click", e => {
      e.stopPropagation();
      openEventForm(b.dataset.editEvent);
    }));
    bindRowOpeners(root);
  }

  // A gig is done with only when it's been invoiced and every one of
  // those invoices is paid off. No invoice yet, or a balance still
  // owing, means there's more to bill.
  function gigSettled(ev) {
    const invs = state.invoices.filter(i => i.eventId === ev.id);
    return invs.length > 0 && invs.every(i => invStatus(i) === "paid");
  }

  // Gigs you'd still bill for. Completed-and-paid ones drop off the list —
  // except the one an invoice is already linked to, which must stay
  // selectable or editing would silently unlink it.
  function invoiceableEvents(keepId) {
    return [...state.events]
      .filter(e => e.id === keepId || !(e.status === "completed" && gigSettled(e)))
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  /* ---------- What is still missing ----------
     The same gaps the API reports, shown where they get filled in. Email
     comes first: contracts and invoices go there. */

  function missingContact(c) {
    if (!c) return [];
    return [!String(c.email || "").trim() && "email", !String(c.phone || "").trim() && "phone"].filter(Boolean);
  }
  function gigGaps(e) {
    return [
      ...missingContact(clientById(e.clientId)).map(x => `client's ${x}`),
      e.dateTbd && "date", !gigRevenue(e) && "fee",
    ].filter(Boolean);
  }
  const isOpenGig = e => e.status === "inquiry" || e.status === "hold";
  const gapsHtml = gaps => (gaps.length ? `<span class="sub gap">Missing ${escapeHtml(gaps.join(", "))}</span>` : "");
  const instantDay = iso => (iso ? fmtDate(isoDay(new Date(iso))) : "");
  const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const QUOTE_LABEL = { draft: "Drafted, not sent", sent: "Sent", accepted: "Accepted", declined: "Declined" };

  function pipelineHtml(e) {
    const row = (label, value) => (value ? `<div class="detail-item"><div class="lbl">${label}</div><div class="val">${value}</div></div>` : "");
    const reasons = e.needsApproval ? (e.needsApprovalReasons || []) : [];
    const rows = [
      row("Hold expires", e.status === "hold" ? instantDay(e.holdExpiresAt) : ""),
      row("Next follow-up", isOpenGig(e) ? instantDay(e.nextFollowUpAt) : ""),
      row("Quote", e.quoteAmount != null ? `${money(e.quoteAmount)}<span class="sub">${escapeHtml(QUOTE_LABEL[e.quoteStatus] || "")}</span>` : ""),
      row("Deposit", e.depositAmount != null ? `${money(e.depositAmount)}<span class="sub">${e.depositPaidAt ? "Received" : "Not received yet"}</span>` : ""),
    ].join("");
    const gaps = isOpenGig(e) ? gigGaps(e) : [];
    return `${reasons.length ? `<div class="approval-note"><strong>Needs your OK before it goes out</strong><ul>${reasons.map(x => `<li>${escapeHtml(x)}</li>`).join("")}</ul></div>` : ""}
      ${gaps.length ? `<div class="approval-note">Still missing: ${escapeHtml(gaps.join(", "))}</div>` : ""}
      ${rows ? `<div class="detail-grid">${rows}</div>` : ""}`;
  }

  function gigNote(e) {
    if (e.status !== "completed") return "";
    if (gigSettled(e)) return " — completed &amp; paid";
    return state.invoices.some(i => i.eventId === e.id)
      ? " — completed, balance due"
      : " — completed, not invoiced";
  }

  function gigOptions(selectedId) {
    return `<option value="">— None —</option>` + invoiceableEvents(selectedId).map(e =>
      `<option value="${e.id}" ${e.id === selectedId ? "selected" : ""}>${escapeHtml(e.title)} (${fmtDate(e.date)})${gigNote(e)}</option>`
    ).join("");
  }

  function clientOptions(selectedId) {
    const opts = [...state.clients].sort((a, b) => a.name.localeCompare(b.name))
      .map(c => `<option value="${c.id}" ${c.id === selectedId ? "selected" : ""}>${escapeHtml(c.name)}</option>`);
    return `<option value="">— Select client —</option>` + opts.join("");
  }

  function openEventForm(id, presetClientId, preset = {}) {
    const ev = id ? eventById(id) : null;
    if (!state.clients.length) {
      toast("Add a client first — gigs are linked to clients");
      openClientForm();
      return;
    }
    const val = (field, fallback = "") => ev?.[field] ?? preset[field] ?? fallback;
    const selectedType = ev?.type ?? preset.type ?? "";
    const selectedStatus = ev?.status ?? preset.status ?? "inquiry";

    openModal(modalShell(ev ? "Edit gig" : preset.title ? "Add to your calendar" : "New gig", `
      <form id="eventForm">
        <div class="form-grid">
          <div class="field full"><label>Event title *</label><input name="title" required value="${escapeHtml(val("title"))}" placeholder="e.g. Johnson Wedding Reception"></div>
          <div class="field"><label>Client *</label><select name="clientId" required>${clientOptions(ev?.clientId || presetClientId)}</select></div>
          <div class="field"><label>Event type</label>
            <select name="type">${EVENT_TYPES.map(t => `<option ${selectedType === t ? "selected" : ""}>${t}</option>`).join("")}</select>
          </div>
          <div class="field"><label>Date *</label><input name="date" type="date" required value="${escapeHtml(val("date", todayISO()))}"></div>
          <div class="field"><label>End date <span class="field-hint">multi-day events only</span></label>
            <input name="endDate" type="date" value="${escapeHtml(val("endDate"))}">
          </div>
          <div class="field"><label>Status</label>
            <select name="status">
              ${["inquiry", "hold", "booked", "completed", "cancelled"].map(s => `<option value="${s}" ${selectedStatus === s ? "selected" : ""}>${STATUS_LABEL[s]}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Start time</label><input name="startTime" type="time" value="${escapeHtml(val("startTime"))}"></div>
          <div class="field"><label>End time</label><input name="endTime" type="time" value="${escapeHtml(val("endTime"))}"></div>
          <div class="field"><label>Venue</label><input name="venue" value="${escapeHtml(val("venue"))}" placeholder="The Grand Ballroom"></div>
          <div class="field"><label>Venue address</label><input name="address" value="${escapeHtml(ev?.address || "")}" placeholder="123 Main St"></div>
          <div class="field"><label>Guest count</label><input name="guestCount" type="number" min="0" value="${escapeHtml(ev?.guestCount || "")}"></div>
          <div class="field"><label>Hold expires
              <span class="field-hint">— while the status is Hold</span></label>
            <input name="holdExpiresAtLocal" type="date" value="${escapeHtml((ev?.holdExpiresAt || "").slice(0, 10))}">
          </div>
          <div class="field"><label>Next follow-up
              <span class="field-hint">— when to chase this</span></label>
            <input name="nextFollowUpAtLocal" type="date" value="${escapeHtml((ev?.nextFollowUpAt || "").slice(0, 10))}">
          </div>
          <div class="field">
            <label>${ev && gigIsInvoiced(ev) ? "Invoiced" : "Quoted fee"}
              <span class="field-hint">${ev && gigIsInvoiced(ev)
                ? `— added up from ${gigInvoices(ev).length} invoice${gigInvoices(ev).length === 1 ? "" : "s"}`
                : "— a placeholder until you invoice this gig"}</span>
            </label>
            ${ev && gigIsInvoiced(ev)
              ? `<div class="derived-value">${money(gigInvoicedTotal(ev))}</div>
                 <input type="hidden" name="fee" value="${escapeHtml(ev.fee ?? "")}">`
              : `<input name="fee" type="number" min="0" step="0.01" value="${escapeHtml(ev?.fee || "")}" placeholder="0.00">`}
          </div>
          <div class="field full"><label>Client needs &amp; requests</label><textarea name="needs" placeholder="Equipment, special songs, first dance, MC duties, uplighting…">${escapeHtml(val("needs"))}</textarea></div>
          <div class="field full"><label>Internal notes</label><textarea name="notes" placeholder="Load-in details, contact on site, parking…">${escapeHtml(val("notes"))}</textarea></div>
        </div>

        <div class="section-label">What this gig costs you
          <span class="section-hint">Labour, the van, fuel, rentals — anything you pay out for this booking. ClientFlow works out what's actually left.</span>
        </div>
        <div id="expenseRows"></div>
        <div class="expense-foot">
          <button type="button" class="btn btn-sm btn-ghost" id="addExpenseRow">+ Add an expense</button>
          <span class="expense-running" id="expenseRunning"></span>
        </div>

        <div class="section-label">Running order
          <span class="section-hint">For a booking with more than one function — Grah Shanti, Mehndi, Sangeet, Baraat, Reception. Each one gets its own date, time and (if it moves) its own venue. Leave it empty for a single-set gig.</span>
        </div>
        <div id="scheduleRows"></div>
        <button type="button" class="btn btn-sm btn-ghost" id="addScheduleRow">+ Add a function</button>

        <div class="modal-actions">
          ${ev ? `<button type="button" class="btn btn-danger" id="deleteEvent">Delete</button>` : ""}
          <button type="button" class="btn" id="cancelModal">Cancel</button>
          <button type="submit" class="btn btn-primary">${ev ? "Save changes" : "Add gig"}</button>
        </div>
      </form>`), true);

    const form = $("#eventForm");

    // Running order and expenses: edited in place, kept outside FormData.
    const schedule = (ev && Array.isArray(ev.schedule) ? JSON.parse(JSON.stringify(ev.schedule)) : []);
    const expenses = (ev && Array.isArray(ev.expenses) ? JSON.parse(JSON.stringify(ev.expenses)) : []);
    const expenseHost = $("#expenseRows");

    function expenseSum() {
      return expenses.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    }

    function renderExpenses() {
      expenseHost.innerHTML = expenses.map((row, i) => `
        <div class="expense-row" data-i="${i}">
          <select class="exp" data-i="${i}" data-f="category">
            ${EXPENSE_CATEGORIES.map(c => `<option ${c === (row.category || "Other") ? "selected" : ""}>${c}</option>`).join("")}
          </select>
          <input class="exp" data-i="${i}" data-f="name" value="${escapeHtml(row.name || "")}" placeholder="What it was (e.g. 2 helpers, U-Haul + gas)">
          <input class="exp" data-i="${i}" data-f="amount" type="number" min="0" step="0.01" value="${escapeHtml(row.amount ?? "")}" placeholder="0.00">
          <button type="button" class="remove-line" data-exp-del="${i}" title="Remove">✕</button>
        </div>`).join("");

      $$("[data-exp-del]", expenseHost).forEach(b => b.addEventListener("click", () => {
        expenses.splice(Number(b.dataset.expDel), 1);
        renderExpenses();
      }));
      updateExpenseRunning();
    }

    function updateExpenseRunning() {
      const el = $("#expenseRunning");
      if (!el) return;
      const spent = expenseSum();
      const earns = ev && gigIsInvoiced(ev) ? gigInvoicedTotal(ev) : (Number(form.fee.value) || 0);
      const label = ev && gigIsInvoiced(ev) ? "invoiced" : "fee";
      el.innerHTML = spent
        ? `Costs <strong>${money(spent)}</strong>${earns ? ` · leaves <strong class="${earns - spent >= 0 ? "pos" : "warn"}">${money(earns - spent)}</strong> of the ${money(earns)} ${label}` : ""}`
        : "";
    }

    expenseHost.addEventListener("input", e => {
      const el = e.target;
      if (!el.classList.contains("exp")) return;
      const row = expenses[Number(el.dataset.i)];
      if (row) row[el.dataset.f] = el.value;
      updateExpenseRunning();
    });
    expenseHost.addEventListener("change", e => {
      const el = e.target;
      if (!el.classList.contains("exp")) return;
      const row = expenses[Number(el.dataset.i)];
      if (row) row[el.dataset.f] = el.value;
    });

    $("#addExpenseRow").addEventListener("click", () => {
      expenses.push({ id: uid(), category: "Labor", name: "", amount: "" });
      renderExpenses();
      $$(".expense-row .exp", expenseHost).slice(-3)[0]?.focus();
    });

    renderExpenses();
    const scheduleHost = $("#scheduleRows");

    function renderSchedule() {
      scheduleHost.innerHTML = schedule.map((row, i) => `
        <div class="sched-row" data-i="${i}">
          <input class="sch" data-i="${i}" data-f="date" type="date" value="${escapeHtml(row.date || "")}" title="Date">
          <input class="sch" data-i="${i}" data-f="name" value="${escapeHtml(row.name || "")}" placeholder="Function (e.g. Sangeet)">
          <input class="sch" data-i="${i}" data-f="startTime" type="time" value="${escapeHtml(row.startTime || "")}" title="Starts">
          <input class="sch" data-i="${i}" data-f="endTime" type="time" value="${escapeHtml(row.endTime || "")}" title="Ends">
          <input class="sch" data-i="${i}" data-f="venue" value="${escapeHtml(row.venue || "")}" placeholder="Venue (if different)">
          <button type="button" class="remove-line" data-sch-del="${i}" title="Remove">✕</button>
        </div>`).join("");

      $$("[data-sch-del]", scheduleHost).forEach(b => b.addEventListener("click", () => {
        schedule.splice(Number(b.dataset.schDel), 1);
        renderSchedule();
      }));
    }

    scheduleHost.addEventListener("input", e => {
      const el = e.target;
      if (!el.classList.contains("sch")) return;
      const row = schedule[Number(el.dataset.i)];
      if (row) row[el.dataset.f] = el.value;
    });

    form.fee.addEventListener("input", updateExpenseRunning);

    $("#addScheduleRow").addEventListener("click", () => {
      const last = schedule[schedule.length - 1];
      schedule.push({
        id: uid(),
        // Start from the day the last one was on, or the gig's first day.
        date: (last && last.date) || form.date.value || val("date", todayISO()),
        name: "", startTime: "", endTime: "", venue: "",
      });
      renderSchedule();
      const inputs = $$(".sched-row .sch", scheduleHost);
      inputs[inputs.length - 5]?.focus();
    });

    renderSchedule();

    $("#cancelModal").addEventListener("click", closeModal);
    $("#deleteEvent")?.addEventListener("click", () => {
      if (!confirm("Delete this gig?")) return;
      state.events = state.events.filter(x => x.id !== id);
      save(); closeModal(); render(); toast("Gig deleted");
    });
    $("#eventForm").addEventListener("submit", e => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(e.target).entries());
      data.fee = data.fee ? Number(data.fee) : "";

      // The two pipeline dates are entered as local dates and stored as
      // instants, which is what the API reads and writes.
      for (const [field, key] of [["holdExpiresAtLocal", "holdExpiresAt"], ["nextFollowUpAtLocal", "nextFollowUpAt"]]) {
        const picked = data[field];
        delete data[field];
        if (picked) data[key] = new Date(picked + "T12:00:00").toISOString();
        else if (ev) delete ev[key];
      }
      // Choosing a date settles it; saving something else about a gig
      // that has none does not.
      if (ev && ev.dateTbd && (data.date !== ev.date || !["inquiry", "cancelled"].includes(data.status))) delete ev.dateTbd;
      if (data.endDate && data.endDate < data.date) {
        toast("The end date can't be before the start date");
        return;
      }
      if (data.endDate === data.date) data.endDate = "";   // single day

      data.schedule = schedule
        .filter(r => (r.name || "").trim() || r.startTime)
        .map(r => ({
          id: r.id || uid(),
          date: r.date || data.date,
          name: (r.name || "").trim(),
          startTime: r.startTime || "",
          endTime: r.endTime || "",
          venue: (r.venue || "").trim(),
        }))
        .sort((a, b) => (a.date || "").localeCompare(b.date || "")
          || (a.startTime || "").localeCompare(b.startTime || ""));

      data.expenses = expenses
        .filter(x => (x.name || "").trim() || Number(x.amount))
        .map(x => ({
          id: x.id || uid(),
          category: x.category || "Other",
          name: (x.name || "").trim(),
          amount: Number(x.amount) || 0,
        }));

      // A running order that runs past the end date should widen it
      // rather than silently fall off the calendar.
      const lastDay = data.schedule.reduce((m, r) => (r.date > m ? r.date : m), data.endDate || data.date);
      if (lastDay > (data.endDate || data.date)) data.endDate = lastDay;
      const firstDay = data.schedule.reduce((m, r) => (r.date && r.date < m ? r.date : m), data.date);
      if (firstDay < data.date) data.date = firstDay;

      if (ev) Object.assign(ev, data);
      else state.events.push({ id: uid(), ...data });
      save(); closeModal(); render();
      toast(ev ? "Gig updated" : "Gig added");
    });
  }

  function openEventDetail(id) {
    const e = eventById(id);
    if (!e) return;
    const c = clientById(e.clientId);
    const invs = state.invoices.filter(i => i.eventId === id);
    const cts = (state.contracts || []).filter(ct => ct.eventId === id);

    openModal(modalShell(e.title, `
      <div style="margin-bottom:14px">${badge(e.status)}</div>
      ${pipelineHtml(e)}
      <div class="detail-grid">
        <div class="detail-item"><div class="lbl">Date${isMultiDay(e) ? "s" : ""}</div><div class="val">${e.dateTbd ? "To be confirmed" : isMultiDay(e) ? escapeHtml(fmtGigDates(e)) : fmtDateShort(e.date)}</div></div>
        <div class="detail-item"><div class="lbl">Time</div><div class="val">${hasSchedule(e)
          ? `${eventSchedule(e).length} functions <span style="color:var(--muted);font-size:12.5px">(below)</span>`
          : e.startTime ? fmtTime(e.startTime) + (e.endTime ? " – " + fmtTime(e.endTime) : "") : "—"}</div></div>
        <div class="detail-item"><div class="lbl">Type</div><div class="val">${escapeHtml(e.type || "—")}</div></div>
        <div class="detail-item"><div class="lbl">Client</div><div class="val">${c ? `<a href="#" data-open-client="${c.id}">${escapeHtml(c.name)}</a>` : "—"}</div></div>
        <div class="detail-item"><div class="lbl">Venue</div><div class="val">${escapeHtml(e.venue || "—")}${e.address ? `<br><span style="color:var(--muted);font-size:12.5px">${escapeHtml(e.address)}</span>` : ""}</div></div>
        <div class="detail-item"><div class="lbl">Guests</div><div class="val">${escapeHtml(e.guestCount || "—")}</div></div>
        <div class="detail-item"><div class="lbl">${gigIsInvoiced(e) ? "Invoiced" : "Quoted fee"}</div>
          <div class="val"><strong>${gigRevenue(e) ? money(gigRevenue(e)) : "—"}</strong>${gigIsInvoiced(e)
            ? `<span class="sub">across ${gigInvoices(e).length} invoice${gigInvoices(e).length === 1 ? "" : "s"}</span>` : ""}${gigExpenses(e).length
            ? `<span class="sub">${money(gigProfit(e))} after costs</span>` : ""}</div>
        </div>
      </div>
      ${gigExpenses(e).length ? `<div class="section-label">What it cost</div>
        <div class="profit-panel">
          <div class="profit-row">
            <div class="profit-stat"><div class="lbl">Brings in</div><div class="val">${money(gigRevenue(e))}</div></div>
            <div class="profit-stat"><div class="lbl">Costs</div><div class="val warn">−${money(expenseTotal(e))}</div></div>
            <div class="profit-stat"><div class="lbl">You keep</div>
              <div class="val ${gigProfit(e) >= 0 ? "pos" : "warn"}">${money(gigProfit(e))}</div>
              ${gigMargin(e) !== null ? `<div class="profit-note">${gigMargin(e)}% of the fee</div>` : ""}
            </div>
          </div>
          <div class="table-wrap"><table class="exp-table">
            <tbody>
              ${expensesByCategory(e).map(c => `
                <tr class="exp-cat"><td>${escapeHtml(c.category)}</td><td class="right nowrap">${money(c.amount)}</td></tr>
                ${gigExpenses(e).filter(x => (x.category || "Other") === c.category).map(x => `
                  <tr><td class="exp-name">${escapeHtml(x.name || "—")}</td><td class="right nowrap">${money(Number(x.amount) || 0)}</td></tr>`).join("")}`).join("")}
            </tbody></table></div>
        </div>` : ""}
      ${hasSchedule(e) ? `<div class="section-label">Running order</div>
        <div class="table-wrap"><table class="sched-table"><tbody>
          ${scheduleByDate(e).map(day => `
            <tr class="sched-day"><td colspan="3">${escapeHtml(fmtDateShort(day.date))}</td></tr>
            ${day.rows.map(r => `<tr>
              <td>${escapeHtml(r.name || "Function")}</td>
              <td class="nowrap">${escapeHtml(scheduleRowTime(r)) || "—"}</td>
              <td>${escapeHtml(r.venue || "")}</td>
            </tr>`).join("")}`).join("")}
        </tbody></table></div>` : ""}
      ${e.needs ? `<div class="section-label">Client needs &amp; requests</div><div class="notes-box">${escapeHtml(e.needs)}</div>` : ""}
      ${e.notes ? `<div class="section-label">Internal notes</div><div class="notes-box">${escapeHtml(e.notes)}</div>` : ""}
      ${invs.length ? `<div class="section-label">Linked invoices</div>
        <div class="table-wrap"><table><tbody>${invs.map(i => `
          <tr class="clickable" data-open-invoice="${i.id}"><td>${escapeHtml(i.number)}</td><td class="right">${money(invTotal(i))}</td><td>${badge(invStatus(i))}</td></tr>`).join("")}
        </tbody></table></div>` : ""}
      ${cts.length ? `<div class="section-label">Contracts</div>
        <div class="table-wrap"><table><tbody>${cts.map(ct => `
          <tr class="clickable" data-open-contract="${ct.id}"><td>${escapeHtml(ct.number || "—")}</td><td>${escapeHtml(ct.title || "Agreement")}</td><td>${badge(contractStatus(ct))}</td></tr>`).join("")}
        </tbody></table></div>` : ""}
      <div class="modal-actions" style="flex-wrap:wrap">
        <button class="btn" id="evScheduleCall">📅 Send booking link</button>
        <button class="btn" id="evContract">📝 ${cts.length ? "Another contract" : "Create contract"}</button>
        <button class="btn" id="evUploadInvoice">📎 Add existing invoice</button>
        <button class="btn" id="evInvoice">Create invoice for this gig</button>
        <button class="btn btn-primary" id="evEdit">Edit gig</button>
      </div>`), true);

    $("#evEdit").addEventListener("click", () => openEventForm(id));
    $("#evInvoice").addEventListener("click", () => openInvoiceForm(null, { clientId: e.clientId, eventId: id }));
    $("#evUploadInvoice").addEventListener("click", () => openUploadInvoiceForm(null, { clientId: e.clientId, eventId: id }));
    $("#evScheduleCall").addEventListener("click", () => openBookingLinkModal({ clientId: e.clientId, eventId: id }));
    $("#evContract").addEventListener("click", () => openContractForm(null, { clientId: e.clientId, eventId: id }));
    bindRowOpeners($("#modal"));
  }

  /* ================= INVOICES ================= */

  let invoiceFilter = "all";

  function renderInvoices(root) {
    let list = [...state.invoices];
    if (invoiceFilter !== "all") list = list.filter(i => invStatus(i) === invoiceFilter);
    list.sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""));

    const chips = [["all", "All"], ["draft", "Drafts"], ["sent", "Sent"], ["partial", "Partly paid"], ["overdue", "Overdue"], ["paid", "Paid"]];

    const totalOwed = state.invoices
      .filter(i => i.status !== "draft" && !isFullyPaid(i))
      .reduce((s, i) => s + invBalance(i), 0);

    root.innerHTML = `
      <div class="view-header">
        <div>
          <div class="view-title">Invoices</div>
          <div class="view-sub">${totalOwed > 0 ? `<strong>${money(totalOwed)}</strong> still owed across open invoices` : "Everything is paid up — nice work!"}</div>
        </div>
        <div class="header-actions">
          <button class="btn" id="uploadInvoice">📎 Upload existing invoice</button>
          <button class="btn btn-primary" id="addInvoice">+ New invoice</button>
        </div>
      </div>

      <div class="filter-row">
        ${chips.map(([k, lbl]) => `<button class="chip ${invoiceFilter === k ? "active" : ""}" data-filter="${k}">${lbl}</button>`).join("")}
      </div>

      <div class="card">
        ${list.length ? `<div class="table-wrap"><table>
          <thead><tr><th>#</th><th>Client</th><th>Issued</th><th>Due</th><th class="right">Total</th><th class="right">Paid</th><th class="right">Balance</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${list.map(i => {
              const paid = invPaid(i), bal = invBalance(i);
              return `
              <tr class="clickable" data-open-invoice="${i.id}">
                <td class="nowrap"><strong>${escapeHtml(i.number)}</strong>${isUploaded(i) ? ` <span class="pdf-tag" title="Uploaded PDF">PDF</span>` : ""}${shareActive(i) ? ` <span class="live-tag" title="Shared with the client on a live link">LIVE</span>` : ""}</td>
                <td>${escapeHtml(clientName(i.clientId))}${i.eventId && eventById(i.eventId) ? `<span class="sub">${escapeHtml(eventById(i.eventId).title)}</span>` : ""}</td>
                <td class="nowrap">${fmtDate(i.issueDate)}</td>
                <td class="nowrap">${fmtDate(i.dueDate)}</td>
                <td class="right nowrap">${money(invTotal(i))}</td>
                <td class="right nowrap ${paid > 0 ? "amt-paid" : "amt-none"}">${paid > 0 ? money(paid) : "—"}</td>
                <td class="right nowrap"><strong class="${bal > 0 ? "amt-due" : "amt-paid"}">${bal > 0 ? money(bal) : "—"}</strong></td>
                <td>${badge(invStatus(i))}</td>
                <td class="right nowrap"><button class="btn btn-sm" data-edit-invoice="${i.id}">Edit</button></td>
              </tr>`;
            }).join("")}
          </tbody></table></div>`
        : `<div class="empty-state"><div class="big">📄</div><p>No invoices here yet.</p>
           <button class="btn btn-primary" id="emptyAddInvoice">+ New invoice</button>
           <button class="btn" id="emptyUploadInvoice">📎 Upload an existing one</button></div>`}
      </div>`;

    $("#addInvoice", root).addEventListener("click", () => openInvoiceForm());
    $("#uploadInvoice", root).addEventListener("click", () => openUploadInvoiceForm());
    $("#emptyAddInvoice", root)?.addEventListener("click", () => openInvoiceForm());
    $("#emptyUploadInvoice", root)?.addEventListener("click", () => openUploadInvoiceForm());
    $$("[data-filter]", root).forEach(ch => ch.addEventListener("click", () => {
      invoiceFilter = ch.dataset.filter;
      renderInvoices(root);
    }));
    $$("[data-edit-invoice]", root).forEach(b => b.addEventListener("click", e => {
      e.stopPropagation();
      const inv = invoiceById(b.dataset.editInvoice);
      // Uploaded PDFs have no line items to edit — only their details.
      if (isUploaded(inv)) openUploadInvoiceForm(inv.id);
      else openInvoiceForm(inv.id);
    }));
    bindRowOpeners(root);
  }

  /* ---------- Invoice editor (RND grouped model) ---------- */

  const newItem = () => ({ name: "", qty: 1, price: "", comp: false, details: [] });
  const newGroup = () => ({ name: "", items: [newItem()] });

  function openInvoiceForm(id, preset = {}) {
    const inv = id ? invoiceById(id) : null;
    if (!state.clients.length) {
      toast("Add a client first — invoices are billed to clients");
      openClientForm();
      return;
    }

    const s = state.settings;
    // Set when the dialog is handed to another screen and back again,
    // so nothing typed so far is lost on the way.
    const kept = preset.form || {};
    const number = kept.number ?? (inv ? inv.number : s.invoicePrefix + String(s.nextInvoiceNumber).padStart(3, "0"));
    const issueDate = kept.issueDate || inv?.issueDate || todayISO();
    const dueDate = kept.dueDate || inv?.dueDate || addDaysISO(issueDate, s.defaultDueDays || 14);
    const clientId = kept.clientId ?? (inv?.clientId || preset.clientId || "");
    const eventId = kept.eventId ?? (inv?.eventId || preset.eventId || "");
    const status = kept.status || inv?.status || "draft";
    const taxRate = kept.taxRate ?? inv?.taxRate ?? s.taxRate ?? 0;
    const notes = kept.notes ?? inv?.notes ?? s.paymentInstructions ?? "";

    // Working copy the editor mutates; committed on submit.
    let draft;
    if (preset.draft) {
      draft = preset.draft;
    } else if (inv) {
      draft = JSON.parse(JSON.stringify({
        groups: inv.groups, discounts: inv.discounts,
        hotelEnabled: !!inv.hotelEnabled, hotelText: inv.hotelText || s.hotelText,
      }));
      if (!draft.groups.length) draft.groups = [newGroup()];
    } else {
      let groups = [newGroup()];
      if (preset.eventId) {
        const ev = eventById(preset.eventId);
        if (ev) groups = [{
          name: ev.title,
          // Only seed the price when nothing has been invoiced yet —
          // otherwise a second invoice would repeat the first.
          items: [{ name: `DJ services — ${fmtGigDates(ev)}`, qty: 1, price: gigIsInvoiced(ev) ? "" : (ev.fee || ""), comp: false, details: [] }],
        }];
      }
      draft = { groups, discounts: [], hotelEnabled: true, hotelText: s.hotelText };
    }

    openModal(modalShell(inv ? `Edit invoice ${inv.number}` : "New invoice", `
      ${inv ? "" : `<div class="switch-note">
        Already have this invoice as a PDF?
        <button type="button" class="linkish" id="switchToUpload">Upload it instead →</button>
      </div>`}
      <form id="invoiceForm">
        <div class="form-grid">
          <div class="field"><label>Invoice #</label><input name="number" value="${escapeHtml(number)}"></div>
          <div class="field"><label>Client *</label><select name="clientId" required>${clientOptions(clientId)}</select></div>
          <div class="field"><label>Linked gig (optional)</label>
            <select name="eventId">${gigOptions(eventId)}</select>
          </div>
          <div class="field"><label>Status</label>
            <select name="status">
              ${["draft", "sent", "paid"].map(st => `<option value="${st}" ${status === st ? "selected" : ""}>${STATUS_LABEL[st]}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Issue date</label><input name="issueDate" type="date" value="${escapeHtml(issueDate)}"></div>
          <div class="field"><label>Due date</label><input name="dueDate" type="date" value="${escapeHtml(dueDate)}"></div>
        </div>

        <div class="section-label">Events / line items
          <span class="section-hint">Group items under each event (Sangeet, Reception…). Included items show on the invoice without a price. Tick “Included” for anything thrown in free; a $0 line reads “Included” too.</span>
        </div>
        <div id="invGroups"></div>
        <button type="button" class="btn btn-sm" id="addGroup">+ Add event / section</button>

        <div class="section-label">Discounts</div>
        <div id="invDiscounts"></div>
        <button type="button" class="btn btn-sm" id="addDiscount">+ Add discount</button>

        <div class="section-label">Hotel &amp; parking clause</div>
        <label class="comp-toggle" style="margin-bottom:8px">
          <input type="checkbox" id="hotelEnabled" ${draft.hotelEnabled ? "checked" : ""}> Include hotel &amp; parking clause on invoice
        </label>
        <textarea id="hotelText" class="field-textarea" rows="3">${escapeHtml(draft.hotelText)}</textarea>

        <div class="invoice-totals">
          <div class="totals-row"><span class="lbl">Subtotal</span><span id="tSubtotal">$0.00</span></div>
          <div class="totals-row">
            <span class="lbl">Tax % <input id="taxRateInput" type="number" min="0" step="0.01" class="mini-num" value="${escapeHtml(taxRate)}"></span>
            <span id="tTax">$0.00</span>
          </div>
          <div class="totals-row"><span class="lbl">Discounts</span><span id="tDiscount">−$0.00</span></div>
          <div class="totals-row grand"><span class="lbl">Amount due</span><span id="tTotal">$0.00</span></div>
        </div>

        <div class="field" style="margin-top:14px"><label>Notes to client</label>
          <textarea name="notes" placeholder="Deposit terms, thank-you note…">${escapeHtml(notes)}</textarea>
        </div>

        <div class="modal-actions">
          ${inv ? `<button type="button" class="btn btn-danger" id="deleteInvoice">Delete</button>` : ""}
          <button type="button" class="btn" id="cancelModal">Cancel</button>
          <button type="submit" class="btn btn-primary">${inv ? "Save changes" : "Create invoice"}</button>
        </div>
      </form>`), true);

    const form = $("#invoiceForm");
    const groupsEl = $("#invGroups");
    const discountsEl = $("#invDiscounts");

    // Carry whatever's already chosen over to the upload form.
    $("#switchToUpload")?.addEventListener("click", () => openUploadInvoiceForm(null, {
      clientId: form.clientId.value || clientId,
      eventId: form.eventId.value || eventId,
    }));

    // Hands the dialog to another screen and comes back with everything
    // typed so far still in place. Everything is read out of `form`,
    // not the document: by the time this runs the dialog has already
    // been given to the other screen and the fields are detached.
    function reopenEditor() {
      const fd = Object.fromEntries(new FormData(form).entries());
      openInvoiceForm(id, {
        ...preset,
        draft,
        form: {
          number: fd.number, clientId: fd.clientId, eventId: fd.eventId,
          status: fd.status, issueDate: fd.issueDate, dueDate: fd.dueDate,
          notes: fd.notes, taxRate: $("#taxRateInput", form)?.value,
        },
      });
    }

    function renderEditor() {
      groupsEl.innerHTML = draft.groups.map((g, gi) => `
        <div class="group-card">
          <div class="group-head">
            <input class="ed" data-g="${gi}" data-f="name" value="${escapeHtml(g.name)}" placeholder="Event / section name (e.g. Reception — 400 People)">
            <button type="button" class="remove-line" data-act="rm-group" data-g="${gi}" title="Remove section">✕</button>
          </div>
          ${g.items.map((it, ii) => `
            <div class="item-block">
              <div class="item-row">
                <input class="ed" data-g="${gi}" data-i="${ii}" data-f="name" value="${escapeHtml(it.name)}" placeholder="Package / item (e.g. Sound Package)">
                <input class="ed" type="number" min="0" step="0.5" data-g="${gi}" data-i="${ii}" data-f="qty" value="${escapeHtml(it.qty)}" title="Qty">
                <input class="ed" type="number" min="0" step="0.01" data-g="${gi}" data-i="${ii}" data-f="price" value="${escapeHtml(it.comp ? "" : it.price)}" placeholder="Price" ${it.comp ? "disabled" : ""}>
                <label class="comp-toggle" title="Thrown in free — the client sees “Included”">
                  <input type="checkbox" class="ed" data-g="${gi}" data-i="${ii}" data-f="comp" ${it.comp ? "checked" : ""}> Included
                </label>
                <button type="button" class="line-action" data-act="save-pkg" data-g="${gi}" data-i="${ii}" title="Save this line as a package">💾</button>
                <button type="button" class="remove-line" data-act="rm-item" data-g="${gi}" data-i="${ii}" title="Remove item">✕</button>
              </div>
              <div class="detail-rows">
                ${it.details.map((dt, di) => `
                  <div class="detail-row">
                    <input class="ed" data-g="${gi}" data-i="${ii}" data-d="${di}" data-f="name" value="${escapeHtml(dt.name)}" placeholder="Included item (e.g. RCF 945, Wireless Microphone)">
                    <input class="ed" type="number" min="0" data-g="${gi}" data-i="${ii}" data-d="${di}" data-f="qty" value="${escapeHtml(dt.qty)}" title="Qty">
                    <button type="button" class="remove-line" data-act="rm-detail" data-g="${gi}" data-i="${ii}" data-d="${di}" title="Remove">✕</button>
                  </div>`).join("")}
                <button type="button" class="btn btn-sm btn-ghost" data-act="add-detail" data-g="${gi}" data-i="${ii}">+ Included item</button>
              </div>
            </div>`).join("")}
          <div class="group-add">
            <button type="button" class="btn btn-sm btn-ghost" data-act="add-item" data-g="${gi}">+ Add item</button>
            <button type="button" class="btn btn-sm" data-act="add-package" data-g="${gi}">📦 From my packages${packages().length ? ` (${packages().length})` : ""}</button>
          </div>
        </div>`).join("");

      discountsEl.innerHTML = draft.discounts.length ? draft.discounts.map((d, di) => `
        <div class="detail-row discount-row">
          <input class="edd" data-di="${di}" data-f="name" value="${escapeHtml(d.name)}" placeholder="Discount label (e.g. Friends + Family)">
          <input class="edd" type="number" min="0" step="0.01" data-di="${di}" data-f="amount" value="${escapeHtml(d.amount)}" placeholder="Amount">
          <button type="button" class="remove-line" data-act="rm-discount" data-di="${di}" title="Remove">✕</button>
        </div>`).join("") : "";
      recalc();
    }

    function draftTotals() {
      return {
        groups: draft.groups, discounts: draft.discounts,
        taxRate: Number($("#taxRateInput").value) || 0,
      };
    }

    function recalc() {
      const d = draftTotals();
      $("#tSubtotal").textContent = money(invSubtotal(d));
      $("#tTax").textContent = money(invTax(d));
      $("#tDiscount").textContent = "−" + money(invDiscountTotal(d));
      $("#tTotal").textContent = money(invTotal(d));
    }

    form.addEventListener("input", e => {
      const el = e.target;
      if (el.classList.contains("ed")) {
        const g = Number(el.dataset.g), f = el.dataset.f;
        const grp = draft.groups[g];
        if (!grp) return;
        if (el.dataset.d !== undefined) {
          const det = grp.items[Number(el.dataset.i)]?.details[Number(el.dataset.d)];
          if (det) det[f] = el.value;
        } else if (el.dataset.i !== undefined) {
          const it = grp.items[Number(el.dataset.i)];
          if (!it) return;
          if (f === "comp") { it.comp = el.checked; renderEditor(); return; }
          it[f] = el.value;
        } else {
          grp[f] = el.value;
        }
      } else if (el.classList.contains("edd")) {
        const d = draft.discounts[Number(el.dataset.di)];
        if (d) d[el.dataset.f] = el.value;
      } else if (el.id === "hotelEnabled") {
        draft.hotelEnabled = el.checked;
      } else if (el.id === "hotelText") {
        draft.hotelText = el.value;
      }
      recalc();
    });

    form.addEventListener("click", e => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const g = Number(btn.dataset.g), i = Number(btn.dataset.i), d = Number(btn.dataset.d), di = Number(btn.dataset.di);
      const act = btn.dataset.act;
      if (act === "rm-group") { if (draft.groups.length > 1) draft.groups.splice(g, 1); else draft.groups = [newGroup()]; }
      else if (act === "add-item") draft.groups[g].items.push(newItem());
      else if (act === "add-package") {
        // The editor is in a dialog, so the picker replaces it and the
        // draft is handed back untouched when it closes.
        const back = () => { reopenEditor(); };
        openPackagePicker(item => {
          const group = draft.groups[g];
          // An untouched blank first line is replaced, not added to.
          const only = group.items.length === 1 && !group.items[0].name && !group.items[0].price;
          if (only) group.items[0] = item; else group.items.push(item);
        }, back);
        return;
      }
      else if (act === "save-pkg") {
        const item = draft.groups[g].items[i];
        if (!item || !(item.name || "").trim()) { toast("Give the line a name first"); return; }
        const name = prompt("Save this line as a package called:", item.name);
        if (name === null) return;
        saveItemAsPackage(item, name);
        renderEditor();
        toast("Saved to your packages 📦");
        return;
      }
      else if (act === "rm-item") { const items = draft.groups[g].items; if (items.length > 1) items.splice(i, 1); else draft.groups[g].items = [newItem()]; }
      else if (act === "add-detail") draft.groups[g].items[i].details.push({ name: "", qty: 1 });
      else if (act === "rm-detail") draft.groups[g].items[i].details.splice(d, 1);
      else if (act === "rm-discount") draft.discounts.splice(di, 1);
      else return;
      renderEditor();
    });

    $("#addGroup").addEventListener("click", () => { draft.groups.push(newGroup()); renderEditor(); });
    $("#addDiscount").addEventListener("click", () => { draft.discounts.push({ name: "", amount: "" }); renderEditor(); });
    renderEditor();

    $("#cancelModal").addEventListener("click", closeModal);
    $("#deleteInvoice")?.addEventListener("click", async () => {
      if (!confirm("Delete this invoice?")) return;
      await retireShare(inv);     // a client's live link must not outlive the invoice
      state.invoices = state.invoices.filter(x => x.id !== id);
      save(); closeModal(); render(); toast("Invoice deleted");
    });

    form.addEventListener("submit", e => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(form).entries());

      // Drop empty rows; normalize numbers.
      const groups = draft.groups.map(g => ({
        name: g.name.trim(),
        items: g.items
          .filter(it => it.name.trim() || it.price !== "" || it.details.some(dt => dt.name.trim()))
          .map(it => ({
            name: it.name.trim(), qty: Number(it.qty) || 1,
            price: it.comp ? 0 : (Number(it.price) || 0), comp: !!it.comp,
            details: it.details.filter(dt => dt.name.trim()).map(dt => ({ name: dt.name.trim(), qty: Number(dt.qty) || 1 })),
          })),
      })).filter(g => g.name || g.items.length);

      if (!groups.some(g => g.items.length)) { toast("Add at least one line item"); return; }

      const discounts = draft.discounts
        .filter(d => d.name.trim() || d.amount !== "")
        .map(d => ({ name: d.name.trim() || "Discount", amount: Math.abs(Number(d.amount) || 0) }));

      const data = {
        number: fd.number || number,
        clientId: fd.clientId,
        eventId: fd.eventId,
        status: fd.status,
        issueDate: fd.issueDate,
        dueDate: fd.dueDate,
        groups, discounts,
        hotelEnabled: draft.hotelEnabled,
        hotelText: draft.hotelText,
        taxRate: Number($("#taxRateInput").value) || 0,
        notes: fd.notes,
      };
      if (inv) {
        if (data.status === "paid" && inv.status !== "paid") data.paidDate = todayISO();
        Object.assign(inv, data);
      } else {
        if (data.status === "paid") data.paidDate = todayISO();
        state.invoices.push({ id: uid(), ...data });
        state.settings.nextInvoiceNumber = (state.settings.nextInvoiceNumber || 1) + 1;
      }
      save(); closeModal(); render();
      toast(inv ? "Invoice updated" : `Invoice ${data.number} created`);
      openInvoiceDetail(inv ? id : state.invoices[state.invoices.length - 1].id);
    });
  }

  /* ---------- Upload an existing invoice (PDF) ---------- */

  function openUploadInvoiceForm(id, preset = {}) {
    const inv = id ? invoiceById(id) : null;
    if (!state.clients.length) {
      toast("Add a client first — invoices are billed to clients");
      openClientForm();
      return;
    }
    const s = state.settings;
    const issueDate = inv?.issueDate || todayISO();
    const clientId = inv?.clientId || preset.clientId || "";
    const eventId = inv?.eventId || preset.eventId || "";
    // Coming from a gig, its fee is the most likely total.
    const presetGig = preset.eventId ? eventById(preset.eventId) : null;
    const presetTotal = inv?.manualTotal
      ?? (presetGig && !gigIsInvoiced(presetGig) ? presetGig.fee : "")
      ?? "";

    openModal(modalShell(inv ? `Edit ${inv.number}` : "Upload an existing invoice", `
      <form id="uploadInvForm">
        <p class="settings-note">
          ${inv
            ? "Update the details, or swap in a new version of the file."
            : "Already made this invoice somewhere else? Upload the PDF and track it here — payments, deposits and status all work the same, with no need to rebuild it."}
        </p>

        <div class="field full">
          <label>Invoice PDF ${inv ? "(leave empty to keep the current file)" : "*"}</label>
          <input type="file" name="file" accept="application/pdf,.pdf,image/*" ${inv ? "" : "required"}>
          ${inv?.file ? `<div class="file-current">📎 ${escapeHtml(inv.file.name)} · ${fmtBytes(inv.file.size)}${inv.file.synced === false ? " · this device only" : ""}</div>` : ""}
          <div class="file-hint">PDFs up to ${fmtBytes(SYNC_FILE_LIMIT)} sync to your other devices. Larger files (up to ${fmtBytes(MAX_FILE_SIZE)}) still upload, but stay on this device.</div>
        </div>

        <div class="form-grid">
          <div class="field"><label>Invoice #</label>
            <input name="number" value="${escapeHtml(inv?.number || s.invoicePrefix + String(s.nextInvoiceNumber).padStart(3, "0"))}">
          </div>
          <div class="field"><label>Client *</label><select name="clientId" required>${clientOptions(clientId)}</select></div>
          <div class="field"><label>Linked gig (optional)</label>
            <select name="eventId">${gigOptions(eventId)}</select>
          </div>
          <div class="field"><label>Invoice total *</label>
            <input name="manualTotal" type="number" step="0.01" min="0" required value="${escapeHtml(presetTotal)}" placeholder="0.00">
          </div>
          <div class="field"><label>Issue date</label><input name="issueDate" type="date" value="${escapeHtml(issueDate)}"></div>
          <div class="field"><label>Due date</label>
            <input name="dueDate" type="date" value="${escapeHtml(inv?.dueDate || addDaysISO(issueDate, s.defaultDueDays || 14))}">
          </div>
          <div class="field"><label>Status</label>
            <select name="status">
              ${["draft", "sent", "paid"].map(st => `<option value="${st}" ${(inv?.status || "sent") === st ? "selected" : ""}>${STATUS_LABEL[st]}</option>`).join("")}
            </select>
          </div>
          <div class="field full"><label>Notes</label>
            <textarea name="notes" placeholder="Anything worth remembering about this invoice…">${escapeHtml(inv?.notes || "")}</textarea>
          </div>
        </div>

        <div class="modal-actions">
          ${inv ? `<button type="button" class="btn btn-danger" id="deleteUploadInv">Delete</button>` : ""}
          <button type="button" class="btn" id="cancelModal">Cancel</button>
          <button type="submit" class="btn btn-primary" id="uploadSubmit">${inv ? "Save changes" : "Upload invoice"}</button>
        </div>
      </form>`), true);

    $("#cancelModal").addEventListener("click", closeModal);
    $("#deleteUploadInv")?.addEventListener("click", async () => {
      if (!confirm("Delete this invoice and its uploaded file?")) return;
      await retireShare(inv);
      if (inv.file?.id) await deleteAttachment(inv.file.id);
      state.invoices = state.invoices.filter(x => x.id !== id);
      save(); closeModal(); render(); toast("Invoice deleted");
    });

    $("#uploadInvForm").addEventListener("submit", async e => {
      e.preventDefault();
      const form = e.target;
      const fd = Object.fromEntries(new FormData(form).entries());
      const file = form.file.files[0];

      if (!inv && !file) { toast("Choose a PDF to upload"); return; }
      if (file && file.size > MAX_FILE_SIZE) {
        toast(`That file is ${fmtBytes(file.size)} — the limit is ${fmtBytes(MAX_FILE_SIZE)}`);
        return;
      }

      const btn = $("#uploadSubmit");
      btn.disabled = true;
      btn.textContent = file ? "Uploading…" : "Saving…";

      try {
        let fileMeta = inv?.file || null;
        if (file) {
          const fileId = uid();
          const data = await readFileAsBase64(file);
          const rec = { name: file.name, type: file.type || "application/pdf", size: file.size, data };
          const { cached, synced } = await saveAttachment(fileId, rec);
          if (!cached && !synced) throw new Error("The file could not be saved");
          // Replacing a file leaves the old one behind otherwise.
          if (inv?.file?.id) await deleteAttachment(inv.file.id);
          fileMeta = { id: fileId, name: rec.name, type: rec.type, size: rec.size, synced };
          if (!synced && cloud.user) {
            toast(`Saved — ${fmtBytes(file.size)} is too big to sync, so it stays on this device`);
          }
        }

        const data = {
          kind: "uploaded",
          number: fd.number || "",
          clientId: fd.clientId,
          eventId: fd.eventId,
          status: fd.status,
          issueDate: fd.issueDate,
          dueDate: fd.dueDate,
          manualTotal: Number(fd.manualTotal) || 0,
          notes: fd.notes,
          file: fileMeta,
          groups: [], discounts: [], taxRate: 0,
        };

        if (inv) {
          if (data.status === "paid" && inv.status !== "paid") data.paidDate = todayISO();
          Object.assign(inv, data);
        } else {
          const record = { id: uid(), payments: [], ...data };
          if (record.status === "paid") {
            record.paidDate = todayISO();
            record.payments = [{ id: uid(), date: todayISO(), amount: record.manualTotal, method: "", note: "Paid in full" }];
          }
          state.invoices.push(record);
          state.settings.nextInvoiceNumber = (state.settings.nextInvoiceNumber || 1) + 1;
        }

        save(); closeModal(); render();
        toast(inv ? "Invoice updated" : "Invoice uploaded 📎");
        openInvoiceDetail(inv ? id : state.invoices[state.invoices.length - 1].id);
      } catch (err) {
        console.error(err);
        btn.disabled = false;
        btn.textContent = inv ? "Save changes" : "Upload invoice";
        toast(err.message || "Upload failed — please try again");
      }
    });
  }

  // Renders the uploaded file into an already-open invoice detail modal.
  async function mountAttachmentPreview(inv) {
    const host = $("#pdfHost");
    if (!host) return;
    const rec = inv.file ? await loadAttachment(inv.file.id) : null;
    if (!$("#pdfHost")) return;   // modal closed while loading

    if (!rec) {
      host.innerHTML = `<div class="pdf-missing">
        <strong>File not available on this device.</strong><br>
        ${inv.file && inv.file.synced === false
          ? "It was too large to sync, so it only exists on the device it was uploaded from. Upload it again here to attach a copy."
          : "It may still be downloading, or it was removed. Try again, or upload the file again from Edit."}
      </div>`;
      return;
    }

    const url = trackObjectUrl(URL.createObjectURL(attachmentBlob(rec)));
    const isPdf = (rec.type || "").includes("pdf");
    // Some browsers (notably iOS Safari) won't render a PDF inline, so
    // always point at the buttons that definitely work.
    host.innerHTML = isPdf
      ? `<iframe class="pdf-frame" src="${url}#view=FitH" title="${escapeHtml(rec.name)}"></iframe>
         <div class="pdf-fallback">Preview not showing? Use <strong>Open / Print</strong> or <strong>Download</strong> below.</div>`
      : `<img class="pdf-image" src="${url}" alt="${escapeHtml(rec.name)}">`;

    const dl = $("#invDownload");
    if (dl) { dl.href = url; dl.download = rec.name; }
    const open = $("#invOpenPdf");
    if (open) open.addEventListener("click", () => window.open(url, "_blank"));
  }

  /* ---------- Invoice document (RND Entertainment design) ---------- */

  function logoHtml() {
    const s = state.settings;
    if (s.logoImg) return `<img src="${s.logoImg}" alt="logo">`;
    return escapeHtml(s.logoText || s.businessName || "");
  }

  function invoiceDocHtml(inv) {
    const s = state.settings;
    const c = clientById(inv.clientId);
    const ev = inv.eventId ? eventById(inv.eventId) : null;
    const status = invStatus(inv);
    const title = inv.status === "draft" ? "Draft Invoice" : "Invoice";

    let rows = "";
    (inv.groups || []).forEach(g => {
      const hasItems = g.items.length > 0;
      if (!g.name && !hasItems) return;
      const anyNonComp = g.items.some(it => !isIncluded(it));
      const evTotal = !hasItems ? "" : (!anyNonComp ? "Included" : money(groupSum(g)));
      rows += `<tr class="row-event"><td colspan="3">${escapeHtml(g.name || "Services")}</td><td>${evTotal}</td></tr>`;
      g.items.forEach(it => {
        if (!it.name) return;
        const price = isIncluded(it) ? "Included" : money(Number(it.price) || 0);
        const total = isIncluded(it) ? "Included" : money(itemAmount(it));
        rows += `<tr class="row-pkg"><td>${escapeHtml(it.name)}</td><td>${it.qty || 1}</td><td>${price}</td><td>${total}</td></tr>`;
        (it.details || []).forEach(dt => {
          if (!dt.name) return;
          rows += `<tr class="row-equip"><td>${escapeHtml(dt.name)}</td><td>${dt.qty || 1}</td><td></td><td></td></tr>`;
        });
      });
    });

    if ((inv.discounts || []).length) {
      const discTotal = -invDiscountTotal(inv);
      rows += `<tr class="row-discount-group"><td colspan="3">Discounts</td><td>−${money(-discTotal)}</td></tr>`;
      inv.discounts.forEach(d => {
        rows += `<tr class="row-discount"><td colspan="3">${escapeHtml(d.name)}</td><td>−${money(Math.abs(Number(d.amount) || 0))}</td></tr>`;
      });
    }

    if (Number(inv.taxRate) > 0) {
      rows += `<tr class="row-event"><td colspan="3">Tax (${inv.taxRate}%)</td><td>${money(invTax(inv))}</td></tr>`;
    }

    const payments = inv.payments || [];
    if (payments.length) {
      rows += `<tr class="row-discount-group"><td colspan="3">Payments Received</td><td>−${money(invPaid(inv))}</td></tr>`;
      payments.forEach(p => {
        const label = [p.note || "Payment", fmtDate(p.date), p.method].filter(Boolean).join(" · ");
        rows += `<tr class="row-payment"><td colspan="3">${escapeHtml(label)}</td><td>−${money(Number(p.amount) || 0)}</td></tr>`;
      });
    }

    if (inv.hotelEnabled && inv.hotelText) {
      rows += `<tr class="row-hotel"><td class="hotel-label">Hotel &amp; Parking<br>Accommodations</td><td colspan="3">${escapeHtml(inv.hotelText)}</td></tr>`;
    }

    const billLines = [
      c?.name, c?.company, c?.email, c?.phone,
      ev ? `${ev.title} — ${fmtGigDates(ev)}` : null,
      ev?.venue,
    ].filter(Boolean).map(l => `<div>${escapeHtml(l)}</div>`).join("") || "<div>N/A</div>";

    return `
      <div class="rnd-doc">
        <div class="rnd-header">
          <div class="rnd-header-left">
            <div class="rnd-company">${escapeHtml(s.businessName || "Your Company")}</div>
            <div class="rnd-title">${title}</div>
          </div>
          <div class="rnd-logo">${logoHtml()}</div>
        </div>
        <div class="rnd-meta">
          <div class="rnd-meta-item">Invoice ${escapeHtml(inv.number || "—")}</div>
          <div class="rnd-meta-item">Issued On: ${fmtDate(inv.issueDate)}</div>
          <div class="rnd-meta-item">Due Date: ${fmtDate(inv.dueDate)}</div>
          ${status === "paid" ? `<div class="rnd-meta-item rnd-paid">PAID ${inv.paidDate ? fmtDate(inv.paidDate) : ""}</div>`
            : payments.length ? `<div class="rnd-meta-item rnd-partial">DEPOSIT RECEIVED</div>` : ""}
        </div>
        <div class="rnd-parties">
          <div>
            <div class="rnd-party-label">Bill to:</div>
            <div class="rnd-party-val">${billLines}</div>
          </div>
          <div>
            <div class="rnd-party-label">Payable to:</div>
            <div class="rnd-party-val">${escapeHtml(s.businessName || "")}<br>${escapeHtml(s.address || "").replace(/\n/g, "<br>")}</div>
          </div>
        </div>
        <table class="rnd-table">
          <thead><tr>
            <th style="width:55%">Description</th>
            <th style="width:12%">Quantity</th>
            <th style="width:16%">Price</th>
            <th style="width:17%">Total</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${inv.notes ? `<div class="rnd-notes">${escapeHtml(inv.notes).replace(/\n/g, "<br>")}</div>` : ""}
        <div class="rnd-total">
          ${payments.length ? `<span class="rnd-total-sub">Invoice total ${money(invTotal(inv))} &nbsp;·&nbsp; Received ${money(invPaid(inv))}</span>` : ""}
          <span class="rnd-total-label">${isFullyPaid(inv) && invPaid(inv) > 0 ? "Paid in Full:" : payments.length ? "Balance Due:" : "Amount Due:"}</span>
          <span class="rnd-total-val">${money(isFullyPaid(inv) && invPaid(inv) > 0 ? invTotal(inv) : invBalance(inv))}</span>
        </div>
        <div class="rnd-footer">
          <div class="rnd-footer-logo">${logoHtml()}</div>
          <div class="rnd-footer-info">
            <span>${escapeHtml(s.address || "")}</span>
            <span>${escapeHtml(s.phone || "")}</span>
            <span>${escapeHtml(s.email || "")}</span>
          </div>
        </div>
      </div>`;
  }

  function openInvoiceDetail(id) {
    const inv = invoiceById(id);
    if (!inv) return;
    const c = clientById(inv.clientId);
    const status = invStatus(inv);
    const gmailOn = !!state.settings.googleClientId;

    const total = invTotal(inv), paid = invPaid(inv), balance = invBalance(inv);
    const payments = [...(inv.payments || [])].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const pct = total > 0 ? Math.max(0, Math.min(100, (paid / total) * 100)) : 0;

    openModal(modalShell(`Invoice ${inv.number}`, `
      <div style="margin-bottom:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        ${badge(status)}
        <span style="color:var(--muted);font-size:13px">${c ? "Billed to " + escapeHtml(c.name) : ""}${inv.paidDate ? " · paid in full " + fmtDate(inv.paidDate) : ""}</span>
      </div>

      ${shareActive(inv) ? `<div class="share-strip">
        <span class="live-dot"></span>
        <span><strong>Live link is on.</strong> ${c ? escapeHtml(c.name.split(" ")[0]) : "Your client"} sees every change you make here.</span>
        <button class="btn btn-sm" id="invShareManage">Manage link</button>
      </div>` : ""}

      <div class="pay-panel">
        <div class="pay-summary">
          <div class="pay-stat"><div class="lbl">Invoice total</div><div class="val">${money(total)}</div></div>
          <div class="pay-stat"><div class="lbl">Received</div><div class="val pos">${money(paid)}</div></div>
          <div class="pay-stat"><div class="lbl">Balance due</div><div class="val ${balance > 0 ? "warn" : "pos"}">${money(Math.max(0, balance))}</div></div>
        </div>
        ${paid > 0 ? `<div class="pay-bar"><div class="pay-bar-fill" style="width:${pct}%"></div></div>
          <div class="pay-bar-note">${pct >= 100 ? "Paid in full 🎉" : `${Math.round(pct)}% collected`}</div>` : ""}

        ${payments.length ? `<div class="table-wrap"><table class="pay-table">
          <thead><tr><th>Date</th><th>Description</th><th>Method</th><th class="right">Amount</th><th></th></tr></thead>
          <tbody>
            ${payments.map(p => `<tr>
              <td class="nowrap">${fmtDate(p.date)}</td>
              <td>${escapeHtml(p.note || "Payment")}</td>
              <td>${escapeHtml(p.method || "—")}</td>
              <td class="right nowrap amt-paid">${money(Number(p.amount) || 0)}</td>
              <td class="right"><button class="remove-line" data-del-payment="${p.id}" title="Delete this payment">✕</button></td>
            </tr>`).join("")}
          </tbody></table></div>`
        : `<div class="pay-empty">No payments recorded yet. Log a deposit as soon as it lands so the balance stays accurate.</div>`}

        ${balance > 0 ? `<div class="pay-actions">
          <button class="btn btn-primary btn-sm" id="invAddPayment">+ Record payment / deposit</button>
          ${!paid ? `<button class="btn btn-sm" id="invDeposit50">Log 50% deposit (${money(total / 2)})</button>` : ""}
          <button class="btn btn-sm" id="invPayFull">Mark balance paid (${money(balance)})</button>
        </div>` : `<div class="pay-actions"><button class="btn btn-sm" id="invAddPayment">+ Record another payment</button></div>`}
      </div>

      ${isUploaded(inv)
        ? `<div class="pdf-panel">
             <div class="pdf-head">
               <span>📎 ${escapeHtml(inv.file?.name || "Uploaded invoice")}${inv.file ? ` · ${fmtBytes(inv.file.size)}` : ""}</span>
               ${inv.file?.synced === false ? `<span class="pdf-local">this device only</span>` : ""}
             </div>
             <div id="pdfHost" class="pdf-host"><div class="pdf-loading">Loading file…</div></div>
           </div>`
        : `<div class="doc-preview">${invoiceDocHtml(inv)}</div>`}
      <div class="modal-actions" style="flex-wrap:wrap">
        ${status === "draft" ? `<button class="btn" id="invMarkSent">Mark sent</button>` : ""}
        ${isUploaded(inv)
          ? `<a class="btn" id="invDownload" href="#" download>⬇ Download</a>
             <button class="btn" id="invOpenPdf">🖨 Open / Print</button>`
          : `<button class="btn" id="invPrint">🖨 Print / PDF</button>`}
        ${c?.email
          ? `<button class="btn" id="invEmail">✉️ Email (mail app)</button>
             <button class="btn btn-primary" id="invGmail">📨 Send via Gmail${isUploaded(inv) ? " with PDF" : ""}</button>`
          : `<button class="btn btn-primary" id="invAddEmail">✉️ Add an email to send this</button>`}
        <button class="btn" id="invShare">${shareActive(inv) ? "🔗 Live link" : "🔗 Share live link"}</button>
        <button class="btn" id="invEdit">Edit</button>
      </div>
      ${c?.email && plannerEmail(c)
        ? `<div class="gmail-hint">📋 ${escapeHtml(plannerLabel(c))} is copied on this.</div>` : ""}
      ${!c?.email
        ? `<div class="gmail-hint">${escapeHtml(c ? c.name : "This client")} has no email address saved, so there's nowhere to send this yet. Add one and the send buttons appear here.</div>`
        : !gmailOn ? `<div class="gmail-hint">Tip: connect Gmail in <a href="#" id="goSettings">Settings</a> to send invoices directly from here.</div>` : ""}`), true);

    $("#invEdit").addEventListener("click", () => isUploaded(inv) ? openUploadInvoiceForm(id) : openInvoiceForm(id));
    if (isUploaded(inv)) mountAttachmentPreview(inv);
    $("#invAddPayment")?.addEventListener("click", () => openPaymentForm(id));
    $("#invDeposit50")?.addEventListener("click", () =>
      openPaymentForm(id, { amount: Math.round((total / 2) * 100) / 100, note: "Deposit" }));
    $("#invPayFull")?.addEventListener("click", () =>
      openPaymentForm(id, { amount: balance, note: paid > 0 ? "Final balance" : "Paid in full" }));
    $$("[data-del-payment]", $("#modal")).forEach(b => b.addEventListener("click", () => {
      if (!confirm("Delete this payment record?")) return;
      inv.payments = (inv.payments || []).filter(p => p.id !== b.dataset.delPayment);
      // Deleting a payment can un-settle an invoice that was fully paid.
      if (inv.status === "paid" && invBalance(inv) > 0) { inv.status = "sent"; delete inv.paidDate; }
      save(); render(); openInvoiceDetail(id); toast("Payment deleted");
    }));
    $("#invMarkSent")?.addEventListener("click", () => {
      inv.status = "sent";
      save(); render(); openInvoiceDetail(id); toast("Marked as sent");
    });
    $("#invPrint")?.addEventListener("click", () => printInvoice(inv));
    $("#invAddEmail")?.addEventListener("click", () => {
      if (!c) { toast("This invoice has no client attached — use Edit to pick one"); return; }
      openClientForm(c.id, () => openInvoiceDetail(id));   // back to the invoice afterwards
    });
    $("#invShare").addEventListener("click", () => openShareLinkModal(id));
    $("#invShareManage")?.addEventListener("click", () => openShareLinkModal(id));
    $("#invEmail")?.addEventListener("click", () => emailInvoice(inv));
    $("#invGmail")?.addEventListener("click", () => sendInvoiceViaGmail(inv, id));
    $("#goSettings")?.addEventListener("click", e => { e.preventDefault(); closeModal(); go("settings"); });
  }

  function openPaymentForm(invId, preset = {}) {
    const inv = invoiceById(invId);
    if (!inv) return;
    const balance = invBalance(inv);
    const amount = preset.amount != null ? preset.amount : Math.max(0, balance);
    const isFirst = !invPaid(inv);

    openModal(modalShell("Record a payment", `
      <form id="paymentForm">
        <p class="settings-note" style="margin-bottom:16px">
          Invoice ${escapeHtml(inv.number)} — ${escapeHtml(clientName(inv.clientId))}<br>
          Total ${money(invTotal(inv))} · Balance due <strong>${money(Math.max(0, balance))}</strong>
        </p>
        <div class="form-grid">
          <div class="field"><label>Amount received *</label>
            <input name="amount" type="number" step="0.01" min="0.01" required value="${escapeHtml(amount || "")}">
          </div>
          <div class="field"><label>Date received</label>
            <input name="date" type="date" value="${todayISO()}">
          </div>
          <div class="field"><label>Payment method</label>
            <select name="method">
              <option value="">— Not specified —</option>
              ${PAYMENT_METHODS.map(m => `<option ${preset.method === m ? "selected" : ""}>${m}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Description</label>
            <input name="note" value="${escapeHtml(preset.note || (isFirst ? "Deposit" : "Payment"))}" placeholder="Deposit, final balance…">
          </div>
        </div>
        <div class="quick-amounts">
          <span class="quick-label">Quick fill:</span>
          <button type="button" class="chip" data-amt="${depositOn(invTotal(inv))}">Deposit (${depositLabel()})</button>
          <button type="button" class="chip" data-amt="${Math.round(invTotal(inv) * 0.5 * 100) / 100}">50%</button>
          <button type="button" class="chip" data-amt="${Math.max(0, balance)}">Full balance</button>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" id="cancelPayment">Cancel</button>
          <button type="submit" class="btn btn-primary">Record payment</button>
        </div>
      </form>`));

    const form = $("#paymentForm");
    $("#cancelPayment").addEventListener("click", () => openInvoiceDetail(invId));
    $$(".quick-amounts .chip", form).forEach(b => b.addEventListener("click", () => {
      form.amount.value = b.dataset.amt;
      form.amount.focus();
    }));

    form.addEventListener("submit", e => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(form).entries());
      const amt = Number(fd.amount);
      if (!(amt > 0)) { toast("Enter an amount greater than zero"); return; }
      inv.payments = inv.payments || [];
      inv.payments.push({
        id: uid(), date: fd.date || todayISO(), amount: amt,
        method: fd.method || "", note: fd.note || "Payment",
      });
      // Settle the invoice automatically once nothing is left owing.
      if (invBalance(inv) <= 0) {
        inv.status = "paid";
        inv.paidDate = fd.date || todayISO();
      } else if (inv.status === "draft") {
        inv.status = "sent";
      }
      save(); render(); openInvoiceDetail(invId);
      toast(invBalance(inv) <= 0
        ? `Paid in full 🎉 ${money(amt)} recorded`
        : `${money(amt)} recorded — ${money(invBalance(inv))} still due`);
    });
  }

  function printInvoice(inv) {
    $("#printArea").innerHTML = invoiceDocHtml(inv);
    window.print();
  }

  /* ---------- Email: mailto fallback ---------- */

  /* ---------- The planner on the other side ----------
     A wedding is usually run by a planner who wants sight of the money
     — quotes and invoices — but has no business being copied on the
     agreement between the DJ and the couple. So this is used for the
     first and deliberately never for the second. */

  function plannerEmail(c) {
    return ((c && c.plannerEmail) || "").trim();
  }

  function plannerName(c) {
    return ((c && c.plannerName) || "").trim();
  }

  function plannerLabel(c) {
    const email = plannerEmail(c);
    if (!email) return "";
    return plannerName(c) ? `${plannerName(c)} (${email})` : email;
  }

  // The Cc list for anything to do with money.
  function moneyCc(c) {
    const email = plannerEmail(c);
    return email ? [email] : [];
  }

  function ccParam(c) {
    const list = moneyCc(c);
    return list.length ? `&cc=${encodeURIComponent(list.join(","))}` : "";
  }

  function invoiceEmailSubject(inv) {
    const s = state.settings;
    if (isFullyPaid(inv) && invPaid(inv) > 0) return `Invoice ${inv.number} from ${s.businessName} — paid in full, thank you!`;
    if (invPaid(inv) > 0) return `Invoice ${inv.number} from ${s.businessName} — ${money(invBalance(inv))} balance due`;
    return `Invoice ${inv.number} from ${s.businessName} — ${money(invTotal(inv))}`;
  }

  function invoiceEmailText(inv) {
    const s = state.settings;
    const c = clientById(inv.clientId);
    const lines = [
      `Hi ${c ? c.name.split(" ")[0] : "there"},`,
      ``,
      `Here is your invoice from ${s.businessName}:`,
      ``,
      `Invoice: ${inv.number}`,
      `Issued: ${fmtDate(inv.issueDate)}`,
      `Due: ${fmtDate(inv.dueDate)}`,
      ``,
    ];
    if (isUploaded(inv)) {
      lines.push(`The full invoice is attached as a PDF.`);
    } else {
      (inv.groups || []).forEach(g => {
        if (g.name || g.items.length) lines.push(`${g.name || "Services"}:`);
        g.items.forEach(it => {
          lines.push(`  • ${it.name} — ${it.qty} × ${isIncluded(it) ? "Included" : money(it.price)}${isIncluded(it) ? "" : " = " + money(itemAmount(it))}`);
          (it.details || []).forEach(dt => lines.push(`      - ${dt.name} × ${dt.qty}`));
        });
      });
    }
    (inv.discounts || []).forEach(d => lines.push(`  Discount — ${d.name}: −${money(d.amount)}`));
    if (Number(inv.taxRate) > 0) lines.push(`  Tax (${inv.taxRate}%): ${money(invTax(inv))}`);
    lines.push(``, `Invoice total: ${money(invTotal(inv))}`);
    (inv.payments || []).forEach(p =>
      lines.push(`  ${p.note || "Payment"} received ${fmtDate(p.date)}${p.method ? ` (${p.method})` : ""}: −${money(p.amount)}`));
    if (invPaid(inv) > 0) {
      lines.push(isFullyPaid(inv)
        ? `Paid in full — thank you! Nothing further is due.`
        : `Balance due: ${money(invBalance(inv))}`);
    } else {
      lines.push(`Amount due: ${money(invTotal(inv))}`);
    }
    lines.push(``);
    if (inv.notes) lines.push(inv.notes, ``);
    lines.push(`Thank you!`, s.ownerName || s.businessName, s.phone || "");
    return lines.join("\n");
  }

  function emailInvoice(inv) {
    const c = clientById(inv.clientId);
    if (!c?.email) { toast("This client has no email address on file"); return; }
    const url = `mailto:${encodeURIComponent(c.email)}?subject=${encodeURIComponent(invoiceEmailSubject(inv))}${ccParam(c)}&body=${encodeURIComponent(invoiceEmailText(inv))}`;
    window.location.href = url;
    if (inv.status === "draft") {
      inv.status = "sent";
      save(); render();
      toast("Email drafted — invoice marked as sent");
    }
  }

  // Google's own wording for these failures names the fix (often with a
  // link), so show it in full rather than truncating it into a toast.
  function showGoogleProblem(err, api) {
    const msg = err.message || "Something went wrong.";
    const url = (msg.match(/https?:\/\/\S+/) || [])[0];
    const body = url ? msg.replace(url, "").replace(/\s*\.\s*$/, "") : msg;

    openModal(modalShell(`${api} isn't set up yet`, `
      <p class="settings-note" style="margin-bottom:14px">${escapeHtml(body)}</p>
      ${url ? `<p class="settings-note"><a href="${escapeHtml(url.replace(/[.,)]+$/, ""))}" target="_blank" rel="noopener">Open the Google Cloud page to fix it →</a></p>` : ""}
      ${err.setupNeeded ? `
        <div class="notes-box" style="margin-top:12px">
          <strong>The usual checklist</strong><br>
          1. Enable the <strong>${escapeHtml(api)} API</strong> in the Google Cloud project behind your Firebase app.<br>
          2. Add the ${api === "Gmail" ? "<code>gmail.send</code>" : "<code>calendar.events.readonly</code>"} scope on the <strong>OAuth consent screen</strong>.<br>
          3. While the app is unverified, add yourself under <strong>Test users</strong>.<br>
          4. Come back here and hit send again.
        </div>` : ""}
      ${err.needsConsent ? `
        <div class="notes-box" style="margin-top:12px">
          Tick every permission box on the Google screen — unticking the ${api === "Gmail" ? "sending" : "calendar"} one leaves the app without access.
        </div>` : ""}
      <div class="modal-actions">
        <button class="btn" id="googleProblemClose">Close</button>
        <button class="btn btn-primary" id="googleProblemRetry">Try again</button>
      </div>`));

    $("#googleProblemClose").addEventListener("click", closeModal);
    $("#googleProblemRetry").addEventListener("click", async () => {
      closeModal();
      try {
        await ensureGoogleScope(api === "Gmail" ? GMAIL_SCOPE : CALENDAR_SCOPE);
        toast("Connected — try sending again");
      } catch (e) {
        toast(e.message || "Still not connected");
      }
    });
  }

  /* ---------- Gmail integration (Google Identity Services) ----------
     Google's access tokens last an hour and the browser never gets a
     refresh token, so the only way to avoid asking again every hour is
     a silent re-grant through Google Identity Services. That needs the
     project's OAuth client id, which the operator bakes into
     firebase-config.js once for everybody. Without it the app falls
     back to a popup, which is why it used to ask so often.

     The token itself is kept per account, in localStorage so it
     survives closing the tab, and is dropped the moment the account
     changes — one DJ must never inherit another's mailbox. */

  function googleTokenKey() { return activeUid ? `${GMAIL_TOKEN_KEY}.${activeUid}` : GMAIL_TOKEN_KEY; }
  function googleGrantKey() { return `${GMAIL_TOKEN_KEY}.granted${activeUid ? "." + activeUid : ""}`; }

  let gmailToken = null;

  function readStoredGoogleToken() {
    try { return JSON.parse(localStorage.getItem(googleTokenKey())); } catch { return null; }
  }

  function loadGoogleToken() {
    const stored = readStoredGoogleToken();
    // A token belongs to the account it was granted for, and to nobody else.
    gmailToken = stored && stored.uid === (cloud.user ? cloud.user.uid : null) ? stored : null;
    return gmailToken;
  }

  function storeGoogleToken(tok) {
    gmailToken = tok;
    try { localStorage.setItem(googleTokenKey(), JSON.stringify(tok)); } catch { /* quota */ }
    rememberGrant(tok.scopes, tok.email);
  }

  // What Google has already consented to for this account. Kept past
  // the token's own hour, because it tells us a silent renewal will
  // work instead of a popup.
  function rememberedGrant() {
    try { return JSON.parse(localStorage.getItem(googleGrantKey())) || { scopes: [], email: "" }; }
    catch { return { scopes: [], email: "" }; }
  }

  function rememberGrant(scopes, email) {
    const prev = rememberedGrant();
    const merged = [...new Set([...(prev.scopes || []), ...(scopes || [])])];
    try {
      localStorage.setItem(googleGrantKey(), JSON.stringify({ scopes: merged, email: email || prev.email || "" }));
    } catch { /* quota */ }
  }

  function forgetGrant() {
    try { localStorage.removeItem(googleGrantKey()); } catch { /* ignore */ }
  }

  function gmailReady() {
    return !!gmailToken && Date.now() < gmailToken.expiresAt - 60000;
  }

  // A real Google client id is the project number, a dash, and a long
  // random tail. Checking the shape catches the example from the docs
  // being pasted in by mistake, which would otherwise look configured
  // while silently failing every renewal.
  const CLIENT_ID_SHAPE = /^\d{6,}-[a-z0-9_-]{12,}\.apps\.googleusercontent\.com$/i;

  function looksLikeClientId(value) {
    return CLIENT_ID_SHAPE.test((value || "").trim());
  }

  // The client id the silent renewal needs: baked in for the hosted
  // app, or pasted by someone running their own copy.
  function googleClientId() {
    const hosted = (window.DJCF_GOOGLE_CLIENT_ID || "").trim();
    if (looksLikeClientId(hosted)) return hosted;
    const own = (state.settings.googleClientId || "").trim();
    return looksLikeClientId(own) ? own : "";
  }

  // Set when something that looks like a placeholder is in its place,
  // so Settings can say so instead of claiming to be set up.
  function googleClientIdProblem() {
    const hosted = (window.DJCF_GOOGLE_CLIENT_ID || "").trim();
    const own = (state.settings.googleClientId || "").trim();
    const value = hosted || own;
    if (!value || value.startsWith("YOUR_")) return "";
    return looksLikeClientId(value) ? "" : value;
  }

  let gsiPromise = null;
  function loadGsi() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (gsiPromise) return gsiPromise;
    gsiPromise = new Promise((resolve, reject) => {
      const sc = document.createElement("script");
      sc.src = "https://accounts.google.com/gsi/client";
      sc.async = true;
      sc.onload = resolve;
      sc.onerror = () => { gsiPromise = null; reject(new Error("Could not load Google sign-in — check your internet connection")); };
      document.head.appendChild(sc);
    });
    return gsiPromise;
  }

  const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.send";

  // True when we can piggyback on the account the user already signed
  // in with, instead of a second, separately-configured Google login.
  function canUseAccountForGmail() {
    return !!(cloud.auth?.currentUser && cloud.authMod);
  }

  // Asks Google for permission to send mail on the *already signed-in*
  // account. Firebase hands back the OAuth access token from the popup,
  // which is exactly what the Gmail API wants.
  function grantedScopes() { return (gmailToken?.scopes) || []; }

  function hasGoogleScope(scope) {
    return gmailReady() && grantedScopes().includes(scope);
  }

  // A new access token without showing anything, for a permission
  // Google has already granted. Returns false when it can't be done
  // quietly — no client id configured, or consent genuinely needed.
  async function silentGoogleToken(scopes) {
    const clientId = googleClientId();
    const remembered = rememberedGrant();
    const alreadyGranted = scopes.every(sc => (remembered.scopes || []).includes(sc));
    if (!clientId || !alreadyGranted) return false;

    try { await loadGsi(); } catch { return false; }

    const resp = await new Promise(resolve => {
      let done = false;
      const finish = v => { if (!done) { done = true; resolve(v); } };
      // GIS doesn't always call back when it decides it can't be silent.
      const timer = setTimeout(() => finish(null), 12000);
      try {
        google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: scopes.join(" "),
          prompt: "",                                     // no UI if consent already exists
          hint: remembered.email || (cloud.user && cloud.user.email) || "",
          callback: r => { clearTimeout(timer); finish(r && r.access_token ? r : null); },
          error_callback: () => { clearTimeout(timer); finish(null); },
        }).requestAccessToken();
      } catch { clearTimeout(timer); finish(null); }
    });
    if (!resp) return false;

    const granted = await grantedScopesFor(resp.access_token, scopes);
    if (scopes.some(sc => !granted.includes(sc))) return false;

    storeGoogleToken({
      token: resp.access_token,
      expiresAt: Date.now() + ((Number(resp.expires_in) || 3600) - 100) * 1000,
      via: "silent",
      scopes: granted,
      email: remembered.email || (cloud.user && cloud.user.email) || "",
      uid: cloud.user ? cloud.user.uid : null,
    });
    return true;
  }

  // Asks for a scope only if it isn't already granted, and always asks
  // for the union so enabling a second feature can't revoke the first.
  // interactive:false means "renew quietly or not at all" — a popup
  // that nobody clicked for gets blocked by the browser anyway.
  async function ensureGoogleScope(scope, { interactive = true } = {}) {
    if (hasGoogleScope(scope)) return;

    const wanted = [...new Set([...grantedScopes(), ...(rememberedGrant().scopes || []), scope])];
    if (await silentGoogleToken(wanted)) return;

    if (!interactive) {
      const err = new Error("Google needs you to reconnect — it only takes a click.");
      err.needsClick = true;
      throw err;
    }
    if (!canUseAccountForGmail()) {
      if (scope === GMAIL_SCOPE) return connectGmail();
      throw new Error("Sign in with your Google account to use this.");
    }
    return connectGmailViaAccount(wanted);
  }

  async function connectGmailViaAccount(scopes = [GMAIL_SCOPE]) {
    const { GoogleAuthProvider, linkWithPopup, reauthenticateWithPopup } = cloud.authMod;
    const user = cloud.auth.currentUser;

    const provider = new GoogleAuthProvider();
    scopes.forEach(s => provider.addScope(s));

    const hasGoogle = (user.providerData || []).some(p => p.providerId === "google.com");
    let result;
    try {
      // Already a Google account: re-auth to obtain a token with the
      // new scope. Signed up with email/password: link Google to it.
      result = hasGoogle
        ? await reauthenticateWithPopup(user, provider)
        : await linkWithPopup(user, provider);
    } catch (e) {
      if (e?.code === "auth/provider-already-linked") {
        result = await reauthenticateWithPopup(user, provider);
      } else if (e?.code === "auth/credential-already-in-use") {
        throw new Error("That Google account is already used by another ClientFlow account.");
      } else if (e?.code === "auth/user-mismatch") {
        throw new Error("Pick the Google account you signed in with.");
      } else {
        throw new Error(authErrorMessage(e));
      }
    }

    const cred = GoogleAuthProvider.credentialFromResult(result);
    if (!cred?.accessToken) {
      throw new Error("Google didn't return access for your account — try again.");
    }

    // Record what Google actually granted, not what we asked for. A
    // permission the user unticks (or that isn't on the consent screen)
    // would otherwise look enabled here and fail on every send.
    const granted = await grantedScopesFor(cred.accessToken, scopes);
    const missing = scopes.filter(s => !granted.includes(s));
    if (missing.length) {
      const what = missing.includes(GMAIL_SCOPE) ? "send email" : "read your calendar";
      throw new Error(`Google didn't grant permission to ${what}. Try again and leave that checkbox ticked — if it never appears, the scope still needs adding to your OAuth consent screen.`);
    }

    storeGoogleToken({
      token: cred.accessToken,
      // Google's tokens last an hour; renew a little early.
      expiresAt: Date.now() + 3500 * 1000,
      via: "account",
      scopes: granted,
      email: result.user?.email || user.email || "",
      uid: user.uid,
    });
  }

  // Google will tell us exactly which scopes a token carries.
  async function grantedScopesFor(accessToken, requested) {
    try {
      const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
      if (!res.ok) return requested;             // can't verify — don't block the user
      const info = await res.json();
      return String(info.scope || "").split(/\s+/).filter(Boolean);
    } catch {
      return requested;
    }
  }

  async function connectGmail() {
    // Preferred path: reuse the signed-in account, no extra setup.
    if (canUseAccountForGmail()) return connectGmailViaAccount();

    const clientId = (state.settings.googleClientId || "").trim();
    if (!clientId) {
      throw new Error("Add your Google OAuth Client ID in Settings → Gmail first");
    }
    if (location.protocol === "file:") {
      throw new Error("Gmail sign-in needs the site served over http(s) — use your GitHub Pages URL");
    }
    await loadGsi();
    return new Promise((resolve, reject) => {
      const tc = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: "https://www.googleapis.com/auth/gmail.send",
        callback: resp => {
          if (resp.error) { reject(new Error("Google sign-in failed: " + resp.error)); return; }
          storeGoogleToken({
            token: resp.access_token,
            expiresAt: Date.now() + ((Number(resp.expires_in) || 3600) - 100) * 1000,
            scopes: [GMAIL_SCOPE],
            email: (cloud.user && cloud.user.email) || "",
            uid: cloud.user ? cloud.user.uid : null,
          });
          resolve();
        },
        error_callback: err => reject(new Error("Google sign-in was closed or blocked" + (err?.type ? ` (${err.type})` : ""))),
      });
      tc.requestAccessToken();
    });
  }

  // forget: true also drops the record of what Google consented to, so
  // the next attempt asks properly instead of trying to renew quietly.
  function disconnectGmail({ forget = false } = {}) {
    gmailToken = null;
    try { localStorage.removeItem(googleTokenKey()); } catch { /* ignore */ }
    try { sessionStorage.removeItem(GMAIL_TOKEN_KEY); } catch { /* ignore */ }   // from older versions
    if (forget) forgetGrant();
  }

  const b64utf8 = str => btoa(unescape(encodeURIComponent(str)));

  function invoiceEmailHtml(inv) {
    const s = state.settings;
    const c = clientById(inv.clientId);
    const rowStyle = 'padding:8px 12px;border-bottom:1px solid #eee;font-size:14px;';
    let rows = "";
    if (isUploaded(inv)) {
      rows += `<tr><td colspan="3" style="${rowStyle}">📎 Invoice attached as a PDF</td><td style="${rowStyle}text-align:right;">${money(invTotal(inv))}</td></tr>`;
    }
    (inv.groups || []).forEach(g => {
      rows += `<tr><td colspan="3" style="${rowStyle}font-weight:bold;color:#e85d26;border-bottom:2px solid #3b7dd8;">${escapeHtml(g.name || "Services")}</td><td style="${rowStyle}text-align:right;font-weight:bold;color:#e85d26;border-bottom:2px solid #3b7dd8;">${g.items.some(it => !isIncluded(it)) ? money(groupSum(g)) : "Included"}</td></tr>`;
      g.items.forEach(it => {
        if (!it.name) return;
        rows += `<tr><td style="${rowStyle}padding-left:24px;color:#3b7dd8;">${escapeHtml(it.name)}</td><td style="${rowStyle}text-align:right;">${it.qty || 1}</td><td style="${rowStyle}text-align:right;">${isIncluded(it) ? "Included" : money(it.price)}</td><td style="${rowStyle}text-align:right;">${isIncluded(it) ? "Included" : money(itemAmount(it))}</td></tr>`;
        (it.details || []).forEach(dt => {
          if (!dt.name) return;
          rows += `<tr><td style="${rowStyle}padding-left:44px;color:#666;font-size:13px;">${escapeHtml(dt.name)}</td><td style="${rowStyle}text-align:right;color:#666;font-size:13px;">${dt.qty || 1}</td><td style="${rowStyle}"></td><td style="${rowStyle}"></td></tr>`;
        });
      });
    });
    (inv.discounts || []).forEach(d => {
      rows += `<tr><td colspan="3" style="${rowStyle}color:#c0392b;">Discount — ${escapeHtml(d.name)}</td><td style="${rowStyle}text-align:right;color:#c0392b;">−${money(d.amount)}</td></tr>`;
    });
    if (Number(inv.taxRate) > 0) {
      rows += `<tr><td colspan="3" style="${rowStyle}">Tax (${inv.taxRate}%)</td><td style="${rowStyle}text-align:right;">${money(invTax(inv))}</td></tr>`;
    }
    (inv.payments || []).forEach(p => {
      const label = [p.note || "Payment", "received " + fmtDate(p.date), p.method].filter(Boolean).join(" · ");
      rows += `<tr><td colspan="3" style="${rowStyle}color:#27ae60;">${escapeHtml(label)}</td><td style="${rowStyle}text-align:right;color:#27ae60;">−${money(Number(p.amount) || 0)}</td></tr>`;
    });

    return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#222;">
      <div style="max-width:640px;margin:0 auto;background:#fff;">
        <div style="background:#111;color:#fff;padding:28px 32px;">
          <div style="font-size:12px;color:#ccc;letter-spacing:1px;">${escapeHtml(s.businessName)}</div>
          <div style="font-size:30px;font-weight:300;">Invoice ${escapeHtml(inv.number)}</div>
        </div>
        <div style="padding:16px 32px;border-bottom:2px solid #ddd;font-size:13px;color:#555;">
          Issued: ${fmtDate(inv.issueDate)} &nbsp;·&nbsp; Due: <strong style="color:#222;">${fmtDate(inv.dueDate)}</strong>
        </div>
        <div style="padding:18px 32px 6px;font-size:14px;">Hi ${escapeHtml(c ? c.name.split(" ")[0] : "there")},<br><br>Here is your invoice from ${escapeHtml(s.businessName)}:</div>
        <table style="width:100%;border-collapse:collapse;margin-top:12px;">
          <thead><tr style="background:#111;color:#fff;">
            <th style="padding:9px 12px;text-align:left;font-size:12px;">Description</th>
            <th style="padding:9px 12px;text-align:right;font-size:12px;">Qty</th>
            <th style="padding:9px 12px;text-align:right;font-size:12px;">Price</th>
            <th style="padding:9px 12px;text-align:right;font-size:12px;">Total</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <div style="background:#111;color:#fff;padding:14px 32px;text-align:right;font-size:16px;">
          ${invPaid(inv) > 0 ? `<div style="font-size:12px;color:#aaa;margin-bottom:4px;">Invoice total ${money(invTotal(inv))} &nbsp;·&nbsp; Received ${money(invPaid(inv))}</div>` : ""}
          ${isFullyPaid(inv) && invPaid(inv) > 0
            ? `<span style="color:#27ae60;">Paid in Full:</span> <strong style="font-size:20px;color:#27ae60;">${money(invTotal(inv))}</strong>`
            : `${invPaid(inv) > 0 ? "Balance Due" : "Amount Due"}: <strong style="font-size:20px;">${money(invBalance(inv))}</strong>`}
        </div>
        ${inv.hotelEnabled && inv.hotelText ? `<div style="padding:16px 32px 0;font-size:12px;color:#666;line-height:1.6;"><strong style="color:#e85d26;">Hotel &amp; Parking Accommodations:</strong><br>${escapeHtml(inv.hotelText)}</div>` : ""}
        ${inv.notes ? `<div style="padding:16px 32px 0;font-size:13px;color:#555;line-height:1.6;">${escapeHtml(inv.notes).replace(/\n/g, "<br>")}</div>` : ""}
        <div style="padding:22px 32px 28px;font-size:13px;color:#555;line-height:1.7;">
          Thank you!<br><strong>${escapeHtml(s.ownerName || s.businessName)}</strong><br>
          ${escapeHtml(s.phone || "")}<br>${escapeHtml(s.email || "")}
        </div>
      </div>
    </body></html>`;
  }

  async function gmailSend(to, subject, html, attachment = null, cc = []) {
    const copies = (Array.isArray(cc) ? cc : [cc]).map(x => String(x || "").trim()).filter(Boolean);
    const headers = [
      `To: ${to}`,
      ...(copies.length ? [`Cc: ${copies.join(", ")}`] : []),
      `Subject: =?UTF-8?B?${b64utf8(subject)}?=`,
      "MIME-Version: 1.0",
    ];
    let mime;

    if (attachment) {
      const boundary = "djcf_" + uid();
      mime = [
        ...headers,
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        'Content-Type: text/html; charset="UTF-8"',
        "Content-Transfer-Encoding: base64",
        "",
        b64utf8(html),
        "",
        `--${boundary}`,
        `Content-Type: ${attachment.type || "application/pdf"}; name="${attachment.name}"`,
        `Content-Disposition: attachment; filename="${attachment.name}"`,
        "Content-Transfer-Encoding: base64",
        "",
        // Gmail wants base64 wrapped at 76 characters per line.
        attachment.data.replace(/(.{76})/g, "$1\r\n"),
        "",
        `--${boundary}--`,
      ].join("\r\n");
    } else {
      mime = [
        ...headers,
        'Content-Type: text/html; charset="UTF-8"',
        "Content-Transfer-Encoding: base64",
        "",
        b64utf8(html),
      ].join("\r\n");
    }

    // Raw MIME is already ASCII here, so btoa is safe without re-encoding.
    const raw = btoa(mime).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${gmailToken.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
    });
    if (!res.ok) throw await googleApiError(res, "Gmail");
  }

  // Turns a Google API failure into something actionable. Only a 401 is
  // worth re-authenticating for; a 403 means the project or the consent
  // is wrong, and popping the sign-in window again just loops.
  async function googleApiError(res, api) {
    let payload = {};
    try { payload = await res.json(); } catch { /* no body */ }
    const gerr = payload.error || {};
    const detail = gerr.message || "";
    const reason = (gerr.errors?.[0]?.reason || gerr.status || "").toLowerCase();

    if (res.status === 401) {
      disconnectGmail();
      const err = new Error("Google sign-in expired — reconnecting…");
      err.expired = true;          // caller renews the token and retries once
      return err;
    }

    if (res.status === 403) {
      if (/has not been used in project|is disabled|accessnotconfigured/i.test(detail + reason)) {
        const err = new Error(`The ${api} API isn't enabled on your Google Cloud project yet. ${detail}`);
        err.setupNeeded = true;
        return err;
      }
      if (/insufficient|scope|permission/i.test(detail + reason)) {
        disconnectGmail({ forget: true });   // the grant is genuinely missing, so start over
        const err = new Error(`Google didn't grant permission to use ${api}. Reconnect and make sure the permission checkbox stays ticked.`);
        err.needsConsent = true;
        return err;
      }
      return new Error(detail || `${api} refused the request (403).`);
    }

    return new Error(detail || `${api} error (${res.status}).`);
  }

  async function sendInvoiceViaGmail(inv, id) {
    const c = clientById(inv.clientId);
    if (!c?.email) { toast("This client has no email address on file"); return; }
    try {
      if (!hasGoogleScope(GMAIL_SCOPE)) {
        toast("Connecting to Gmail…");
        await ensureGoogleScope(GMAIL_SCOPE);
      }
      // An uploaded invoice goes out as the client's own PDF attachment.
      let attachment = null;
      if (isUploaded(inv) && inv.file) {
        const rec = await loadAttachment(inv.file.id);
        if (!rec) { toast("That invoice file isn't available on this device"); return; }
        attachment = rec;
      }
      toast(attachment ? "Sending with PDF…" : "Sending…");
      try {
        await gmailSend(c.email, invoiceEmailSubject(inv), invoiceEmailHtml(inv), attachment, moneyCc(c));
      } catch (err) {
        // Tokens last an hour; renew and retry once so an expiry is
        // invisible rather than a failed send the user has to repeat.
        if (!err?.expired) throw err;
        await ensureGoogleScope(GMAIL_SCOPE);
        await gmailSend(c.email, invoiceEmailSubject(inv), invoiceEmailHtml(inv), attachment, moneyCc(c));
      }
      if (inv.status !== "paid") inv.status = "sent";
      save(); render();
      toast(`Invoice ${inv.number} emailed to ${c.email}${plannerEmail(c) ? `, copied to ${plannerEmail(c)}` : ""} 🎉`);
      openInvoiceDetail(id);
    } catch (err) {
      console.warn(err);
      if (err?.setupNeeded || err?.needsConsent) showGoogleProblem(err, "Gmail");
      else toast(err.message || "Could not send via Gmail");
    }
  }

  /* ================= CALENDAR ================= */

  function renderCalendar(root) {
    const y = calCursor.getFullYear();
    const m = calCursor.getMonth();
    const monthLabel = calCursor.toLocaleDateString("en-US", { month: "long", year: "numeric" });
    const firstDow = new Date(y, m, 1).getDay();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const today = todayISO();

    const cells = [];
    for (let i = 0; i < 42; i++) {
      const dt = new Date(y, m, i - firstDow + 1);
      const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
      cells.push({ iso, day: dt.getDate(), other: dt.getMonth() !== m });
    }

    // Multi-day gigs occupy every day they run, flagged so the later
    // days read as a continuation rather than a second booking.
    const eventsByDate = {};
    state.events.forEach(e => {
      eventDays(e).forEach((iso, i) => {
        (eventsByDate[iso] = eventsByDate[iso] || []).push({ ev: e, continues: i > 0 });
      });
    });

    // Booked calls come from Google Calendar, which is where Calendly
    // puts them once a client picks a time.
    const showGoogle = googleCalendarOn();
    const monthKey = `${y}-${m}`;
    if (showGoogle && gcal.monthKey !== monthKey && !gcal.loading) {
      loadGoogleMonth(y, m, () => { if (currentView === "calendar") renderCalendar(root); });
    }
    const googleByDate = {};
    if (showGoogle && gcal.monthKey === monthKey) {
      gcal.events.forEach(e => { (googleByDate[e.date] = googleByDate[e.date] || []).push(e); });
    }

    root.innerHTML = `
      <div class="view-header">
        <div>
          <div class="view-title">Calendar</div>
          <div class="view-sub">All your gigs at a glance</div>
        </div>
        <div class="header-actions">
          <button class="btn btn-primary" id="calAddEvent">+ New gig</button>
        </div>
      </div>

      <div class="card card-pad">
        <div class="cal-header">
          <button class="btn btn-icon" id="calPrev">‹</button>
          <div style="display:flex;align-items:center;gap:10px">
            <div class="cal-month-label">${monthLabel}</div>
            <button class="btn btn-sm" id="calToday">Today</button>
          </div>
          <button class="btn btn-icon" id="calNext">›</button>
        </div>
        <div class="cal-grid">
          ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(d => `<div class="cal-dow">${d}</div>`).join("")}
          ${cells.map(cell => `
            <div class="cal-cell ${cell.other ? "other-month" : ""} ${cell.iso === today ? "today" : ""}">
              <div class="cal-daynum">${cell.day}</div>
              ${(eventsByDate[cell.iso] || []).map(({ ev: e, continues }) => {
                // On a day with a running order, the day's own functions
                // are more use than the booking's name repeated.
                const today = scheduleForDay(e, cell.iso);
                const label = today.length
                  ? `${continues ? "↳ " : ""}${escapeHtml(e.title)}`
                  : `${continues ? "↳ " : e.startTime ? fmtTime(e.startTime).replace(" ", "") + " " : ""}${escapeHtml(e.title)}`;
                return `
                <div class="cal-event status-${e.status}${isCall(e) ? " type-call" : ""}${continues ? " continues" : ""}" data-open-event="${e.id}"
                     title="${escapeHtml(e.title)} — ${escapeHtml(clientName(e.clientId))}${isMultiDay(e) ? ` (${fmtGigDates(e)})` : ""}${today.length ? "\n" + today.map(r => scheduleRowLine(r, e)).join("\n") : ""}">
                  ${label}
                </div>
                ${today.map(r => `<div class="cal-sub" data-open-event="${e.id}" title="${escapeHtml(scheduleRowLine(r, e))}">
                  ${r.startTime ? escapeHtml(fmtTime(r.startTime).replace(" ", "")) + " " : ""}${escapeHtml(r.name || "Function")}
                </div>`).join("")}`;
              }).join("")}
              ${(googleByDate[cell.iso] || []).map((e, i) => `
                <div class="cal-event gcal-event${e.fromCalendly ? " is-call" : ""}" data-gcal="${cell.iso}|${i}" title="${escapeHtml(e.title)}${e.startTime ? " · " + fmtTime(e.startTime) : ""}">
                  ${e.startTime ? fmtTime(e.startTime).replace(" ", "") + " " : ""}${escapeHtml(e.title)}
                </div>`).join("")}
            </div>`).join("")}
        </div>
        <div class="cal-legend">
          <span><span class="legend-dot" style="background:var(--accent)"></span>Booked</span>
          <span><span class="legend-dot" style="background:var(--amber)"></span>Inquiry</span>
          <span><span class="legend-dot" style="background:var(--green)"></span>Completed</span>
          <span><span class="legend-dot" style="background:var(--teal)"></span>Client call</span>
          <span><span class="legend-dot" style="background:var(--muted)"></span>Cancelled</span>
          ${showGoogle ? `<span><span class="legend-dot" style="background:#2f6fd0"></span>From Google Calendar${gcal.loading ? " (loading…)" : ""}</span>` : ""}
        </div>
        ${showGoogle && gcal.error ? `<div class="cal-error">
          <span>⚠️ ${escapeHtml(gcal.error)}</span>
          ${gcal.needsClick ? `<button class="btn btn-sm" id="gcalReconnect">Reconnect Google Calendar</button>` : ""}
        </div>` : ""}
        ${!showGoogle && calendlyLink() ? `<div class="cal-hint">
          Want calls your clients book to appear here automatically?
          <button class="linkish" id="calEnableGoogle">Turn on Google Calendar in Settings →</button>
        </div>` : ""}
      </div>`;

    $("#calPrev", root).addEventListener("click", () => { calCursor = new Date(y, m - 1, 1); renderCalendar(root); });
    $("#calNext", root).addEventListener("click", () => { calCursor = new Date(y, m + 1, 1); renderCalendar(root); });
    $("#calToday", root).addEventListener("click", () => { calCursor = new Date(); renderCalendar(root); });
    $("#calAddEvent", root).addEventListener("click", () => openEventForm());
    $("#calEnableGoogle", root)?.addEventListener("click", () => go("settings"));
    // The one place a Google popup is allowed: a button someone pressed.
    $("#gcalReconnect", root)?.addEventListener("click", () => {
      gcal = { ...gcal, monthKey: null };
      loadGoogleMonth(y, m, () => { if (currentView === "calendar") renderCalendar(root); }, { interactive: true });
    });
    $$("[data-gcal]", root).forEach(el => el.addEventListener("click", () => {
      const [iso, idx] = el.dataset.gcal.split("|");
      openGoogleEventDetail(googleByDate[iso]?.[Number(idx)]);
    }));
    bindRowOpeners(root);
  }

  // Read-only view of something on the DJ's Google Calendar, with a way
  // to pull it into ClientFlow as a proper gig if it matters.
  function openGoogleEventDetail(e) {
    if (!e) return;
    const guessedClient = state.clients.find(c =>
      c.email && e.attendees.some(a => a.toLowerCase() === c.email.toLowerCase()));

    openModal(modalShell(e.title, `
      <div style="margin-bottom:12px"><span class="badge badge-sent">From Google Calendar</span>
        ${e.fromCalendly ? `<span class="badge badge-booked" style="margin-left:6px">Calendly booking</span>` : ""}</div>
      <div class="detail-grid">
        <div class="detail-item"><div class="lbl">Date${isMultiDay(e) ? "s" : ""}</div><div class="val">${isMultiDay(e) ? escapeHtml(fmtGigDates(e)) : fmtDateShort(e.date)}</div></div>
        <div class="detail-item"><div class="lbl">Time</div><div class="val">${e.allDay ? "All day" : fmtTime(e.startTime)}</div></div>
        ${e.location ? `<div class="detail-item"><div class="lbl">Where</div><div class="val">${escapeHtml(e.location)}</div></div>` : ""}
        ${guessedClient ? `<div class="detail-item"><div class="lbl">Client</div><div class="val">${escapeHtml(guessedClient.name)}</div></div>` : ""}
        ${e.attendees.length ? `<div class="detail-item"><div class="lbl">Guests</div><div class="val">${escapeHtml(e.attendees.join(", "))}</div></div>` : ""}
      </div>
      ${e.description ? `<div class="section-label">Details</div><div class="notes-box">${escapeHtml(e.description).slice(0, 1200)}</div>` : ""}
      <div class="modal-actions" style="flex-wrap:wrap">
        ${e.link ? `<a class="btn" href="${escapeHtml(e.link)}" target="_blank" rel="noopener">Open in Google Calendar</a>` : ""}
        ${state.clients.length ? `<button class="btn btn-primary" id="gcalToGig">Add to ClientFlow</button>` : ""}
      </div>`), true);

    $("#gcalToGig")?.addEventListener("click", () => openEventForm(null, guessedClient?.id, {
      title: e.title,
      type: "Client Call",
      status: "booked",
      date: e.date,
      startTime: e.startTime,
      notes: [e.location, e.description].filter(Boolean).join("\n").slice(0, 500),
    }));
  }

  /* ================= SETTINGS ================= */

  function renderSettings(root) {
    const s = state.settings;
    root.innerHTML = `
      <div class="view-header">
        <div>
          <div class="view-title">Settings</div>
          <div class="view-sub">Your business details appear on invoices</div>
        </div>
      </div>

      <div class="card card-pad" style="max-width:720px">
        <form id="settingsForm">
          <div class="form-grid">
            <div class="field"><label>Business name</label><input name="businessName" value="${escapeHtml(s.businessName)}"></div>
            <div class="field"><label>Your name</label><input name="ownerName" value="${escapeHtml(s.ownerName)}"></div>
            <div class="field"><label>Email</label><input name="email" type="email" value="${escapeHtml(s.email)}"></div>
            <div class="field"><label>Phone</label><input name="phone" value="${escapeHtml(s.phone)}"></div>
            <div class="field full"><label>Business address</label><input name="address" value="${escapeHtml(s.address)}"></div>
            <div class="field"><label>Invoice logo text</label><input name="logoText" value="${escapeHtml(s.logoText)}" placeholder="RND"></div>
            <div class="field"><label>Invoice logo image</label>
              <input type="file" id="logoImgInput" accept="image/*">
              ${s.logoImg ? `<button type="button" class="btn btn-sm" id="clearLogoImg" style="margin-top:6px">✕ Remove image</button>` : ""}
            </div>
            <div class="field"><label>Invoice prefix</label><input name="invoicePrefix" value="${escapeHtml(s.invoicePrefix)}"></div>
            <div class="field"><label>Next invoice number</label><input name="nextInvoiceNumber" type="number" min="1" value="${escapeHtml(s.nextInvoiceNumber)}"></div>
            <div class="field"><label>Default tax rate (%)</label><input name="taxRate" type="number" min="0" step="0.01" value="${escapeHtml(s.taxRate)}"></div>
            <div class="field"><label>Default payment terms (days)</label><input name="defaultDueDays" type="number" min="0" value="${escapeHtml(s.defaultDueDays)}"></div>
            <div class="field"><label>Deposit
                <span class="field-hint">— used by contracts and invoices alike</span></label>
              <div style="display:flex;gap:8px">
                <select name="depositType" style="flex:0 0 46%">
                  <option value="percent" ${depositRule().type === "percent" ? "selected" : ""}>Percent of total</option>
                  <option value="flat" ${depositRule().type === "flat" ? "selected" : ""}>Flat amount</option>
                </select>
                <input name="depositValue" type="number" min="0" step="0.01" value="${escapeHtml(depositRule().value)}" style="flex:1">
              </div>
            </div>
            <div class="field"><label>Overtime rate (per hour)</label><input name="overtimeRate" type="number" min="0" step="0.01" value="${escapeHtml(s.overtimeRate ?? 120)}"></div>
            <div class="field"><label>Free cancellation up to (days)</label><input name="cancelDays" type="number" min="0" value="${escapeHtml(s.cancelDays ?? 7)}"></div>
            <div class="field"><label>Cancellation fee (%)</label><input name="cancelPercent" type="number" min="0" max="100" value="${escapeHtml(s.cancelPercent ?? 25)}"></div>
            <div class="field full"><label class="comp-toggle wraps" style="font-size:13.5px">
              <input type="checkbox" name="requireApprovalToSend" ${s.requireApprovalToSend !== false ? "checked" : ""}>
              Assistants must have my OK before anything goes to a client. Off, exact rate-card quotes, invoices and contracts can go without asking; anything else still can't.
            </label></div>
            <div class="field full"><label>Default invoice notes / payment instructions</label>
              <textarea name="paymentInstructions">${escapeHtml(s.paymentInstructions)}</textarea>
            </div>
            <div class="field full"><label>Default hotel &amp; parking clause</label>
              <textarea name="hotelText" rows="4">${escapeHtml(s.hotelText)}</textarea>
            </div>
          </div>
          <div class="modal-actions" style="justify-content:flex-start;align-items:center;gap:12px">
            <button type="submit" class="btn btn-primary">Save settings</button>
            <span class="saved-note" id="settingsSaved"></span>
          </div>
        </form>
      </div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px">
        <div class="card-title">📦 My packages</div>
        <p class="settings-note">
          The line items you put on most invoices — a sound package with its speakers and microphones
          listed underneath, a lighting package, uplighting. Saved once with their usual price, then
          dropped onto an invoice in one click.
        </p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
          <button class="btn" id="openPackages">${packages().length ? "⚙️ Manage my packages" : "📦 Build my first package"}</button>
          <span class="settings-note" style="margin:0">
            ${packages().length
              ? `${packages().length} saved${packages().length > 3 ? "" : " — add the ones you use most"}`
              : "Nothing saved yet — you can also save any line straight off an invoice"}
          </span>
        </div>
      </div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px">
        <div class="card-title">📝 Contracts &amp; signing</div>
        <p class="settings-note">
          Your own agreement lives here — ClientFlow doesn't come with one. Paste in the contract you
          already use (or build one from a blank outline) and every contract you draw up starts from it,
          with the client, gig and fees merged in. Then you sign, send a link, and the client signs on
          their own page.
        </p>
        <div class="form-grid">
          <div class="field"><label>Contract prefix</label>
            <input name="contractPrefix" form="settingsForm" value="${escapeHtml(s.contractPrefix || "AGR-")}">
          </div>
          <div class="field"><label>Next contract number</label>
            <input name="nextContractNumber" form="settingsForm" type="number" min="1" value="${escapeHtml(s.nextContractNumber || 1)}">
          </div>
        </div>

        <div class="sub-setting">
          <div class="card-title" style="margin-bottom:8px">Your signature</div>
          <p class="settings-note">
            Saved once and reused, so signing a contract is one click. You can always draw a fresh one instead.
          </p>
          <div class="sig-saved">
            ${s.signature ? `<div class="sig-saved-mark">${signatureMark(s.signature)}</div>` : `<span class="settings-note" style="margin:0">Not set up yet</span>`}
            <div style="display:flex;gap:10px;flex-wrap:wrap">
              <button class="btn btn-sm" id="setSignature">${s.signature ? "Change signature" : "✍️ Add my signature"}</button>
              ${s.signature ? `<button class="btn btn-sm btn-danger" id="clearSignature">Remove</button>` : ""}
            </div>
          </div>
        </div>

        <div class="sub-setting">
          <div class="card-title" style="margin-bottom:8px">Your contract</div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
            <button class="btn" id="openTemplate">${templateReady() ? "✏️ Edit my contract" : "📋 Add my contract"}</button>
            <span class="settings-note" style="margin:0">
              ${templateReady()
                ? `${(s.contractTemplate.sections || []).filter(sec => (sec.body || "").trim()).length} section${(s.contractTemplate.sections || []).filter(sec => (sec.body || "").trim()).length === 1 ? "" : "s"} written`
                : "Not set up yet — takes a minute, once"}
            </span>
          </div>
        </div>
      </div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px" id="apiCard"></div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px" id="updatesCard"></div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px" id="cloudCard"></div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px">
        <div class="card-title">📅 Calendly — let clients book calls with you</div>
        <p class="settings-note">
          Paste your Calendly scheduling link and a <strong>Schedule a call</strong> button appears on every
          client and gig. It opens your booking page with their name and email already filled in — and when
          they pick a time, you can drop the call straight onto your ClientFlow calendar.
          Your link looks like <code>https://calendly.com/your-name/30min</code>
          (grab it from Calendly → Event Types → Copy link).
        </p>
        <div class="form-grid">
          <div class="field full"><label>Your Calendly link</label>
            <input id="calendlyUrl" value="${escapeHtml(s.calendlyUrl)}" placeholder="https://calendly.com/your-name/consultation">
          </div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;align-items:center">
          <button class="btn" id="saveCalendly">Save link</button>
          ${s.calendlyUrl ? `<button class="btn" id="testCalendly">Preview booking page</button>` : ""}
          <span class="settings-note" style="margin:0">${s.calendlyUrl ? "✅ Ready to send" : "Not set up"}</span>
        </div>

        <div class="sub-setting">
          <div class="card-title" style="margin-bottom:8px">Show booked calls on your calendar</div>
          <p class="settings-note">
            When a client books, Calendly puts the call in the Google Calendar it's connected to.
            Turn this on and the Calendar page reads those bookings back, so the time
            <em>they</em> chose shows up here — no need to copy it over by hand.
            ${canUseAccountForGmail()
              ? `Uses the Google account you're signed in with (${escapeHtml(cloud.user.email || "")}), read-only.`
              : `<strong>Sign in with your Google account first</strong> — this reads your calendar through that account.`}
          </p>
          <label class="comp-toggle" style="font-size:13.5px">
            <input type="checkbox" id="showGcal" ${s.showGoogleCalendar ? "checked" : ""} ${canUseAccountForGmail() ? "" : "disabled"}>
            Show my Google Calendar events on the Calendar page
          </label>
          <div class="settings-note" id="gcalStatus" style="margin:10px 0 0"></div>
        </div>
      </div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px">
        <div class="card-title">📨 Gmail — send invoices from the site</div>
        ${canUseAccountForGmail() ? `
          <p class="settings-note">
            Email invoices to clients straight from here, sent from
            <strong>${escapeHtml(cloud.user.email || "your Google account")}</strong> — the account you're already
            signed in with. The first time you send, Google asks once for permission to send mail on your behalf;
            after that it's automatic. ClientFlow only ever gets permission to <em>send</em> — never to read your inbox.
          </p>
          <div style="display:flex;gap:10px;align-items:center;margin-top:4px;flex-wrap:wrap">
            <button class="btn btn-primary" id="gmailConnect">${gmailReady() ? "Reconnect" : "Enable Gmail sending"}</button>
            ${gmailReady() || (rememberedGrant().scopes || []).length ? `<button class="btn" id="gmailDisconnect">Turn off</button>` : ""}
            <span class="settings-note" id="gmailStatus" style="margin:0">
              ${gmailReady()
                ? `✅ Ready${gmailToken?.email ? " — sending as " + escapeHtml(gmailToken.email) : ""}`
                : (rememberedGrant().scopes || []).includes(GMAIL_SCOPE)
                  ? "✅ Permission given — renewing in the background when you send"
                  : "Not enabled yet — you can also just hit Send on an invoice"}
            </span>
          </div>

          <div class="sub-setting">
            <div class="card-title" style="margin-bottom:8px">Stop Google asking every hour</div>
            <p class="settings-note">
              Google's permission lasts one hour and browsers aren't allowed to extend it on their own.
              With your project's OAuth client id below, ClientFlow renews it quietly in the background
              and you stop seeing the Google window. ${googleClientId()
                ? `<strong>Set up ✅</strong> — nothing more to do.`
                : googleClientIdProblem()
                  ? `<strong style="color:var(--red)">That isn't a real client id.</strong>
                     <code>${escapeHtml(googleClientIdProblem())}</code> is the example from the instructions.
                     Yours starts with your project number and has a long random tail — find it in
                     <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener">Google Cloud Console → Credentials</a>
                     under <em>Web client (auto created by Google Service)</em>.`
                  : `Find it in <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener">Google Cloud Console → Credentials</a>,
                     under <em>Web client (auto created by Google Service)</em>, and add this site under
                     Authorised JavaScript origins while you're there.`}
            </p>
            ${googleClientId() ? "" : `
              <div class="form-grid">
                <div class="field full"><label>OAuth client id</label>
                  <input id="googleClientId" value="${escapeHtml(s.googleClientId || "")}" placeholder="1234567890-abc123.apps.googleusercontent.com">
                </div>
              </div>
              <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px">
                <button class="btn" id="saveClientId">Save client id</button>
              </div>`}
          </div>`
        : `
          <p class="settings-note">
            Connect your Google account to email invoices to clients directly from this site (no mail app needed).
            One-time setup: create a free OAuth Client ID in
            <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener">Google Cloud Console</a>
            (see the README for a 5-minute walkthrough), paste it below, then hit Connect.
            ${accountsMode() ? `<br><strong>Tip:</strong> sign in to your ClientFlow account and this step disappears — Gmail then uses that account.` : ""}
          </p>
          <div class="form-grid">
            <div class="field full"><label>Google OAuth Client ID</label>
              <input id="googleClientId" value="${escapeHtml(s.googleClientId)}" placeholder="1234567890-abc123.apps.googleusercontent.com">
            </div>
          </div>
          <div style="display:flex;gap:10px;align-items:center;margin-top:12px;flex-wrap:wrap">
            <button class="btn btn-primary" id="gmailConnect">${gmailReady() ? "Reconnect Gmail" : "Connect Gmail"}</button>
            ${gmailReady() ? `<button class="btn" id="gmailDisconnect">Disconnect</button>` : ""}
            <span class="settings-note" id="gmailStatus" style="margin:0">
              ${gmailReady() ? "✅ Connected — you can send invoices via Gmail" : "Not connected"}
            </span>
          </div>`}
      </div>

      <div class="card card-pad" style="max-width:720px;margin-top:20px">
        <div class="card-title">Data backup</div>
        <p class="settings-note" id="backupNote">
          Export a backup file any time — handy before big changes, or to move data between accounts.
        </p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn" id="exportData">⬇ Export backup (JSON)</button>
          <button class="btn" id="importData">⬆ Import backup</button>
          <input type="file" id="importFile" accept="application/json" class="hidden">
          <button class="btn btn-danger" id="clearData">Erase all data</button>
        </div>
      </div>`;

    renderCloudCard();
    renderUpdatesCard();
    renderApiCard();

    const settingsForm = $("#settingsForm", root);

    // Everything else in the app saves the moment you act, so these
    // fields do too — typing your business name and then clicking away
    // (or using a button in another card, which re-renders this one)
    // used to lose it silently.
    function commitSettings() {
      const data = Object.fromEntries(new FormData(settingsForm).entries());
      data.taxRate = Number(data.taxRate) || 0;
      data.nextInvoiceNumber = Number(data.nextInvoiceNumber) || 1;
      data.defaultDueDays = data.defaultDueDays === "" ? 14 : Number(data.defaultDueDays);
      // One deposit rule rather than two: a contract's percentage and an
      // invoice's quick-fill now read the same setting.
      const depType = data.depositType === "flat" ? "flat" : "percent";
      const depValue = Number(data.depositValue);
      const depOk = data.depositValue !== "" && Number.isFinite(depValue) && depValue >= 0;
      delete data.depositType; delete data.depositValue;
      data.deposit = { type: depType, value: !depOk ? 25 : depType === "percent" ? Math.min(100, depValue) : depValue };
      for (const [k, usual] of [["overtimeRate", 120], ["cancelDays", 7], ["cancelPercent", 25]]) {
        data[k] = data[k] === "" ? usual : Number(data[k]);
      }
      data.requireApprovalToSend = settingsForm.requireApprovalToSend.checked;
      data.nextContractNumber = Number(data.nextContractNumber) || 1;
      Object.assign(state.settings, data);
      // These live in their own cards but are saved together.
      const cidEl = $("#googleClientId", root);   // absent when Gmail rides on the signed-in account
      if (cidEl) state.settings.googleClientId = cidEl.value.trim();
      const calEl = $("#calendlyUrl", root);
      if (calEl) state.settings.calendlyUrl = calEl.value.trim();
      const apiEl = $("#apiBaseUrl", root);
      if (apiEl) state.settings.apiBaseUrl = apiEl.value.trim();
      save();
    }
    commitSettingsRef = commitSettings;   // so other cards can flush first

    let settingsSaveTimer;
    const savedNote = $("#settingsSaved", root);
    function queueSettingsSave() {
      clearTimeout(settingsSaveTimer);
      settingsSaveTimer = setTimeout(() => {
        commitSettings();
        if (savedNote) {
          savedNote.textContent = "Saved ✓";
          savedNote.classList.add("show");
          setTimeout(() => savedNote.classList.remove("show"), 1800);
        }
      }, 600);
    }
    settingsForm.addEventListener("input", queueSettingsSave);
    // Fields that live in another card are tied to the form with the
    // form= attribute, which carries their values but not their events.
    $$('[form="settingsForm"]', root).forEach(el => el.addEventListener("input", queueSettingsSave));

    settingsForm.addEventListener("submit", e => {
      e.preventDefault();
      clearTimeout(settingsSaveTimer);
      commitSettings();
      toast("Settings saved");
    });

    $("#saveCalendly", root).addEventListener("click", () => {
      commitSettingsRef?.();       // keep anything typed in the main form
      const raw = $("#calendlyUrl", root).value.trim();
      if (raw && !/^https:\/\/\S+\.\S+/.test(raw)) {
        toast("That doesn't look like a link — paste the full https:// address");
        return;
      }
      state.settings.calendlyUrl = raw;
      save();
      renderSettings(root);
      toast(raw ? "Calendly link saved 📅" : "Calendly link cleared");
    });
    $("#testCalendly", root)?.addEventListener("click", () => window.open(calendlyLink(), "_blank", "noopener"));

    $("#openPackages", root).addEventListener("click", () => {
      commitSettingsRef?.();
      openPackageManager();
    });
    $("#openTemplate", root).addEventListener("click", () => {
      commitSettingsRef?.();
      if (templateReady()) openTemplateEditor();
      else openTemplateSetup();
    });
    $("#setSignature", root).addEventListener("click", () => {
      commitSettingsRef?.();
      openSignatureModal({
        title: "Your signature",
        name: (state.settings.signature && state.settings.signature.name) || state.settings.ownerName || state.settings.businessName || "",
        onSign: sig => {
          state.settings.signature = sig;
          save(); closeModal(); renderSettings(root);
          toast("Signature saved ✍️");
        },
      });
    });
    $("#clearSignature", root)?.addEventListener("click", () => {
      state.settings.signature = null;
      save(); renderSettings(root); toast("Signature removed");
    });

    $("#showGcal", root)?.addEventListener("change", async e => {
      const on = e.target.checked;
      const status = $("#gcalStatus", root);
      if (!on) {
        state.settings.showGoogleCalendar = false;
        gcal = { monthKey: null, events: [], loading: false, error: "" };
        save();
        status.textContent = "";
        toast("Google Calendar hidden");
        return;
      }
      try {
        status.textContent = "Asking Google for read access…";
        await ensureGoogleScope(CALENDAR_SCOPE);
        state.settings.showGoogleCalendar = true;
        gcal = { monthKey: null, events: [], loading: false, error: "" };
        save();
        status.textContent = "✅ Connected — booked calls now show on your Calendar page";
        toast("Google Calendar connected 🗓");
      } catch (err) {
        console.warn(err);
        e.target.checked = false;
        state.settings.showGoogleCalendar = false;
        save();
        status.textContent = "⚠️ " + (err.message || "Could not connect");
      }
    });

    $("#logoImgInput", root).addEventListener("change", e => {
      commitSettingsRef?.();
      const file = e.target.files[0];
      if (!file) return;
      if (file.size > 400 * 1024) { toast("Logo image too large — keep it under 400 KB"); return; }
      const reader = new FileReader();
      reader.onload = () => {
        state.settings.logoImg = reader.result;
        save(); renderSettings(root); toast("Logo image saved");
      };
      reader.readAsDataURL(file);
    });
    $("#clearLogoImg", root)?.addEventListener("click", () => {
      state.settings.logoImg = "";
      save(); renderSettings(root); toast("Logo image removed");
    });

    $("#gmailConnect", root).addEventListener("click", async () => {
      commitSettingsRef?.();
      const cidEl = $("#googleClientId", root);   // absent when Gmail rides on the signed-in account
      if (cidEl) state.settings.googleClientId = cidEl.value.trim();
      save();
      const status = $("#gmailStatus", root);
      try {
        status.textContent = canUseAccountForGmail()
          ? "Asking Google for sending permission…"
          : "Opening Google sign-in…";
        await connectGmail();
        status.textContent = "✅ Connected — you can send invoices via Gmail";
        toast("Gmail ready 🎉");
        renderSettings(root);
      } catch (err) {
        status.textContent = "⚠️ " + err.message;
      }
    });
    $("#gmailDisconnect", root)?.addEventListener("click", () => {
      disconnectGmail({ forget: true });
      renderSettings(root);
      toast("Gmail disconnected");
    });
    $("#saveClientId", root)?.addEventListener("click", () => {
      commitSettingsRef?.();
      const raw = $("#googleClientId", root).value.trim();
      if (raw && !looksLikeClientId(raw)) {
        toast("That doesn't look like a real client id — copy the whole thing from Google");
        return;
      }
      state.settings.googleClientId = raw;
      save();
      renderSettings(root);
      toast(raw ? "Saved — Google should stop asking now" : "Client id cleared");
    });

    $("#exportData", root).addEventListener("click", async e => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        // Uploaded PDFs live outside `state`, so pull them in or the
        // backup would quietly lose them.
        const attachments = {};
        for (const inv of state.invoices) {
          if (!isUploaded(inv) || !inv.file?.id) continue;
          const rec = await loadAttachment(inv.file.id);
          if (rec) attachments[inv.file.id] = rec;
        }
        const payload = { ...state, attachments };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `djclientflow-backup-${todayISO()}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
        const n = Object.keys(attachments).length;
        toast(n ? `Backup downloaded (with ${n} uploaded file${n === 1 ? "" : "s"})` : "Backup downloaded");
      } catch (err) {
        console.error(err);
        toast("Export failed");
      } finally {
        btn.disabled = false;
      }
    });

    $("#importData", root).addEventListener("click", () => $("#importFile", root).click());
    $("#importFile", root).addEventListener("change", e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const data = JSON.parse(reader.result);
          if (!data.settings || !Array.isArray(data.clients)) throw new Error("Not a valid backup");
          if (!confirm("Importing will replace ALL current data. Continue?")) return;
          const keptLocal = {};
          LOCAL_ONLY_SETTINGS.forEach(k => { keptLocal[k] = state.settings[k]; });
          state = {
            settings: { ...defaultSettings(), ...data.settings, ...keptLocal },
            clients: data.clients || [],
            events: data.events || [],
            invoices: (data.invoices || []).map(migrateInvoice),
            contracts: data.contracts || [],
            packages: data.packages || [],
          };
          save(); render(); toast("Backup imported");

          // Put any uploaded files back where the app looks for them.
          const attachments = data.attachments || {};
          const ids = Object.keys(attachments);
          for (const fileId of ids) {
            await saveAttachment(fileId, attachments[fileId]);
          }
          if (ids.length) toast(`Restored ${ids.length} uploaded file${ids.length === 1 ? "" : "s"}`);
        } catch (err) {
          console.warn(err);
          toast("Import failed — that file isn't a valid backup");
        }
      };
      reader.readAsText(file);
    });

    $("#clearData", root).addEventListener("click", () => {
      const scope = cloud.user
        ? "This permanently erases ALL clients, gigs, invoices and contracts in your account, on every device."
        : "This permanently erases ALL clients, gigs, invoices and contracts in this browser.";
      if (!confirm(scope + " Are you sure?")) return;
      if (!confirm("Last chance — really erase everything?")) return;
      state = emptyState();
      save(); render(); toast("All data erased");
    });
  }

  function renderCloudCard() {
    const card = document.getElementById("cloudCard");
    if (!card) return;
    const cfg = state.settings.firebaseConfig;
    const configured = firebaseConfigured();
    const signedIn = !!cloud.user;
    const hosted = accountsMode();
    const lastSync = cloud.lastSyncedAt
      ? new Date(cloud.lastSyncedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
      : null;

    const statusLine = !configured
      ? `<span class="cloud-dot off"></span> Not set up — your data lives only in this browser`
      : signedIn
        ? `<span class="cloud-dot ${cloud.status === "live" ? "on" : "warn"}"></span> Signed in as <strong>${escapeHtml(cloud.user.email || "your account")}</strong>${lastSync ? ` · last synced ${lastSync}` : ""}`
        : cloud.status === "connecting"
          ? `<span class="cloud-dot warn"></span> Connecting…`
          : `<span class="cloud-dot warn"></span> Signed out — sign in to sync this device`;

    // In hosted mode the keys belong to the site owner, so end users
    // only ever see their account status.
    card.innerHTML = `
      <div class="card-title">☁️ Your account &amp; sync</div>
      <p class="settings-note">
        ${hosted
          ? `Your clients, gigs and invoices are stored in your own private account. Sign in on any laptop or phone and everything is there — changes sync between devices automatically, and the app keeps working offline.`
          : `Sign in with Google to store your data in your own Firebase project and reach it from any device. Setup takes about 15 minutes; the <a href="https://github.com/vermelR/Clientflow-Management-Program#cloud-sync-and-multi-user-setup" target="_blank" rel="noopener">README walks you through it</a>.`}
      </p>

      <div class="cloud-status-line">${statusLine}</div>
      ${cloud.error ? `<div class="cloud-error">⚠️ ${escapeHtml(cloud.error)}</div>` : ""}

      ${hosted ? "" : `
        <div class="field full" style="margin-top:14px">
          <label>Firebase config ${configured ? `<span class="ok-chip">✓ saved</span>` : ""}</label>
          <textarea id="firebaseCfg" rows="6" class="field-textarea" placeholder='Paste the whole block from the Firebase console, e.g.

const firebaseConfig = {
  apiKey: "AIza…",
  authDomain: "my-dj-app.firebaseapp.com",
  projectId: "my-dj-app",
  appId: "1:123…:web:abc…"
};'>${cfg ? escapeHtml(JSON.stringify(cfg, null, 2)) : ""}</textarea>
        </div>`}

      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:12px">
        ${hosted ? "" : `<button class="btn" id="saveFirebaseCfg">Save config</button>`}
        ${configured && !signedIn ? `<button class="btn btn-primary" id="cloudSignIn">Sign in${hosted ? "" : " with Google"}</button>` : ""}
        ${signedIn ? `<button class="btn" id="cloudSyncNow">Sync now</button>` : ""}
        ${signedIn ? `<button class="btn" id="cloudSignOut">Sign out</button>` : ""}
      </div>`;

    if (hosted && configured && !signedIn) {
      $("#cloudSignIn", card)?.addEventListener("click", () => {
        localStorage.removeItem(GUEST_KEY);
        authMode = "signin";
        showAuthScreen();
      });
    }

    $("#saveFirebaseCfg", card)?.addEventListener("click", () => {
      const text = $("#firebaseCfg", card).value.trim();
      if (!text) {
        state.settings.firebaseConfig = null;
        save(); setCloudStatus("off"); toast("Cloud config cleared");
        return;
      }
      const parsed = parseFirebaseConfig(text);
      if (!parsed) {
        toast("Couldn't read that — paste the whole firebaseConfig block");
        return;
      }
      state.settings.firebaseConfig = parsed;
      save();
      toast("Config saved — now sign in with Google");
      initCloud();
    });
    $("#cloudSignIn", card)?.addEventListener("click", cloudSignIn);
    $("#cloudSignOut", card)?.addEventListener("click", cloudSignOut);
    $("#cloudSyncNow", card)?.addEventListener("click", async () => {
      await pushCloud();
      toast("Synced ☁️");
    });
  }

  /* ================= SAMPLE DATA ================= */

  function loadSampleData() {
    const t = new Date();
    const iso = (offsetDays) => {
      const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() + offsetDays);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };

    const c1 = { id: uid(), name: "Sarah Johnson", email: "sarah.j@example.com", phone: "(555) 201-8834", company: "", source: "Instagram", notes: "Getting married! Loves 90s R&B and Motown. Do-not-play: Chicken Dance.", createdAt: iso(-60) };
    const c2 = { id: uid(), name: "Marcus Lee", email: "marcus@brightpath.example.com", phone: "(555) 448-2210", company: "BrightPath Marketing", source: "Referral from past client", notes: "Corporate contact — books quarterly staff parties.", createdAt: iso(-40) };
    const c3 = { id: uid(), name: "Priya Singh", email: "priya.s@example.com", phone: "(555) 917-6642", company: "", source: "Google search", notes: "Multi-day wedding: Mehndi, Sangeet, Baraat, Ceremony, Reception. Big production!", createdAt: iso(-15) };
    state.clients.push(c1, c2, c3);

    const e1 = { id: uid(), clientId: c1.id, title: "Johnson Wedding Reception", type: "Wedding", date: iso(18), startTime: "17:00", endTime: "23:00", venue: "The Grand Ballroom", address: "220 Harbor View Dr", guestCount: "140", fee: 1800, status: "booked", needs: "Ceremony audio + reception. Uplighting (blush). First dance: 'At Last'. MC for toasts and cake cutting.", notes: "Load in 3pm via service elevator. Coordinator: Dana (555) 300-1123." };
    const e2 = { id: uid(), clientId: c2.id, title: "BrightPath Summer Party", type: "Corporate", date: iso(32), startTime: "18:30", endTime: "22:30", venue: "Rooftop at The Meridian", address: "88 5th Ave", guestCount: "75", fee: 1200, status: "booked", needs: "Open-format set, clean edits only. Wireless mic for CEO welcome speech.", notes: "" };
    const e3 = { id: uid(), clientId: c3.id, title: "Singh Wedding — Sangeet", type: "Sangeet", date: iso(9), startTime: "16:00", endTime: "23:00", venue: "Casa Bella Events", address: "412 Sunset Blvd", guestCount: "350", fee: 1600, status: "inquiry", needs: "Full sound package, LED dandiya sticks, bilingual MC.", notes: "Waiting on signed contract & deposit. Part of multi-day booking." };
    const e4 = { id: uid(), clientId: c1.id, title: "Johnson Engagement Party", type: "Private Party", date: iso(-45), startTime: "19:00", endTime: "23:00", venue: "Private residence", address: "", guestCount: "50", fee: 600, status: "completed", needs: "", notes: "Went great — led to wedding booking." };
    state.events.push(e1, e2, e3, e4);

    const p = state.settings.invoicePrefix;
    let n = state.settings.nextInvoiceNumber;
    const num = () => p + String(n++).padStart(3, "0");

    state.invoices.push(
      {
        id: uid(), number: num(), clientId: c1.id, eventId: e4.id, status: "paid",
        issueDate: iso(-44), dueDate: iso(-30), paidDate: iso(-38),
        groups: [{ name: "Engagement Party", items: [{ name: "DJ services — 4 hours", qty: 1, price: 600, comp: false, details: [] }] }],
        discounts: [], hotelEnabled: false, hotelText: "",
        taxRate: 0, notes: "Thank you!",
        payments: [
          { id: uid(), date: iso(-52), amount: 200, method: "Venmo", note: "Deposit" },
          { id: uid(), date: iso(-38), amount: 400, method: "Zelle", note: "Final balance" },
        ],
      },
      {
        id: uid(), number: num(), clientId: c1.id, eventId: e1.id, status: "sent",
        issueDate: iso(-10), dueDate: iso(4),
        groups: [{
          name: "Wedding Reception",
          items: [
            { name: "Wedding DJ package — ceremony + reception (6 hours)", qty: 1, price: 1500, comp: false, details: [
              { name: "RCF 945", qty: 2 }, { name: "Wireless Microphone", qty: 2 }, { name: "Facade", qty: 1 },
            ] },
            { name: "Uplighting package (8 fixtures)", qty: 1, price: 300, comp: false, details: [] },
            { name: "Cocktail hour speaker", qty: 1, price: 0, comp: true, details: [] },
          ],
        }],
        discounts: [], hotelEnabled: false, hotelText: "",
        taxRate: 0, notes: "50% deposit received. Balance due before event date.",
        payments: [{ id: uid(), date: iso(-9), amount: 900, method: "Zelle", note: "50% deposit" }],
      },
      {
        id: uid(), number: num(), clientId: c3.id, eventId: e3.id, status: "draft",
        issueDate: iso(0), dueDate: iso(14),
        groups: [
          {
            name: "Sangeet (350 People)",
            items: [{ name: "Sound Package", qty: 1, price: 1600, comp: false, details: [
              { name: "RCF 945", qty: 2 }, { name: "RCF SUB 708", qty: 2 },
              { name: "Wireless Microphone", qty: 2 }, { name: "Facade", qty: 1 },
            ] }, { name: "LED Dandiya Sticks", qty: 1, price: 0, comp: true, details: [] }],
          },
          {
            name: "Travel + Labor",
            items: [{ name: "Travel + Labor", qty: 1, price: 500, comp: false, details: [] }],
          },
        ],
        discounts: [{ name: "Multiple Day", amount: 350 }],
        hotelEnabled: true, hotelText: state.settings.hotelText,
        taxRate: 0, notes: state.settings.paymentInstructions, payments: [],
      },
    );
    state.settings.nextInvoiceNumber = n;

    save(); render();
    toast("Sample data loaded — explore away! 🎉");
  }

  /* ================= REMINDERS =================
     A discreet panel: what's coming up soon, closest first, and where
     the money stands on each one. */

  const REMINDER_WINDOW_DAYS = 30;

  // Money owed across every invoice attached to a gig.
  function gigPaymentSummary(ev) {
    const invs = state.invoices.filter(i => i.eventId === ev.id);
    if (!invs.length) return { kind: "none", label: "Not invoiced" };

    const total = invs.reduce((s, i) => s + invTotal(i), 0);
    const paid = invs.reduce((s, i) => s + invPaid(i), 0);
    const balance = Math.round((total - paid) * 100) / 100;
    const overdue = invs.some(i => invStatus(i) === "overdue");

    if (balance <= 0 && paid > 0) return { kind: "paid", label: "Paid" };
    if (paid > 0) return { kind: overdue ? "overdue" : "partial", label: `${money(balance)} left`, balance };
    return { kind: overdue ? "overdue" : "unpaid", label: `${money(balance)} due`, balance };
  }

  function relativeDay(iso) {
    const days = Math.round((parseISO(iso) - parseISO(todayISO())) / 86400000);
    if (days === 0) return "Today";
    if (days === 1) return "Tomorrow";
    if (days < 7) return `In ${days} days`;
    if (days < 14) return "Next week";
    return `In ${Math.round(days / 7)} weeks`;
  }

  function upcomingReminders() {
    const today = todayISO();
    const end = addDaysISO(today, REMINDER_WINDOW_DAYS);
    return state.events
      .filter(e => !e.dateTbd && eventEnd(e) >= today && e.date <= end && e.status !== "cancelled")
      .sort((a, b) => a.date.localeCompare(b.date) || (a.startTime || "").localeCompare(b.startTime || ""))
      .map(e => ({ ev: e, pay: gigPaymentSummary(e) }));
  }

  function overdueReminders() {
    return state.invoices
      .filter(i => invStatus(i) === "overdue")
      .sort((a, b) => (a.dueDate || "").localeCompare(b.dueDate || ""));
  }

  // Contracts sitting out for signature belong here too — chasing one
  // is exactly the kind of thing that otherwise gets forgotten.
  function unsignedContracts() {
    return (state.contracts || [])
      .filter(ct => contractStatus(ct) === "sent")
      .sort((a, b) => (a.sentAt || "").localeCompare(b.sentAt || ""));
  }

  function remindersNeedingAction() {
    return upcomingReminders().filter(r => r.pay.kind !== "paid").length
      + overdueReminders().length + unsignedContracts().length;
  }

  function refreshRemindersBadge() {
    const badge = document.getElementById("remindersCount");
    if (!badge) return;
    const n = remindersNeedingAction();
    badge.textContent = n;
    badge.classList.toggle("hidden", n === 0);
  }

  // "today", "3 days ago" — for things that happened at a moment
  // rather than on a date.
  function relativeStamp(iso) {
    const then = new Date(iso);
    if (isNaN(then)) return "";
    const days = Math.floor((Date.now() - then.getTime()) / 86400000);
    if (days <= 0) return "today";
    if (days === 1) return "yesterday";
    return `${days} days ago`;
  }

  function renderReminders() {
    const panel = document.getElementById("remindersPanel");
    if (!panel) return;
    const list = upcomingReminders();
    const overdue = overdueReminders();
    const unsigned = unsignedContracts();
    const owed = list.reduce((s, r) => s + (r.pay.balance || 0), 0);

    panel.innerHTML = `
      <div class="rem-head">
        <div>
          <div class="rem-title">Reminders</div>
          <div class="rem-sub">Next ${REMINDER_WINDOW_DAYS} days${owed > 0 ? ` · ${money(owed)} outstanding` : ""}</div>
        </div>
        <button class="rem-close" id="remClose" aria-label="Close">&times;</button>
      </div>

      ${overdue.length ? `
        <div class="rem-section">
          <div class="rem-section-title">⚠️ Overdue invoices</div>
          ${overdue.map(i => `
            <button class="rem-row overdue" data-rem-invoice="${i.id}">
              <div class="rem-row-main">
                <div class="rem-row-title">${escapeHtml(i.number)} · ${escapeHtml(clientName(i.clientId))}</div>
                <div class="rem-row-meta">Due ${fmtDate(i.dueDate)}</div>
              </div>
              <span class="rem-chip overdue">${money(invBalance(i))}</span>
            </button>`).join("")}
        </div>` : ""}

      ${unsigned.length ? `
        <div class="rem-section">
          <div class="rem-section-title">✍️ Waiting to be signed</div>
          ${unsigned.map(ct => `
            <button class="rem-row" data-rem-contract="${ct.id}">
              <div class="rem-row-main">
                <div class="rem-row-title">${escapeHtml(ct.number || "Contract")} · ${escapeHtml(clientName(ct.clientId))}</div>
                <div class="rem-row-meta">${ct.sentAt ? "Sent " + escapeHtml(relativeStamp(ct.sentAt)) : "Not sent yet"}</div>
              </div>
              <span class="rem-chip unpaid">Unsigned</span>
            </button>`).join("")}
        </div>` : ""}

      <div class="rem-section">
        <div class="rem-section-title">Upcoming gigs</div>
        ${list.length ? list.map(({ ev, pay }) => `
          <button class="rem-row" data-rem-event="${ev.id}">
            <div class="rem-when">
              <div class="rem-when-day">${parseISO(ev.date).toLocaleDateString("en-US", { day: "numeric" })}</div>
              <div class="rem-when-mon">${parseISO(ev.date).toLocaleDateString("en-US", { month: "short" })}</div>
            </div>
            <div class="rem-row-main">
              <div class="rem-row-title">${escapeHtml(ev.title)}</div>
              <div class="rem-row-meta">${relativeDay(ev.date)}${ev.startTime ? " · " + fmtTime(ev.startTime) : ""} · ${escapeHtml(clientName(ev.clientId))}</div>
            </div>
            <span class="rem-chip ${pay.kind}">${pay.label}</span>
          </button>`).join("")
        : `<div class="rem-empty">Nothing booked in the next ${REMINDER_WINDOW_DAYS} days.</div>`}
      </div>`;

    $("#remClose", panel).addEventListener("click", closeReminders);
    $$("[data-rem-event]", panel).forEach(el => el.addEventListener("click", () => {
      closeReminders();
      openEventDetail(el.dataset.remEvent);
    }));
    $$("[data-rem-invoice]", panel).forEach(el => el.addEventListener("click", () => {
      closeReminders();
      openInvoiceDetail(el.dataset.remInvoice);
    }));
    $$("[data-rem-contract]", panel).forEach(el => el.addEventListener("click", () => {
      closeReminders();
      openContractDetail(el.dataset.remContract);
    }));
  }

  function openReminders() {
    renderReminders();
    $("#remindersPanel").classList.add("open");
    $("#remindersBackdrop").classList.add("show");
    $("#remindersBtn").setAttribute("aria-expanded", "true");
  }

  function closeReminders() {
    $("#remindersPanel").classList.remove("open");
    $("#remindersBackdrop").classList.remove("show");
    $("#remindersBtn").setAttribute("aria-expanded", "false");
  }

  function remindersOpen() {
    return $("#remindersPanel").classList.contains("open");
  }

  $("#remindersBtn").addEventListener("click", () => remindersOpen() ? closeReminders() : openReminders());
  $("#remindersBackdrop").addEventListener("click", closeReminders);

  /* ================= WHAT'S NEW (release notes) =================
     Entries live in updates.json next to the app, so publishing an
     update is a file edit and a deploy — every user then sees it. */

  const SEEN_UPDATE_KEY = "djclientflow.lastSeenUpdate";
  let updatesCache = null;   // null = not loaded yet, array once fetched

  async function fetchUpdates() {
    if (updatesCache) return updatesCache;
    // fetch() can't read file:// URLs, so don't try when the page was
    // opened straight from disk — there is nothing to publish locally.
    if (!location.protocol.startsWith("http")) {
      updatesCache = [];
      return updatesCache;
    }
    try {
      // The service worker is network-first, so this picks up a fresh
      // deploy immediately and falls back to the cached copy offline.
      const res = await fetch("updates.json", { cache: "no-cache" });
      if (!res.ok) throw new Error(`updates.json returned ${res.status}`);
      const data = await res.json();
      updatesCache = Array.isArray(data) ? data : (data.updates || []);
    } catch (e) {
      console.warn("Could not load updates.json", e);
      updatesCache = [];
    }
    return updatesCache;
  }

  const updateKey = u => String(u.version || u.date || u.title || "");

  async function refreshUpdatesBadge() {
    const list = await fetchUpdates();
    const dot = document.getElementById("updatesDot");
    if (!dot) return;
    const newest = list.length ? updateKey(list[0]) : "";
    const unseen = newest && localStorage.getItem(SEEN_UPDATE_KEY) !== newest;
    dot.classList.toggle("hidden", !unseen);
  }

  function markUpdatesSeen() {
    if (updatesCache?.length) {
      localStorage.setItem(SEEN_UPDATE_KEY, updateKey(updatesCache[0]));
    }
    document.getElementById("updatesDot")?.classList.add("hidden");
  }

  function updateDateLabel(u) {
    if (!u.date) return "";
    const pretty = fmtDate(u.date);
    return pretty === "—" ? u.date : pretty;
  }

  function updateEntryHtml(u) {
    return `
      <li class="update-entry">
        <div class="update-head">
          ${u.version ? `<span class="update-version">${escapeHtml(u.version)}</span>` : ""}
          ${u.title ? `<span class="update-title">${escapeHtml(u.title)}</span>` : ""}
          ${u.date ? `<span class="update-date">${escapeHtml(updateDateLabel(u))}</span>` : ""}
        </div>
        ${Array.isArray(u.notes) && u.notes.length
          ? `<ul class="update-notes">${u.notes.map(n => `<li>${escapeHtml(typeof n === "string" ? n : n.text || "")}</li>`).join("")}</ul>`
          : ""}
      </li>`;
  }

  /* The card stays one line tall however many releases pile up — the
     list itself opens in a dialog and scrolls inside it, so Settings
     doesn't grow every time something ships. */
  async function renderUpdatesCard() {
    const card = document.getElementById("updatesCard");
    if (!card) return;
    const list = await fetchUpdates();
    if (!document.getElementById("updatesCard")) return;   // navigated away

    const newest = list[0];
    const unread = !!(newest && localStorage.getItem(SEEN_UPDATE_KEY) !== updateKey(newest));

    card.innerHTML = `
      <div class="card-title">🆕 What's new${unread ? ` <span class="new-chip">New</span>` : ""}</div>
      ${list.length ? `
        <p class="settings-note">
          Latest: <strong>${escapeHtml(newest.title || "Update")}</strong>${newest.date ? ` · ${escapeHtml(updateDateLabel(newest))}` : ""}
        </p>
        <button class="btn" id="openUpdates">📋 Click here for the update list (${list.length})</button>`
      : `<p class="settings-note" style="margin:0">
           No updates posted yet. New features and fixes will show up here.
         </p>`}`;

    $("#openUpdates", card)?.addEventListener("click", openUpdatesModal);
  }

  function openUpdatesModal() {
    const list = updatesCache || [];
    openModal(modalShell("What's new", `
      <p class="settings-note">Everything that's changed in ${escapeHtml(appInfo().productName)}, newest first.</p>
      <div class="updates-scroll">
        <ol class="update-list">${list.map(updateEntryHtml).join("")}</ol>
      </div>
      <div class="modal-actions">
        <button class="btn btn-primary" id="updatesDone">Done</button>
      </div>`), true);

    // Opening the list is what counts as having read it. The card
    // behind the dialog is refreshed now, so the "New" chip is gone
    // whichever way the dialog is closed.
    markUpdatesSeen();
    if (currentView === "settings") renderUpdatesCard();
    $("#updatesDone").addEventListener("click", closeModal);
  }

  /* ================= CALENDLY (send the client a booking link) =========
     The client chooses their own time, so the app's job is to get a
     personalised link to them. Whatever they book lands in the DJ's
     Google Calendar (Calendly writes it there), which the Calendar
     page then reads back — see the Google Calendar section below. */

  function calendlyLink() { return (state.settings.calendlyUrl || "").trim(); }

  // Calendly reads these query params to prefill its booking form, so
  // the client doesn't retype details we already have.
  function calendlyPrefillUrl(base, { name, email, note } = {}) {
    let url;
    try { url = new URL(base); } catch { return base; }
    if (name) url.searchParams.set("name", name);
    if (email) url.searchParams.set("email", email);
    if (note) url.searchParams.set("a1", note);
    return url.toString();
  }

  function bookingContext({ clientId, eventId } = {}) {
    const c = clientById(clientId);
    const ev = eventId ? eventById(eventId) : null;
    const note = ev
      ? `${ev.title} — ${fmtGigDates(ev)}${ev.venue ? " @ " + ev.venue : ""}`
      : c ? `Client: ${c.name}` : "";
    return { c, ev, url: calendlyPrefillUrl(calendlyLink(), { name: c?.name, email: c?.email, note }) };
  }

  function bookingEmailSubject(ev) {
    const s = state.settings;
    return ev ? `Let's set up a call about ${ev.title}` : `Let's set up a call — ${s.businessName}`;
  }

  function bookingEmailText(c, ev, url) {
    const s = state.settings;
    return [
      `Hi ${c ? c.name.split(" ")[0] : "there"},`,
      ``,
      ev
        ? `Looking forward to ${ev.title}! Let's find a time to talk through the details.`
        : `Let's find a time to talk.`,
      ``,
      `Pick whichever slot suits you best here:`,
      url,
      ``,
      `Talk soon,`,
      s.ownerName || s.businessName,
      s.phone || "",
    ].filter(l => l !== undefined).join("\n");
  }

  function bookingEmailHtml(c, ev, url) {
    const s = state.settings;
    return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#222;">
      <div style="max-width:560px;margin:0 auto;background:#fff;padding:28px 32px;">
        <div style="font-size:13px;color:#888;letter-spacing:1px;">${escapeHtml(s.businessName)}</div>
        <p style="font-size:15px;line-height:1.6;">Hi ${escapeHtml(c ? c.name.split(" ")[0] : "there")},</p>
        <p style="font-size:15px;line-height:1.6;">
          ${ev ? `Looking forward to <strong>${escapeHtml(ev.title)}</strong>! Let's find a time to talk through the details.`
               : "Let's find a time to talk."}
        </p>
        <p style="font-size:15px;line-height:1.6;">Pick whichever slot suits you best:</p>
        <p style="margin:22px 0;">
          <a href="${escapeHtml(url)}" style="background:#7c5cff;color:#fff;text-decoration:none;font-weight:bold;padding:13px 26px;border-radius:8px;display:inline-block;font-size:15px;">Choose a time</a>
        </p>
        <p style="font-size:12.5px;color:#777;line-height:1.6;">Or paste this into your browser:<br>
          <a href="${escapeHtml(url)}" style="color:#7c5cff;">${escapeHtml(url)}</a>
        </p>
        <p style="font-size:14px;line-height:1.7;color:#444;margin-top:26px;">
          Talk soon,<br><strong>${escapeHtml(s.ownerName || s.businessName)}</strong><br>${escapeHtml(s.phone || "")}
        </p>
      </div>
    </body></html>`;
  }

  function openBookingLinkModal({ clientId, eventId } = {}) {
    if (!calendlyLink()) {
      toast("Add your Calendly link in Settings first");
      closeModal();
      go("settings");
      return;
    }
    const { c, ev, url } = bookingContext({ clientId, eventId });
    const gmailPossible = !!(c?.email && (canUseAccountForGmail() || state.settings.googleClientId));

    openModal(modalShell("Send a booking link", `
      <p class="settings-note">
        ${c ? escapeHtml(c.name) : "Your client"} picks the time that works for them.
        Their name${c?.email ? " and email are" : " is"} already filled in on the booking page,
        and whatever they choose lands on your calendar.
      </p>

      <div class="field full">
        <label>Their booking link</label>
        <input id="bookingUrl" readonly value="${escapeHtml(url)}">
      </div>

      <div class="booking-actions">
        <button class="btn" id="copyBookingLink">🔗 Copy link</button>
        ${c?.email ? `<button class="btn" id="mailBookingLink">✉️ Email (mail app)</button>` : ""}
        ${gmailPossible ? `<button class="btn btn-primary" id="gmailBookingLink">📨 Send via Gmail</button>` : ""}
        <button class="btn" id="previewBookingLink">👁 Preview page</button>
      </div>
      ${!c?.email ? `<div class="gmail-hint">This client has no email on file — copy the link and text it to them, or add an email address first.</div>` : ""}`));

    $("#copyBookingLink").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(url);
        toast("Booking link copied 🔗");
      } catch {
        // Clipboard permission denied: select it so it can be copied by hand.
        const input = $("#bookingUrl");
        input.focus();
        input.select();
        toast("Press Ctrl/Cmd+C to copy");
      }
    });

    $("#previewBookingLink").addEventListener("click", () => window.open(url, "_blank", "noopener"));

    $("#mailBookingLink")?.addEventListener("click", () => {
      const href = `mailto:${encodeURIComponent(c.email)}?subject=${encodeURIComponent(bookingEmailSubject(ev))}&body=${encodeURIComponent(bookingEmailText(c, ev, url))}`;
      window.location.href = href;
      toast("Opening your mail app…");
    });

    $("#gmailBookingLink")?.addEventListener("click", async () => {
      const btn = $("#gmailBookingLink");
      btn.disabled = true;
      try {
        if (!hasGoogleScope(GMAIL_SCOPE)) { toast("Connecting to Gmail…"); await ensureGoogleScope(GMAIL_SCOPE); }
        toast("Sending…");
        try {
          await gmailSend(c.email, bookingEmailSubject(ev), bookingEmailHtml(c, ev, url));
        } catch (err) {
          if (!err?.expired) throw err;
          await ensureGoogleScope(GMAIL_SCOPE);
          await gmailSend(c.email, bookingEmailSubject(ev), bookingEmailHtml(c, ev, url));
        }
        closeModal();
        toast(`Booking link sent to ${c.email} 📅`);
      } catch (err) {
        console.warn(err);
        btn.disabled = false;
        toast(err.message || "Could not send — try the mail app instead");
      }
    });
  }

  /* ================= GOOGLE CALENDAR (booked calls, read-only) ========
     Calendly writes confirmed bookings into the Google Calendar of the
     account it's connected to. Reading that calendar back is how a time
     the client chose on their own shows up here — no server needed. */

  const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";

  let gcal = { monthKey: null, events: [], loading: false, error: "" };

  function googleCalendarOn() {
    return !!state.settings.showGoogleCalendar && canUseAccountForGmail();
  }

  async function fetchGoogleEvents(y, m, { interactive = false } = {}) {
    await ensureGoogleScope(CALENDAR_SCOPE, { interactive });
    const timeMin = new Date(y, m, 1).toISOString();
    const timeMax = new Date(y, m + 1, 1).toISOString();
    const params = new URLSearchParams({
      timeMin, timeMax, singleEvents: "true", orderBy: "startTime", maxResults: "250",
    });
    const run = () => fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
      headers: { Authorization: `Bearer ${gmailToken.token}` },
    });

    let res = await run();
    if (res.status === 401) {
      // Token aged out mid-session: renew silently and try once more.
      const first = await googleApiError(res, "Google Calendar");
      if (first.expired) {
        await ensureGoogleScope(CALENDAR_SCOPE, { interactive });
        res = await run();
      }
    }
    if (!res.ok) throw await googleApiError(res, "Google Calendar");
    const data = await res.json();
    return (data.items || [])
      .filter(it => it.status !== "cancelled")
      .map(it => {
        const startRaw = it.start?.dateTime || it.start?.date || "";
        const allDay = !it.start?.dateTime;
        const d = startRaw ? new Date(startRaw) : null;
        return {
          id: it.id,
          title: it.summary || "(busy)",
          date: d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "",
          startTime: allDay || !d ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
          allDay,
          link: it.htmlLink || "",
          location: it.location || "",
          description: it.description || "",
          attendees: (it.attendees || []).map(a => a.email).filter(Boolean),
          // Calendly stamps its bookings, which lets us flag them.
          fromCalendly: /calendly/i.test(`${it.description || ""} ${it.location || ""} ${it.source?.url || ""}`),
        };
      })
      .filter(e => e.date);
  }

  async function loadGoogleMonth(y, m, rerender, { interactive = false } = {}) {
    const key = `${y}-${m}`;
    if (gcal.loading) return;
    gcal = { ...gcal, monthKey: key, loading: true, error: "", needsClick: false };
    rerender();
    try {
      const events = await fetchGoogleEvents(y, m, { interactive });
      gcal = { monthKey: key, events, loading: false, error: "", needsClick: false };
    } catch (e) {
      console.warn("Google Calendar load failed", e);
      gcal = {
        monthKey: key, events: [], loading: false,
        error: e.message || "Could not load Google Calendar",
        // A popup nobody clicked for is blocked by the browser, so ask
        // for the click instead of firing one on page load.
        needsClick: !!e.needsClick,
      };
    }
    rerender();
  }

  /* ================= SAVED PACKAGES =================
     The same few line items go out on most invoices — a sound package
     with its speakers and microphones listed underneath, a lighting
     package, an uplighting count. They're kept here once, with their
     included items and usual price, and dropped into an invoice in one
     click instead of being typed again. */

  const PACKAGE_LIMIT = 200;

  function packages() { return state.packages || (state.packages = []); }
  function packageById(id) { return packages().find(p => p.id === id); }

  function packageTotal(pkg) {
    return (Number(pkg.price) || 0) * (Number(pkg.qty) || 1);
  }

  // Priced, included free, or still to be priced. Older packages carry no
  // status: a blank price is undecided, $0 is an included extra.
  function packageStatus(pkg) {
    const blank = pkg.price === "" || pkg.price == null;
    if (pkg.pricingStatus === "included" || pkg.isIncluded) return "included";
    if (pkg.pricingStatus === "tbd" || blank) return "tbd";
    return Number(pkg.price) === 0 && pkg.pricingStatus === undefined ? "included" : "set";
  }
  function packagePriceLabel(pkg) {
    return { included: "Included", tbd: "Price TBD", set: money(packageTotal(pkg)) }[packageStatus(pkg)];
  }

  function packageSummary(pkg) {
    const d = (pkg.details || []).filter(x => (x.name || "").trim());
    if (!d.length) return "No included items";
    return d.map(x => `${x.name}${Number(x.qty) > 1 ? ` ×${x.qty}` : ""}`).join(", ");
  }

  // An invoice line built from a package — a copy, so editing the line
  // later never reaches back into the library.
  function packageToItem(pkg) {
    return {
      name: pkg.name || "",
      qty: Number(pkg.qty) || 1,
      price: pkg.price === "" || pkg.price == null ? "" : Number(pkg.price) || 0,
      comp: packageStatus(pkg) === "included",
      details: (pkg.details || [])
        .filter(d => (d.name || "").trim())
        .map(d => ({ name: d.name, qty: Number(d.qty) || 1 })),
    };
  }

  function saveItemAsPackage(item, name) {
    const pkg = {
      id: uid(),
      name: (name || item.name || "Package").trim(),
      qty: Number(item.qty) || 1,
      price: Number(item.price) || 0,
      details: (item.details || [])
        .filter(d => (d.name || "").trim())
        .map(d => ({ name: d.name.trim(), qty: Number(d.qty) || 1 })),
      createdAt: todayISO(),
    };
    packages().unshift(pkg);
    if (packages().length > PACKAGE_LIMIT) packages().length = PACKAGE_LIMIT;
    save();
    return pkg;
  }

  /* ---------- Picking one for an invoice ---------- */

  // onPick receives the item to add. The dialog stays open so several
  // packages can go on in a row.
  function openPackagePicker(onPick, onDone) {
    const list = packages();

    function body() {
      return `
        <p class="settings-note">
          Click a package to drop it onto this section — included items and price come with it.
          You can change anything afterwards; the saved copy isn't touched.
        </p>
        ${list.length ? `
          <div class="pkg-list">
            ${list.map(p => `
              <button type="button" class="pkg-card" data-pick="${p.id}">
                <span class="pkg-main">
                  <span class="pkg-name">${escapeHtml(p.name || "Untitled package")}</span>
                  <span class="pkg-detail">${escapeHtml(packageSummary(p))}</span>
                </span>
                <span class="pkg-price">${(p.price === "" || p.price == null) ? "—" : money(packageTotal(p))}</span>
              </button>`).join("")}
          </div>`
        : `<div class="notes-box">
             No packages saved yet. Build one here, or save any line you've already typed
             on an invoice with the 💾 button next to it.
           </div>`}
        <div class="modal-actions" style="flex-wrap:wrap">
          <button type="button" class="btn" id="pkgManage">⚙️ Manage packages</button>
          <button type="button" class="btn btn-primary" id="pkgDone">Done</button>
        </div>`;
    }

    function mount() {
      openModal(modalShell("My packages", body()), true);
      $$("[data-pick]").forEach(btn => btn.addEventListener("click", () => {
        const pkg = packageById(btn.dataset.pick);
        if (!pkg) return;
        onPick(packageToItem(pkg));
        btn.classList.add("picked");
        toast(`${pkg.name} added`);
      }));
      $("#pkgManage").addEventListener("click", () => openPackageManager(() => openPackagePicker(onPick, onDone)));
      $("#pkgDone").addEventListener("click", () => (onDone ? onDone() : closeModal()));
    }

    mount();
  }

  /* ---------- Managing the library ---------- */

  function openPackageManager(onDone) {
    function body() {
      const list = packages();
      return `
        <p class="settings-note">
          Your usual line items, ready to drop onto an invoice. Each one carries its included
          items and its normal price.
        </p>
        ${list.length ? `
          <div class="pkg-list">
            ${list.map(p => `
              <div class="pkg-card static">
                <span class="pkg-main">
                  <span class="pkg-name">${escapeHtml(p.name || "Untitled package")}</span>
                  <span class="pkg-detail">${escapeHtml(packageSummary(p))}</span>
                </span>
                <span class="pkg-price">${packagePriceLabel(p)}</span>
                <span class="pkg-actions">
                  <button type="button" class="btn btn-sm" data-pkg-edit="${p.id}">Edit</button>
                  <button type="button" class="remove-line" data-pkg-del="${p.id}" title="Delete">✕</button>
                </span>
              </div>`).join("")}
          </div>`
        : `<div class="notes-box">Nothing saved yet.</div>`}
        <div class="modal-actions">
          <button type="button" class="btn" id="pkgBack">${onDone ? "← Back" : "Close"}</button>
          <button type="button" class="btn btn-primary" id="pkgNew">+ New package</button>
        </div>`;
    }

    function mount() {
      openModal(modalShell("Manage packages", body()), true);
      $("#pkgBack").addEventListener("click", () => (onDone ? onDone() : closeModal()));
      $("#pkgNew").addEventListener("click", () => openPackageForm(null, mount));
      $$("[data-pkg-edit]").forEach(b => b.addEventListener("click", () => openPackageForm(b.dataset.pkgEdit, mount)));
      $$("[data-pkg-del]").forEach(b => b.addEventListener("click", () => {
        const pkg = packageById(b.dataset.pkgDel);
        if (!pkg || !confirm(`Delete "${pkg.name}"? Invoices already using it keep their lines.`)) return;
        state.packages = packages().filter(p => p.id !== pkg.id);
        save();
        mount();
        toast("Package deleted");
      }));
    }

    mount();
  }

  function openPackageForm(id, onDone) {
    const pkg = id ? packageById(id) : null;
    const details = pkg ? JSON.parse(JSON.stringify(pkg.details || [])) : [];
    if (!details.length) details.push({ name: "", qty: 1 });

    openModal(modalShell(pkg ? "Edit package" : "New package", `
      <form id="pkgForm">
        <div class="form-grid">
          <div class="field full"><label>Package name *</label>
            <input name="name" required value="${escapeHtml(pkg ? pkg.name : "")}" placeholder="e.g. Basic Sound Package">
          </div>
          <div class="field"><label>Pricing</label>
            <select name="pricingStatus">
              ${[["set", "Has a price"], ["included", "Included free with a package"], ["tbd", "Price to be decided"]].map(([v, label]) =>
                `<option value="${v}" ${(pkg ? packageStatus(pkg) : "set") === v ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Usual price</label>
            <input name="price" type="number" min="0" step="0.01" value="${escapeHtml(pkg && pkg.price !== "" ? pkg.price : "")}" placeholder="0.00">
          </div>
          <div class="field"><label>Default quantity</label>
            <input name="qty" type="number" min="0" step="0.5" value="${escapeHtml(pkg ? (pkg.qty || 1) : 1)}">
          </div>
        </div>

        <div class="section-label">Included items
          <span class="section-hint">These print under the package on the invoice, without a price of their own — RCF 945 ×2, Wireless Microphone ×2, and so on.</span>
        </div>
        <div id="pkgDetails"></div>
        <button type="button" class="btn btn-sm btn-ghost" id="pkgAddDetail">+ Add included item</button>

        <div class="modal-actions">
          <button type="button" class="btn" id="pkgCancel">Cancel</button>
          <button type="submit" class="btn btn-primary">${pkg ? "Save changes" : "Save package"}</button>
        </div>
      </form>`));

    const host = $("#pkgDetails");

    function renderDetails() {
      host.innerHTML = details.map((d, i) => `
        <div class="detail-row">
          <input class="pd" data-i="${i}" data-f="name" value="${escapeHtml(d.name || "")}" placeholder="Included item (e.g. RCF 945)">
          <input class="pd" data-i="${i}" data-f="qty" type="number" min="0" value="${escapeHtml(d.qty || 1)}" title="Qty">
          <button type="button" class="remove-line" data-pd-del="${i}" title="Remove">✕</button>
        </div>`).join("");
      $$("[data-pd-del]", host).forEach(b => b.addEventListener("click", () => {
        details.splice(Number(b.dataset.pdDel), 1);
        if (!details.length) details.push({ name: "", qty: 1 });
        renderDetails();
      }));
    }

    host.addEventListener("input", e => {
      const el = e.target;
      if (!el.classList.contains("pd")) return;
      const row = details[Number(el.dataset.i)];
      if (row) row[el.dataset.f] = el.value;
    });

    $("#pkgAddDetail").addEventListener("click", () => {
      details.push({ name: "", qty: 1 });
      renderDetails();
      $$(".detail-row .pd", host).slice(-2)[0]?.focus();
    });

    renderDetails();

    $("#pkgCancel").addEventListener("click", () => (onDone ? onDone() : closeModal()));
    $("#pkgForm").addEventListener("submit", e => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(e.target).entries());
      const record = {
        name: (fd.name || "").trim(),
        qty: Number(fd.qty) || 1,
        price: fd.price === "" ? "" : Number(fd.price) || 0,
        details: details
          .filter(d => (d.name || "").trim())
          .map(d => ({ name: d.name.trim(), qty: Number(d.qty) || 1 })),
      };
      if (!record.name) { toast("Give the package a name"); return; }
      // No price at all is a price still to be decided, never a free item.
      record.pricingStatus = fd.pricingStatus === "set" && record.price === "" ? "tbd" : fd.pricingStatus;
      record.isIncluded = record.pricingStatus === "included";
      if (record.pricingStatus !== "set") record.price = "";

      if (pkg) Object.assign(pkg, record);
      else packages().unshift({ id: uid(), createdAt: todayISO(), ...record });
      save();
      toast(pkg ? "Package updated" : "Package saved 📦");
      if (onDone) onDone(); else closeModal();
    });
  }

  /* ================= CONTRACTS =================
     A contract is drawn from the account's own template, with the
     client, gig and terms merged in. Once it's drawn up the wording is
     frozen on the record, so what gets signed can never drift away from
     what was read. The DJ signs in the app; the client signs on their
     own page (contract.html) through the same kind of unguessable link
     the live quote uses, and their signature comes straight back here. */

  const CONTRACT_COLLECTION = "contracts";
  const SIGNATURE_MAX = 60000;     // keeps a drawn signature well inside a Firestore document

  function contractById(id) { return (state.contracts || []).find(c => c.id === id); }

  function contractStatus(ct) {
    if (!ct) return "draft";
    if (ct.status === "void") return "void";
    if (ct.client && ct.client.signedAt) return "signed";
    if (ct.sentAt) return "sent";
    return "draft";
  }

  function contractSigned(ct) { return contractStatus(ct) === "signed"; }
  function contractLocked(ct) { return contractSigned(ct) || contractStatus(ct) === "void"; }
  function contractShareActive(ct) { return !!(ct && ct.share && ct.share.id && !ct.share.revokedAt); }

  function contractUrl(shareId) {
    return new URL(`contract.html?c=${encodeURIComponent(shareId)}`, location.href).href;
  }

  function contractDocRef(shareId) {
    if (!cloud.db || !cloud.fs || !cloud.user) return null;
    return cloud.fs.doc(cloud.db, CONTRACT_COLLECTION, shareId);
  }

  function nextContractNumber() {
    const s = state.settings;
    return `${s.contractPrefix || "AGR-"}${String(s.nextContractNumber || 1).padStart(3, "0")}`;
  }

  /* ---------- Template merging ---------- */

  const MERGE_FIELDS = [
    ["agreementDate", "the date on the contract"],
    ["businessName", "your business name"],
    ["ownerName", "your name"],
    ["businessEmail", "your email"],
    ["businessPhone", "your phone"],
    ["businessAddress", "your address"],
    ["clientName", "the client's name"],
    ["clientEmail", "the client's email"],
    ["clientPhone", "the client's phone"],
    ["eventTitle", "the gig's name"],
    ["eventDate", "the gig's date (or dates)"],
    ["eventTime", "the gig's start and end time"],
    ["eventVenue", "venue and address"],
    ["eventSchedule", "every function, under its own date"],
    ["eventVenues", "each venue with the dates it covers"],
    ["fee", "the agreed fee"],
    ["depositPercent", "deposit — a percentage, or an amount if yours is flat"],
    ["overtimeRate", "overtime rate per hour"],
    ["cancelWindow", "free-cancellation window"],
    ["cancelPercent", "cancellation fee percentage"],
    ["hotelClause", "your hotel clause, or a line saying none is needed"],
    ["invoiceRef", "a line pointing at the linked invoice"],
  ];

  function contractValues(ct) {
    const s = state.settings;
    const c = clientById(ct.clientId);
    const ev = ct.eventId ? eventById(ct.eventId) : null;
    const inv = ct.invoiceId ? invoiceById(ct.invoiceId) : null;
    const t = ct.terms || {};
    const time = ev && ev.startTime
      ? fmtTime(ev.startTime) + (ev.endTime ? " – " + fmtTime(ev.endTime) : "")
      : "To be confirmed";

    return {
      agreementDate: fmtDate(ct.date),
      businessName: s.businessName || "",
      ownerName: s.ownerName || s.businessName || "",
      businessEmail: s.email || "",
      businessPhone: s.phone || "",
      businessAddress: s.address || "",
      clientName: (c && c.name) || "",
      clientEmail: (c && c.email) || "",
      clientPhone: (c && c.phone) || "",
      eventTitle: (ev && ev.title) || "",
      eventDate: ev ? fmtGigDates(ev) : "To be confirmed",
      eventTime: time,
      eventVenue: ev ? [ev.venue, ev.address].filter(Boolean).join(" — ") || "To be confirmed" : "To be confirmed",
      eventSchedule: ev ? scheduleText(ev) : "To be confirmed",
      eventVenues: ev ? venueText(ev) : "To be confirmed",
      fee: money(Number(t.fee) || 0),
      // A flat deposit prints as its amount.
      depositPercent: t.depositType === "flat" ? money(Number(t.depositValue) || 0) : `${Number(t.depositPercent) || 0}%`,
      overtimeRate: money(Number(t.overtimeRate) || 0),
      cancelWindow: `${Number(t.cancelDays) || 0} days`,
      cancelPercent: `${Number(t.cancelPercent) || 0}%`,
      hotelClause: t.hotelRequired
        ? (s.hotelText || "")
        : "As discussed between the DJ and the client, accommodation is not required for this event.",
      invoiceRef: inv ? `As agreed, the DJ will provide everything listed on invoice ${inv.number}.` : "",
    };
  }

  // Unknown placeholders are left alone rather than silently blanked —
  // a visible {{typo}} is easier to spot than a missing sentence.
  function fillTemplate(text, values) {
    return String(text || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, key) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : whole);
  }

  function resolveSections(template, values) {
    return (template.sections || [])
      .filter(sec => sec.heading || sec.body)
      .map(sec => ({
        heading: fillTemplate(sec.heading, values),
        body: fillTemplate(sec.body, values).replace(/\n{3,}/g, "\n\n").trim(),
      }))
      // A section that merged down to nothing (an empty invoice line, say)
      // shouldn't leave a stray heading behind.
      .filter(sec => sec.body || sec.heading);
  }

  function contractTemplate() {
    const t = state.settings.contractTemplate;
    return t && Array.isArray(t.sections) ? t : defaultContractTemplate();
  }

  function templateReady() { return hasContractTemplate(state.settings.contractTemplate); }

  /* ---------- Signatures ---------- */

  function signatureMark(sig) {
    if (!sig) return "";
    if (sig.kind === "drawn" && sig.dataUrl) {
      return `<img class="sig-img" src="${escapeHtml(sig.dataUrl)}" alt="Signature of ${escapeHtml(sig.name || "")}">`;
    }
    return `<span class="sig-typed">${escapeHtml(sig.name || "")}</span>`;
  }

  function signatureBlock(label, sig, placeholder) {
    return `
      <div class="sig-block">
        <div class="sig-mark">${sig ? signatureMark(sig) : `<span class="sig-empty">${escapeHtml(placeholder)}</span>`}</div>
        <div class="sig-rule"></div>
        <div class="sig-meta">
          <strong>${escapeHtml(label)}</strong>
          ${sig ? `<span>${escapeHtml(sig.name || "")}</span><span>Signed ${escapeHtml(fmtStamp(sig.signedAt))}</span>` : `<span>Not signed yet</span>`}
        </div>
      </div>`;
  }

  function fmtStamp(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    return d.toLocaleString("en-US", {
      month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    });
  }

  // Draws a typed name onto a canvas so a typed and a drawn signature
  // behave the same everywhere. Typed ones stay as text, which keeps the
  // record small; this is only used for the preview.
  function typedSignaturePreview(name) {
    return `<span class="sig-typed">${escapeHtml(name)}</span>`;
  }

  function openSignatureModal({ title, name, onSign, allowSave }) {
    let mode = "type";
    let drawn = "";      // data URL of whatever has been drawn

    openModal(modalShell(title, `
      <div class="sig-tabs">
        <button class="chip active" data-sig-mode="type">Type it</button>
        <button class="chip" data-sig-mode="draw">Draw it</button>
      </div>

      <div class="field full" style="margin-top:14px">
        <label>Full legal name *</label>
        <input id="sigName" value="${escapeHtml(name || "")}" placeholder="e.g. Jordan Blake" autocomplete="name">
      </div>

      <div id="sigTypePane">
        <div class="sig-preview" id="sigPreview">${typedSignaturePreview(name || "")}</div>
        <p class="settings-note">Typing your name counts as your signature, the same way it does on any e-signing service.</p>
      </div>

      <div id="sigDrawPane" class="hidden">
        <div class="sig-pad-wrap">
          <canvas id="sigPad" width="900" height="260"></canvas>
          <div class="sig-pad-hint" id="sigPadHint">Sign here with your mouse or finger</div>
        </div>
        <button type="button" class="btn btn-sm" id="sigClear">Clear</button>
      </div>

      ${allowSave ? `<label class="comp-toggle wraps" style="margin-top:14px;font-size:13.5px">
        <input type="checkbox" id="sigRemember" checked> Remember this signature for future contracts
      </label>` : ""}

      <div class="modal-actions">
        <button class="btn" id="sigCancel">Cancel</button>
        <button class="btn btn-primary" id="sigConfirm">Sign</button>
      </div>`));

    const nameEl = $("#sigName");
    const preview = $("#sigPreview");
    const canvas = $("#sigPad");
    const ctx = canvas.getContext("2d");
    ctx.lineWidth = 3.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#13100e";

    nameEl.addEventListener("input", () => { preview.innerHTML = typedSignaturePreview(nameEl.value); });

    $$("[data-sig-mode]").forEach(btn => btn.addEventListener("click", () => {
      mode = btn.dataset.sigMode;
      $$("[data-sig-mode]").forEach(b => b.classList.toggle("active", b === btn));
      $("#sigTypePane").classList.toggle("hidden", mode !== "type");
      $("#sigDrawPane").classList.toggle("hidden", mode !== "draw");
    }));

    let drawing = false;
    const point = e => {
      const r = canvas.getBoundingClientRect();
      const src = e.touches ? e.touches[0] : e;
      return {
        x: (src.clientX - r.left) * (canvas.width / r.width),
        y: (src.clientY - r.top) * (canvas.height / r.height),
      };
    };
    const start = e => {
      e.preventDefault();
      drawing = true;
      $("#sigPadHint").classList.add("hidden");
      const p = point(e);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
    };
    const move = e => {
      if (!drawing) return;
      e.preventDefault();
      const p = point(e);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    };
    const end = () => {
      if (!drawing) return;
      drawing = false;
      drawn = canvas.toDataURL("image/png");
    };

    canvas.addEventListener("mousedown", start);
    canvas.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);
    canvas.addEventListener("touchstart", start, { passive: false });
    canvas.addEventListener("touchmove", move, { passive: false });
    canvas.addEventListener("touchend", end);

    $("#sigClear").addEventListener("click", () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawn = "";
      $("#sigPadHint").classList.remove("hidden");
    });

    $("#sigCancel").addEventListener("click", closeModal);
    $("#sigConfirm").addEventListener("click", () => {
      const typedName = nameEl.value.trim();
      if (!typedName) { toast("Type your full name first"); nameEl.focus(); return; }
      if (mode === "draw" && !drawn) { toast("Draw your signature, or switch to Type it"); return; }
      if (mode === "draw" && drawn.length > SIGNATURE_MAX) { toast("That signature is too detailed — clear it and sign again"); return; }

      const sig = {
        kind: mode === "draw" ? "drawn" : "typed",
        name: typedName,
        signedAt: new Date().toISOString(),
      };
      if (sig.kind === "drawn") sig.dataUrl = drawn;
      onSign(sig, { remember: !!$("#sigRemember")?.checked });
    });
  }

  /* ---------- The contract document ---------- */

  function contractDocHtml(ct, { forSigning = false } = {}) {
    const s = state.settings;
    const status = contractStatus(ct);

    return `
      <div class="agr-doc">
        <div class="agr-head">
          <div>
            <div class="agr-biz">${escapeHtml(s.businessName || "")}</div>
            <div class="agr-title">${escapeHtml(ct.title || "Agreement")}</div>
          </div>
          <div class="agr-logo">${logoHtml()}</div>
        </div>
        <div class="agr-meta">
          <span>${escapeHtml(ct.number || "")}</span>
          <span>Dated ${fmtDate(ct.date)}</span>
          ${status === "signed" ? `<span class="agr-executed">FULLY SIGNED</span>`
            : status === "void" ? `<span class="agr-void">VOID</span>` : ""}
        </div>
        <div class="agr-body">
          ${(ct.sections || []).map((sec, i) => `
            <section class="agr-section">
              ${sec.heading ? `<h3>${i + 1}. ${escapeHtml(sec.heading)}</h3>` : ""}
              <p>${escapeHtml(sec.body).replace(/\n/g, "<br>")}</p>
            </section>`).join("")}
        </div>
        <div class="agr-signatures">
          ${signatureBlock(`${s.businessName || "DJ"} (DJ)`, ct.dj, forSigning ? "Awaiting signature" : "Sign in the app")}
          ${signatureBlock(`${clientName(ct.clientId)} (Client)`, ct.client, "Awaiting signature")}
        </div>
      </div>`;
  }

  function printContract(ct) {
    $("#printArea").innerHTML = contractDocHtml(ct);
    window.print();
  }

  /* ---------- Views ---------- */

  let contractFilter = "all";

  function renderContracts(root) {
    let list = [...(state.contracts || [])];
    if (contractFilter !== "all") list = list.filter(c => contractStatus(c) === contractFilter);
    list.sort((a, b) => (b.date || "").localeCompare(a.date || ""));

    const awaiting = (state.contracts || []).filter(c => contractStatus(c) === "sent").length;
    const chips = [["all", "All"], ["draft", "Drafts"], ["sent", "Out for signature"], ["signed", "Signed"], ["void", "Void"]];
    const ready = templateReady();

    root.innerHTML = `
      <div class="view-header">
        <div>
          <div class="view-title">Contracts</div>
          <div class="view-sub">${awaiting
            ? `<strong>${awaiting}</strong> waiting on a client signature`
            : "Send an agreement, get it signed, keep the record"}</div>
        </div>
        <div class="header-actions">
          <button class="btn" id="editTemplate">${ready ? "✏️ Edit my contract" : "📋 Add my contract"}</button>
          <button class="btn btn-primary" id="addContract">+ New contract</button>
        </div>
      </div>

      <div class="filter-row">
        ${chips.map(([k, lbl]) => `<button class="chip ${contractFilter === k ? "active" : ""}" data-cfilter="${k}">${lbl}</button>`).join("")}
      </div>

      <div class="card">
        ${list.length ? `<div class="table-wrap"><table>
          <thead><tr><th>#</th><th>Client</th><th>Gig</th><th>Dated</th><th>Fee</th><th>You</th><th>Client</th><th>Status</th></tr></thead>
          <tbody>
            ${list.map(ct => `
              <tr class="clickable" data-open-contract="${ct.id}">
                <td class="nowrap"><strong>${escapeHtml(ct.number || "—")}</strong>${contractShareActive(ct) && contractStatus(ct) === "sent" ? ` <span class="live-tag" title="Out for signature">LIVE</span>` : ""}</td>
                <td>${escapeHtml(clientName(ct.clientId))}</td>
                <td>${ct.eventId && eventById(ct.eventId) ? escapeHtml(eventById(ct.eventId).title) : "—"}</td>
                <td class="nowrap">${fmtDate(ct.date)}</td>
                <td class="nowrap">${ct.terms && ct.terms.fee ? money(ct.terms.fee) : "—"}</td>
                <td>${ct.dj && ct.dj.signedAt ? `<span class="tick">✓</span>` : `<span class="tick off">—</span>`}</td>
                <td>${ct.client && ct.client.signedAt ? `<span class="tick">✓</span>` : `<span class="tick off">—</span>`}</td>
                <td>${badge(contractStatus(ct))}</td>
              </tr>`).join("")}
          </tbody></table></div>`
        : ready
          ? `<div class="empty-state"><div class="big">📝</div>
               <p>No contracts yet. Draw one up from your wording and send it for signature.</p>
               <button class="btn btn-primary" id="emptyAddContract">+ New contract</button>
               <button class="btn" id="emptyEditTemplate">✏️ Edit my contract</button>
             </div>`
          : `<div class="empty-state"><div class="big">📝</div>
               <p><strong>Add your contract to get started.</strong><br>
               ClientFlow doesn't come with one of its own — paste in the agreement you already use,
               or build one from a blank outline. You only do this once.</p>
               <button class="btn btn-primary" id="emptyEditTemplate">📋 Add my contract</button>
             </div>`}
      </div>`;

    $("#addContract", root).addEventListener("click", () => openContractForm());
    $("#emptyAddContract", root)?.addEventListener("click", () => openContractForm());
    $("#editTemplate", root).addEventListener("click", () =>
      templateReady() ? openTemplateEditor() : openTemplateSetup());
    $("#emptyEditTemplate", root)?.addEventListener("click", () =>
      templateReady() ? openTemplateEditor() : openTemplateSetup());
    $$("[data-cfilter]", root).forEach(ch => ch.addEventListener("click", () => {
      contractFilter = ch.dataset.cfilter;
      renderContracts(root);
    }));
    $$("[data-open-contract]", root).forEach(tr =>
      tr.addEventListener("click", () => openContractDetail(tr.dataset.openContract)));
  }

  function openContractForm(id, preset = {}) {
    // Nothing to draw a contract from yet: set the wording up first and
    // come straight back here.
    if (!templateReady()) { openTemplateSetup(() => openContractForm(id, preset)); return; }
    const ct = id ? contractById(id) : null;
    if (ct && contractLocked(ct)) {
      toast(contractSigned(ct) ? "A signed contract can't be edited" : "This contract is void");
      return;
    }
    const s = state.settings;
    // ct → the record being edited, preset → whatever was carried in
    // (from a gig, or back out of the preview), then sensible defaults.
    const base = { ...(ct || {}), ...preset };
    const clientId = base.clientId || "";
    const eventId = base.eventId || "";
    const ev = eventId ? eventById(eventId) : null;
    const t = base.terms || {};

    // What this contract is worth, in the order a DJ would expect: the
    // invoice if one is linked, otherwise everything invoiced against
    // the gig, otherwise the fee written on the booking.
    function autoFeeFor(eventId, invoiceId) {
      const linked = invoiceId ? invoiceById(invoiceId) : null;
      if (linked) return String(invTotal(linked));
      const gig = eventId ? eventById(eventId) : null;
      if (!gig) return "";
      const revenue = gigRevenue(gig);
      return revenue ? String(revenue) : "";
    }

    // An existing contract keeps the deposit it was drawn up with.
    const dep = t.depositType === "flat" ? { type: "flat", value: t.depositValue }
      : t.depositPercent != null ? { type: "percent", value: t.depositPercent } : depositRule();

    const suggested = autoFeeFor(eventId, base.invoiceId || "");
    const fee = t.fee != null ? t.fee : suggested;

    openModal(modalShell(ct ? `Edit ${ct.number}` : "New contract", `
      <form id="contractForm">
        <div class="form-grid">
          <div class="field"><label>Contract #</label>
            <input name="number" value="${escapeHtml(base.number || nextContractNumber())}">
          </div>
          <div class="field"><label>Dated</label>
            <input name="date" type="date" value="${escapeHtml(base.date || todayISO())}">
          </div>
          <div class="field"><label>Client *</label>
            <select name="clientId" required>${clientOptions(clientId)}</select>
          </div>
          <div class="field"><label>Gig</label>
            <select name="eventId"><option value="">— None —</option>${eventOptionsAll(eventId)}</select>
          </div>
          <div class="field full"><label>Linked invoice (optional)
            <span class="field-hint">— adds a line pointing the client at it</span></label>
            <select name="invoiceId"><option value="">— None —</option>${invoiceOptions(base.invoiceId)}</select>
          </div>
        </div>

        <div class="section-label">Terms <span class="section-hint">These fill in the blanks in your template.</span></div>
        <div class="form-grid">
          <div class="field"><label>Fee</label>
            <input name="fee" type="number" min="0" step="0.01" value="${escapeHtml(fee)}">
          </div>
          <div class="field"><label>Deposit</label>
            <div style="display:flex;gap:8px">
              <select name="depositType" aria-label="Deposit type" style="flex:0 0 46%">
                <option value="percent" ${dep.type === "percent" ? "selected" : ""}>Percent</option>
                <option value="flat" ${dep.type === "flat" ? "selected" : ""}>Flat amount</option>
              </select>
              <input name="depositValue" type="number" min="0" step="0.01" value="${escapeHtml(dep.value)}" aria-label="Deposit" style="flex:1">
            </div>
          </div>
          <div class="field"><label>Overtime rate (per hour)</label>
            <input name="overtimeRate" type="number" min="0" step="0.01" value="${escapeHtml(t.overtimeRate != null ? t.overtimeRate : (s.overtimeRate ?? 120))}">
          </div>
          <div class="field"><label>Free cancellation up to (days)</label>
            <input name="cancelDays" type="number" min="0" value="${escapeHtml(t.cancelDays != null ? t.cancelDays : (s.cancelDays ?? 7))}">
          </div>
          <div class="field"><label>Cancellation fee (%)</label>
            <input name="cancelPercent" type="number" min="0" max="100" value="${escapeHtml(t.cancelPercent != null ? t.cancelPercent : (s.cancelPercent ?? 25))}">
          </div>
          <div class="field">
            <label>Accommodation</label>
            <label class="comp-toggle" style="font-size:13.5px;margin-top:8px">
              <input type="checkbox" name="hotelRequired" ${(t.hotelRequired ?? s.hotelRequired) ? "checked" : ""}> Client provides a hotel room
            </label>
          </div>
        </div>

        <div class="settings-note" style="margin-top:14px">
          The wording comes from your template in Settings — ${escapeHtml(s.businessName || "your")} contract, your clauses.
          <button type="button" class="linkish" id="formEditTemplate">Edit the template →</button>
        </div>

        <div class="modal-actions">
          ${ct ? `<button type="button" class="btn btn-danger" id="deleteContract">Delete</button>` : ""}
          <button type="button" class="btn" id="cancelContract">Cancel</button>
          <button type="button" class="btn" id="previewContract">👁 Preview</button>
          <button type="submit" class="btn btn-primary">${ct ? "Save changes" : "Create contract"}</button>
        </div>
      </form>`), true);

    const form = $("#contractForm");

    function collect() {
      const fd = Object.fromEntries(new FormData(form).entries());
      return {
        number: (fd.number || "").trim() || nextContractNumber(),
        date: fd.date || todayISO(),
        clientId: fd.clientId,
        eventId: fd.eventId || "",
        invoiceId: fd.invoiceId || "",
        terms: {
          fee: Number(fd.fee) || 0,
          ...(fd.depositType === "flat"
            ? { depositType: "flat", depositValue: Number(fd.depositValue) || 0 }
            : { depositType: "percent", depositPercent: Number(fd.depositValue) || 0 }),
          overtimeRate: Number(fd.overtimeRate) || 0,
          cancelDays: Number(fd.cancelDays) || 0,
          cancelPercent: Number(fd.cancelPercent) || 0,
          hotelRequired: !!form.hotelRequired.checked,
        },
      };
    }

    // The sections are resolved here and stored on the record, so the
    // signed wording never moves when the template is edited later.
    function build(base) {
      const draft = { ...(ct || {}), ...base };
      const template = contractTemplate();
      draft.title = template.title || "Agreement";
      draft.sections = resolveSections(template, contractValues(draft));
      return draft;
    }

    // Picking a gig brings its fee across, so the contract quotes the
    // number already agreed. Anything typed by hand is left alone.
    // The last figure filled in automatically. A fee typed by hand
    // never matches it, so it is never overwritten.
    let autoFee = String(suggested);

    function refreshFee() {
      const next = autoFeeFor(form.eventId.value, form.invoiceId.value);
      const current = form.fee.value.trim();
      if (current === "" || current === autoFee || current === "0") form.fee.value = next;
      autoFee = next;
    }

    form.eventId.addEventListener("change", () => {
      const picked = form.eventId.value ? eventById(form.eventId.value) : null;
      refreshFee();
      // The client follows the gig unless one is already chosen.
      if (picked && picked.clientId && !form.clientId.value) form.clientId.value = picked.clientId;
    });
    form.invoiceId.addEventListener("change", () => {
      const inv2 = form.invoiceId.value ? invoiceById(form.invoiceId.value) : null;
      refreshFee();
      // An invoice brings its client and gig with it.
      if (inv2) {
        if (inv2.clientId) form.clientId.value = inv2.clientId;
        if (inv2.eventId && !form.eventId.value) form.eventId.value = inv2.eventId;
      }
    });

    $("#cancelContract").addEventListener("click", () => (ct ? openContractDetail(id) : closeModal()));
    $("#formEditTemplate").addEventListener("click", () =>
      openTemplateEditor(() => openContractForm(id, { ...preset, ...collect() })));
    $("#previewContract").addEventListener("click", () => {
      if (!form.clientId.value) { toast("Pick a client first"); return; }
      const typed = collect();
      const draft = build(typed);
      openModal(modalShell(`Preview — ${draft.number}`, `
        <div class="doc-preview">${contractDocHtml(draft)}</div>
        <div class="modal-actions">
          <button class="btn btn-primary" id="backToContract">← Back to the form</button>
        </div>`), true);
      // Carry the typed values back so a look at the preview never
      // costs someone the form they just filled in.
      $("#backToContract").addEventListener("click", () => openContractForm(id, { ...preset, ...typed }));
    });

    $("#deleteContract")?.addEventListener("click", async () => {
      if (!confirm("Delete this contract?")) return;
      await retireContract(ct);
      state.contracts = state.contracts.filter(x => x.id !== id);
      save(); closeModal(); render(); toast("Contract deleted");
    });

    form.addEventListener("submit", async e => {
      e.preventDefault();
      const base = collect();
      if (!base.clientId) { toast("Pick a client"); return; }
      const built = build(base);

      if (ct) {
        Object.assign(ct, built);
        if (contractShareActive(ct)) {
          // The client may already be looking at the old wording.
          await publishContract(ct).catch(err => console.warn(err));
        }
        save(); render(); openContractDetail(id); toast("Contract updated");
      } else {
        const record = {
          id: uid(),
          createdAt: todayISO(),
          status: "draft",
          dj: null, client: null,
          ...built,
        };
        state.contracts.push(record);
        if (record.number === nextContractNumber()) {
          state.settings.nextContractNumber = (state.settings.nextContractNumber || 1) + 1;
        }
        save(); render(); openContractDetail(record.id);
        toast("Contract created — sign it, then send it over 📝");
      }
    });
  }

  function openContractDetail(id) {
    const ct = contractById(id);
    if (!ct) return;
    const c = clientById(ct.clientId);
    const status = contractStatus(ct);
    const djSigned = !!(ct.dj && ct.dj.signedAt);
    const clientSigned = !!(ct.client && ct.client.signedAt);
    const live = contractShareActive(ct);

    openModal(modalShell(`${ct.number} — ${ct.title || "Agreement"}`, `
      <div style="margin-bottom:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        ${badge(status)}
        <span style="color:var(--muted);font-size:13px">
          ${c ? "With " + escapeHtml(c.name) : ""}${ct.terms && ct.terms.fee ? " · " + money(ct.terms.fee) : ""}
        </span>
      </div>

      <div class="sign-status">
        <div class="sign-status-row ${djSigned ? "done" : ""}">
          <span class="sign-step">${djSigned ? "✓" : "1"}</span>
          <div>
            <strong>You${djSigned ? " signed" : " sign"}</strong>
            <span>${djSigned ? escapeHtml(fmtStamp(ct.dj.signedAt)) : "Sign before you send it over"}</span>
          </div>
          ${djSigned
            ? `<button class="btn btn-sm" id="ctResign">Re-sign</button>`
            : `<button class="btn btn-sm btn-primary" id="ctSign">✍️ Sign now</button>`}
        </div>
        <div class="sign-status-row ${clientSigned ? "done" : ""}">
          <span class="sign-step">${clientSigned ? "✓" : "2"}</span>
          <div>
            <strong>${escapeHtml(c ? c.name : "The client")}${clientSigned ? " signed" : " signs"}</strong>
            <span>${clientSigned
              ? escapeHtml(`${ct.client.name} · ${fmtStamp(ct.client.signedAt)}`)
              : live ? "Link sent — this updates the moment they sign" : "Send them the signing link"}</span>
          </div>
          ${clientSigned ? "" : `<button class="btn btn-sm ${djSigned ? "btn-primary" : ""}" id="ctSend">${live ? "Link & reminders" : "📨 Send for signature"}</button>`}
        </div>
      </div>

      ${status === "void" ? `<div class="share-strip warn-strip">
        <span>This contract was voided${ct.voidedAt ? " on " + escapeHtml(fmtStamp(ct.voidedAt)) : ""}. The signing link no longer opens.</span>
      </div>` : ""}

      ${status === "signed" ? `<div class="share-strip">
        <span class="live-dot"></span>
        <span><strong>Fully signed.</strong> Both signatures are on the record — print or save a copy for your files.</span>
      </div>` : ""}

      <div class="doc-preview">${contractDocHtml(ct)}</div>

      <div class="modal-actions" style="flex-wrap:wrap">
        <button class="btn" id="ctPrint">🖨 Print / PDF</button>
        ${status !== "void" ? `<button class="btn" id="ctShare">🔗 ${live ? "Signing link" : "Get signing link"}</button>` : ""}
        ${contractLocked(ct) ? "" : `<button class="btn" id="ctEdit">Edit</button>`}
        ${status === "void" ? "" : `<button class="btn btn-danger" id="ctVoid">Void</button>`}
      </div>`), true);

    $("#ctPrint").addEventListener("click", () => printContract(ct));
    $("#ctEdit")?.addEventListener("click", () => openContractForm(id));
    $("#ctSign")?.addEventListener("click", () => signAsDj(id));
    $("#ctResign")?.addEventListener("click", () => signAsDj(id));
    $("#ctSend")?.addEventListener("click", () => openContractSendModal(id));
    $("#ctShare")?.addEventListener("click", () => openContractSendModal(id));
    $("#ctVoid")?.addEventListener("click", async () => {
      if (!confirm("Void this contract? The signing link stops working and the record is kept for your files.")) return;
      try {
        await voidContract(ct);
        render(); openContractDetail(id);
        toast("Contract voided");
      } catch (e) {
        console.warn(e);
        toast(e.message || "Could not void it — check your connection");
      }
    });
  }

  function signAsDj(id) {
    const ct = contractById(id);
    if (!ct) return;
    if (contractSigned(ct)) { toast("This contract is already signed by both sides"); return; }
    const saved = state.settings.signature;

    openSignatureModal({
      title: "Sign this contract",
      name: (saved && saved.name) || state.settings.ownerName || state.settings.businessName || "",
      allowSave: true,
      onSign: async (sig, { remember }) => {
        ct.dj = sig;
        if (remember) state.settings.signature = { ...sig };
        save();
        if (contractShareActive(ct)) await publishContract(ct).catch(e => console.warn(e));
        render();
        openContractDetail(id);
        toast("Signed ✍️");
      },
    });
  }

  /* ---------- Sending for signature ---------- */

  function contractEmailSubject(ct) {
    return `Please review and sign: ${ct.title || "Agreement"} — ${state.settings.businessName}`;
  }

  function contractEmailText(ct, url) {
    const s = state.settings;
    const c = clientById(ct.clientId);
    const ev = ct.eventId ? eventById(ct.eventId) : null;
    return [
      `Hi ${c ? c.name.split(" ")[0] : "there"},`,
      ``,
      ev ? `Here is the agreement for ${ev.title} on ${fmtGigDates(ev)}.` : `Here is your agreement.`,
      ``,
      `Read it and sign at the bottom of this page:`,
      url,
      ``,
      `${ct.dj && ct.dj.signedAt ? "It's already signed on our side. " : ""}Once you sign, you'll have the fully signed copy to keep and print.`,
      ``,
      `Thank you!`,
      s.ownerName || s.businessName,
      s.phone || "",
    ].join("\n");
  }

  function contractEmailHtml(ct, url) {
    const s = state.settings;
    const c = clientById(ct.clientId);
    const ev = ct.eventId ? eventById(ct.eventId) : null;
    return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#222;">
      <div style="max-width:560px;margin:0 auto;background:#fff;">
        <div style="background:#111;color:#fff;padding:26px 32px;">
          <div style="font-size:12px;color:#bbb;letter-spacing:1px;">${escapeHtml(s.businessName)}</div>
          <div style="font-size:26px;font-weight:300;">${escapeHtml(ct.title || "Agreement")}</div>
        </div>
        <div style="padding:24px 32px 6px;font-size:15px;line-height:1.6;">
          Hi ${escapeHtml(c ? c.name.split(" ")[0] : "there")},<br><br>
          ${ev ? `Here is the agreement for <strong>${escapeHtml(ev.title)}</strong> on ${escapeHtml(fmtGigDates(ev))}.`
               : "Here is your agreement."}
          Have a read, and sign at the bottom of the page.
        </div>
        <p style="margin:22px 32px;">
          <a href="${escapeHtml(url)}" style="background:#e85d26;color:#fff;text-decoration:none;font-weight:bold;padding:13px 26px;border-radius:8px;display:inline-block;font-size:15px;">Review &amp; sign</a>
        </p>
        <div style="padding:0 32px;font-size:12.5px;color:#777;line-height:1.6;">Or paste this into your browser:<br>
          <a href="${escapeHtml(url)}" style="color:#e85d26;">${escapeHtml(url)}</a>
        </div>
        <div style="padding:18px 32px 28px;font-size:13px;color:#555;line-height:1.7;">
          ${ct.dj && ct.dj.signedAt ? "It's already signed on our side. " : ""}Once you sign, you'll have the fully signed copy to keep.<br><br>
          Thank you!<br><strong>${escapeHtml(s.ownerName || s.businessName)}</strong><br>
          ${escapeHtml(s.phone || "")}<br>${escapeHtml(s.email || "")}
        </div>
      </div>
    </body></html>`;
  }

  function openContractSendModal(id) {
    const ct = contractById(id);
    if (!ct) return;

    if (!canShare()) {
      openModal(modalShell("Signing needs your account", `
        <p class="settings-note">
          The client signs on a page served from your cloud account — that's how their signature
          finds its way back here. Sign in (or turn on cloud sync in Settings) and the link appears.
        </p>
        <div class="modal-actions">
          <button class="btn" id="ctBack">Back to the contract</button>
          <button class="btn btn-primary" id="ctSettings">Open Settings</button>
        </div>`));
      $("#ctBack").addEventListener("click", () => openContractDetail(id));
      $("#ctSettings").addEventListener("click", () => { closeModal(); go("settings"); });
      return;
    }

    const c = clientById(ct.clientId);
    const live = contractShareActive(ct);
    const url = live ? contractUrl(ct.share.id) : "";
    const gmailPossible = !!(c && c.email && (canUseAccountForGmail() || state.settings.googleClientId));
    const djSigned = !!(ct.dj && ct.dj.signedAt);

    if (!live) {
      openModal(modalShell("Send for signature", `
        <p class="settings-note">
          This publishes the contract to a private page at a link only ${c ? escapeHtml(c.name) : "your client"} gets.
          They read it, type or draw their signature, and it lands straight back here —
          you'll see it the moment they sign.
        </p>
        ${djSigned ? "" : `<div class="notes-box" style="margin-top:12px">
          <strong>You haven't signed yet.</strong> Most people sign first so the client receives a contract
          that's already signed on your side. You can still send it and sign afterwards.
        </div>`}
        <div class="modal-actions">
          <button class="btn" id="ctSendCancel">Cancel</button>
          ${djSigned ? "" : `<button class="btn" id="ctSignFirst">✍️ Sign it first</button>`}
          <button class="btn btn-primary" id="ctCreateLink">📨 Create the signing link</button>
        </div>`));

      $("#ctSendCancel").addEventListener("click", () => openContractDetail(id));
      $("#ctSignFirst")?.addEventListener("click", () => signAsDj(id));
      $("#ctCreateLink").addEventListener("click", async () => {
        const btn = $("#ctCreateLink");
        btn.disabled = true;
        btn.textContent = "Publishing…";
        try {
          const ready = await shareContract(ct);
          render();
          openContractSendModal(id);
          toast(ready ? "Ready to send 📨" : "Created — it goes live once your connection catches up");
        } catch (e) {
          console.warn(e);
          btn.disabled = false;
          btn.textContent = "📨 Create the signing link";
          toast(e.message || "Could not publish it — check your connection");
        }
      });
      return;
    }

    openModal(modalShell("Signing link", `
      <p class="settings-note">
        Send this to ${c ? escapeHtml(c.name) : "your client"}. They can read the contract and sign it
        from a phone or a laptop; their signature comes back here automatically.
      </p>

      <div class="field full">
        <label>Their signing link</label>
        <input id="ctUrlInput" readonly value="${escapeHtml(url)}">
      </div>

      <div class="booking-actions">
        <button class="btn" id="ctCopyLink">🔗 Copy link</button>
        ${c && c.email ? `<button class="btn" id="ctMailLink">✉️ Email (mail app)</button>` : ""}
        ${gmailPossible ? `<button class="btn btn-primary" id="ctGmailLink">📨 Send via Gmail</button>` : ""}
        <button class="btn" id="ctPreviewLink">👁 See what they see</button>
      </div>

      ${c && c.email && plannerEmail(c)
        ? `<div class="gmail-hint">🔒 ${escapeHtml(plannerName(c) || "The planner")} is <strong>not</strong> copied — a contract goes to ${escapeHtml(c.name)} alone.</div>` : ""}
      ${!(c && c.email) ? `<div class="gmail-hint">This client has no email on file — copy the link and text it to them, or add an email address first.</div>` : ""}

      <div class="share-stop">
        <button class="btn btn-sm btn-danger" id="ctStopLink">Withdraw the link</button>
        <span class="hint">Takes the contract back down. Anyone still holding the link sees a short note instead.</span>
      </div>

      <div class="modal-actions">
        <button class="btn" id="ctSendDone">Done</button>
      </div>`));

    $("#ctSendDone").addEventListener("click", () => openContractDetail(id));

    $("#ctCopyLink").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(url);
        toast("Signing link copied 🔗");
      } catch {
        const input = $("#ctUrlInput");
        input.focus(); input.select();
        toast("Press Ctrl/Cmd+C to copy");
      }
    });

    $("#ctPreviewLink").addEventListener("click", () => window.open(url, "_blank", "noopener"));

    $("#ctMailLink")?.addEventListener("click", () => {
      window.location.href = `mailto:${encodeURIComponent(c.email)}?subject=${encodeURIComponent(contractEmailSubject(ct))}&body=${encodeURIComponent(contractEmailText(ct, url))}`;
      markContractSent(ct);
      toast("Opening your mail app…");
    });

    $("#ctGmailLink")?.addEventListener("click", async () => {
      const btn = $("#ctGmailLink");
      btn.disabled = true;
      try {
        if (!hasGoogleScope(GMAIL_SCOPE)) { toast("Connecting to Gmail…"); await ensureGoogleScope(GMAIL_SCOPE); }
        toast("Sending…");
        const send = () => gmailSend(c.email, contractEmailSubject(ct), contractEmailHtml(ct, url));
        try {
          await send();
        } catch (err) {
          if (!err || !err.expired) throw err;
          await ensureGoogleScope(GMAIL_SCOPE);
          await send();
        }
        markContractSent(ct);
        closeModal();
        toast(`Contract sent to ${c.email} 📨`);
      } catch (err) {
        console.warn(err);
        btn.disabled = false;
        if (err && (err.setupNeeded || err.needsConsent)) showGoogleProblem(err, "Gmail");
        else toast(err.message || "Could not send — try the mail app instead");
      }
    });

    $("#ctStopLink").addEventListener("click", async () => {
      if (!confirm("Withdraw this link? The client won't be able to open or sign it any more.")) return;
      const btn = $("#ctStopLink");
      btn.disabled = true;
      try {
        await revokeContract(ct);
        render();
        toast("Link withdrawn");
        openContractDetail(id);
      } catch (e) {
        console.warn(e);
        btn.disabled = false;
        toast(e.message || "Could not withdraw it — check your connection");
      }
    });
  }

  function markContractSent(ct) {
    if (!ct.sentAt) {
      ct.sentAt = new Date().toISOString();
      save(); render();
    }
  }

  /* ---------- Publishing, signing back, withdrawing ---------- */

  function contractPayload(ct) {
    const s = state.settings;
    return {
      v: 1,
      ownerUid: cloud.user.uid,
      revoked: false,
      voided: contractStatus(ct) === "void",
      business: {
        name: s.businessName || "",
        ownerName: s.ownerName || "",
        logoText: s.logoText || "",
        logoImg: s.logoImg && s.logoImg.length <= SHARE_LOGO_LIMIT ? s.logoImg : "",
        address: s.address || "",
        phone: s.phone || "",
        email: s.email || "",
      },
      contract: {
        title: ct.title || "Agreement",
        number: ct.number || "",
        date: ct.date || "",
        sections: (ct.sections || []).map(sec => ({ heading: sec.heading || "", body: sec.body || "" })),
        clientLabel: clientName(ct.clientId),
      },
      dj: ct.dj ? { kind: ct.dj.kind, name: ct.dj.name, dataUrl: ct.dj.dataUrl || "", signedAt: ct.dj.signedAt } : null,
      // The client's half is written by the client's own page, so it is
      // never included here — a republish must not wipe a signature.
    };
  }

  async function publishContract(ct) {
    if (!contractShareActive(ct) || !canShare()) return false;
    const body = {
      ...contractPayload(ct),
      updatedAt: cloud.fs.serverTimestamp(),
      updatedAtMs: Date.now(),
    };
    if (JSON.stringify(body).length > SHARE_DOC_LIMIT) {
      body.business = { ...body.business, logoImg: "" };
      if (JSON.stringify(body).length > SHARE_DOC_LIMIT) {
        throw new Error("This contract is too long to publish — trim it or use a smaller logo image.");
      }
    }
    // merge so the client's signature, written from their page, survives.
    await withTimeout(cloud.fs.setDoc(contractDocRef(ct.share.id), body, { merge: true }), 12000);
    return true;
  }

  async function shareContract(ct) {
    if (!navigator.onLine) throw new Error("You're offline — reconnect to publish the contract.");
    ct.share = { id: newShareId(), createdAt: new Date().toISOString() };
    try {
      // clientSigned starts explicitly false: the rules key the client's
      // one-time signing write off it.
      const body = {
        ...contractPayload(ct),
        clientSigned: false,
        clientSignature: null,
        updatedAt: cloud.fs.serverTimestamp(),
        updatedAtMs: Date.now(),
      };
      await withTimeout(cloud.fs.setDoc(contractDocRef(ct.share.id), body), 12000);
    } catch (e) {
      if (!e.queued) { delete ct.share; throw e; }
      markContractSent(ct);
      save(); watchContracts();
      return false;
    }
    markContractSent(ct);
    save();
    watchContracts();
    return true;
  }

  async function revokeContract(ct) {
    if (!ct.share || !ct.share.id) return true;
    let live = true;
    if (canShare()) {
      try {
        await withTimeout(cloud.fs.setDoc(contractDocRef(ct.share.id), {
          v: 1, ownerUid: cloud.user.uid, revoked: true,
          updatedAt: cloud.fs.serverTimestamp(), updatedAtMs: Date.now(),
        }), 12000);
      } catch (e) {
        if (!e.queued) throw e;
        live = false;
      }
    }
    ct.share = { ...ct.share, revokedAt: new Date().toISOString() };
    save();
    watchContracts();
    return live;
  }

  async function voidContract(ct) {
    ct.status = "void";
    ct.voidedAt = new Date().toISOString();
    if (contractShareActive(ct)) await revokeContract(ct);
    else save();
    watchContracts();
  }

  async function retireContract(ct) {
    if (!contractShareActive(ct)) return;
    try { await revokeContract(ct); }
    catch (e) { console.warn("Could not withdraw the signing link", e); }
  }

  // Live listeners on everything still out for signature, so a client
  // signing on their phone shows up here without a refresh.
  const contractWatchers = new Map();

  function watchContracts() {
    if (!canShare()) {
      contractWatchers.forEach(unsub => unsub());
      contractWatchers.clear();
      return;
    }
    const wanted = new Set();
    (state.contracts || [])
      .filter(ct => contractShareActive(ct) && contractStatus(ct) === "sent")
      .slice(0, 25)
      .forEach(ct => {
        wanted.add(ct.share.id);
        if (contractWatchers.has(ct.share.id)) return;
        const unsub = cloud.fs.onSnapshot(contractDocRef(ct.share.id), snap => {
          if (!snap.exists()) return;
          applyClientSignature(ct.id, snap.data());
        }, err => console.warn("Contract listener failed", err));
        contractWatchers.set(ct.share.id, unsub);
      });

    [...contractWatchers.keys()].forEach(key => {
      if (wanted.has(key)) return;
      contractWatchers.get(key)();
      contractWatchers.delete(key);
    });
  }

  function applyClientSignature(contractId, data) {
    const ct = contractById(contractId);
    if (!ct || !data || !data.clientSigned || !data.clientSignature) return;
    if (ct.client && ct.client.signedAt) return;        // already recorded

    const sig = data.clientSignature;
    ct.client = {
      kind: sig.kind === "drawn" ? "drawn" : "typed",
      name: sig.name || clientName(ct.clientId),
      email: sig.email || "",
      dataUrl: sig.dataUrl || "",
      signedAt: sig.signedAt || new Date().toISOString(),
    };
    save();
    render();
    watchContracts();
    toast(`${ct.client.name} signed ${ct.number} ✍️`);
  }

  /* ---------- Template editor ---------- */

  /* Turns a contract pasted out of Word, Google Docs or a PDF into
     sections. Numbered or short title-ish lines become headings and
     everything under them becomes that section's wording; if nothing
     looks like a heading it all stays as one block, which is still
     perfectly usable. */
  function parsePastedContract(text) {
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    const sections = [];
    let current = null;

    let numbered = false;    // the contract numbers its sections
    const isHeading = line => {
      const t = line.trim();
      if (!t || t.length > 80) return false;
      // "1. THE PARTIES." / "2) Event Details:" / "Section 4 — Fees"
      if (/^\s*(\d{1,2}|[ivxIVX]{1,4})\s*[.)]\s+\S/.test(t)) { numbered = true; return true; }
      // "CANCELLATION POLICY"
      if (/^[A-Z0-9 &'(),./-]{4,60}$/.test(t) && /[A-Z]{3}/.test(t)) return true;
      // "Fees:" on its own line — but once sections are numbered, a
      // label like "Event Time:" belongs to the section it sits in.
      if (!numbered && /^[A-Z][^.!?]{2,60}:$/.test(t)) return true;
      return false;
    };

    const cleanHeading = line => line.trim()
      .replace(/^\s*(\d{1,2}|[ivxIVX]{1,4})\s*[.)]\s*/, "")
      .replace(/[:.]\s*$/, "")
      .trim();

    lines.forEach(line => {
      // Page furniture from a PDF copy-paste.
      if (/^\s*--+\s*\d+\s+of\s+\d+\s*--+\s*$/i.test(line)) return;
      if (isHeading(line)) {
        current = { heading: cleanHeading(line), body: "" };
        sections.push(current);
        return;
      }
      if (!current) { current = { heading: "", body: "" }; sections.push(current); }
      current.body += (current.body ? "\n" : "") + line;
    });

    const tidied = sections
      .map(sec => ({ heading: sec.heading, body: sec.body.replace(/\n{3,}/g, "\n\n").trim() }))
      .filter(sec => sec.heading || sec.body);

    if (!tidied.length) return null;
    if (tidied.length === 1 && !tidied[0].heading) tidied[0].heading = "Agreement";
    return { title: "", sections: tidied };
  }

  // First run: nobody is handed a ready-made contract, so this asks how
  // they want to start — from the one they already use, or from scratch.
  function openTemplateSetup(onDone) {
    openModal(modalShell("Set up your contract", `
      <p class="settings-note">
        ClientFlow doesn't come with a contract of its own — the agreement you send should be yours.
        Start from the one you already use, or build one here.
      </p>

      <div class="setup-choices">
        <button class="setup-choice" id="setupPaste">
          <span class="setup-icon">📋</span>
          <span>
            <strong>Paste the contract I already use</strong>
            <span>Copy it out of Word, Google Docs or a PDF and drop it in. It gets split into
            sections you can edit, and you can keep as much or as little as you like.</span>
          </span>
        </button>
        <button class="setup-choice" id="setupBlank">
          <span class="setup-icon">✏️</span>
          <span>
            <strong>Start from a blank outline</strong>
            <span>The usual section headings — parties, event details, services, fees, cancellation
            and so on — with nothing written in them. You fill in the wording.</span>
          </span>
        </button>
      </div>

      <div class="modal-actions">
        <button class="btn" id="setupCancel">Cancel</button>
      </div>`));

    $("#setupCancel").addEventListener("click", () => (onDone ? onDone() : closeModal()));
    $("#setupBlank").addEventListener("click", () => openTemplateEditor(onDone, blankContractOutline()));
    $("#setupPaste").addEventListener("click", () => openPasteContract(onDone));
  }

  function openPasteContract(onDone) {
    openModal(modalShell("Paste your contract", `
      <p class="settings-note">
        Paste the whole thing. Numbered or titled lines become section headings, everything else
        becomes the wording underneath — you can fix anything that lands in the wrong place on the
        next screen.
      </p>
      <div class="notes-box" style="margin-bottom:12px">
        <strong>Tip:</strong> where your contract names a particular client, date or fee, you can
        swap that bit for a placeholder like <code>{{clientName}}</code> or <code>{{fee}}</code> and
        ClientFlow will fill it in on every contract. There's a full list on the next screen, and you
        can do it later just as easily.
      </div>
      <div class="field full">
        <label>Your contract</label>
        <textarea id="pasteBox" rows="14" placeholder="Paste here…"></textarea>
      </div>
      <div class="modal-actions">
        <button class="btn" id="pasteBack">← Back</button>
        <button class="btn btn-primary" id="pasteUse">Use this contract</button>
      </div>`), true);

    $("#pasteBox").focus();
    $("#pasteBack").addEventListener("click", () => openTemplateSetup(onDone));
    $("#pasteUse").addEventListener("click", () => {
      const parsed = parsePastedContract($("#pasteBox").value);
      if (!parsed) { toast("Paste your contract in first"); $("#pasteBox").focus(); return; }
      openTemplateEditor(onDone, parsed);
      toast(`Split into ${parsed.sections.length} section${parsed.sections.length === 1 ? "" : "s"} — have a look through`);
    });
  }

  function openTemplateEditor(onDone, startFrom) {
    const template = JSON.parse(JSON.stringify(startFrom || contractTemplate()));
    if (!template.sections.length) template.sections = [{ heading: "", body: "" }];
    let lastFocused = null;

    function body() {
      return `
        <p class="settings-note">
          This is your contract — the wording every new one starts from. Write it the way you write it
          today, and anything in <code>{{double braces}}</code> is filled in per contract, so you only
          write it once.
        </p>

        <div class="merge-chips-hint">
          Click into any section, then tap a placeholder to drop it in where the cursor is:
        </div>
        <div class="merge-chips">
          ${MERGE_FIELDS.map(([k, what]) => `<button type="button" class="merge-chip" data-merge="${k}" title="${escapeHtml(what)}">{{${k}}}</button>`).join("")}
        </div>

        <div class="field full" style="margin-top:14px">
          <label>Contract title</label>
          <input id="tplTitle" value="${escapeHtml(template.title || "")}" placeholder="DJ Services Agreement">
        </div>

        <div id="tplSections">
          ${template.sections.map((sec, i) => `
            <div class="tpl-section" data-i="${i}">
              <div class="tpl-head">
                <span class="tpl-num">${i + 1}</span>
                <input class="tpl-heading" data-i="${i}" value="${escapeHtml(sec.heading || "")}" placeholder="Section heading">
                <button type="button" class="remove-line" data-tpl-up="${i}" title="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
                <button type="button" class="remove-line" data-tpl-down="${i}" title="Move down" ${i === template.sections.length - 1 ? "disabled" : ""}>↓</button>
                <button type="button" class="remove-line" data-tpl-del="${i}" title="Remove section">✕</button>
              </div>
              <textarea class="tpl-body" data-i="${i}" rows="6" placeholder="The wording for this section…">${escapeHtml(sec.body || "")}</textarea>
            </div>`).join("")}
        </div>

        <button type="button" class="btn btn-sm btn-ghost" id="tplAdd">+ Add a section</button>

        <div class="modal-actions" style="flex-wrap:wrap">
          <button type="button" class="btn btn-danger" id="tplReset">Start over</button>
          <button type="button" class="btn" id="tplCancel">Cancel</button>
          <button type="button" class="btn btn-primary" id="tplSave">Save template</button>
        </div>`;
    }

    function mount() {
      openModal(modalShell("Your contract template", body()), true);

      $("#tplTitle").addEventListener("input", e => { template.title = e.target.value; });
      $$(".tpl-heading").forEach(el => el.addEventListener("input", () => {
        template.sections[Number(el.dataset.i)].heading = el.value;
      }));
      $$(".tpl-body").forEach(el => {
        el.addEventListener("input", () => { template.sections[Number(el.dataset.i)].body = el.value; });
        el.addEventListener("focus", () => { lastFocused = el; });
      });

      // Drop a placeholder in at the cursor of whichever section was
      // last being written in.
      $$(".merge-chip").forEach(chip => chip.addEventListener("click", () => {
        const el = lastFocused && document.body.contains(lastFocused) ? lastFocused : $(".tpl-body");
        if (!el) return;
        const token = `{{${chip.dataset.merge}}}`;
        const at = el.selectionStart ?? el.value.length;
        el.value = el.value.slice(0, at) + token + el.value.slice(el.selectionEnd ?? at);
        template.sections[Number(el.dataset.i)].body = el.value;
        el.focus();
        el.setSelectionRange(at + token.length, at + token.length);
        lastFocused = el;
      }));
      $$("[data-tpl-del]").forEach(b => b.addEventListener("click", () => {
        template.sections.splice(Number(b.dataset.tplDel), 1);
        if (!template.sections.length) template.sections.push({ heading: "", body: "" });
        mount();
      }));
      $$("[data-tpl-up]").forEach(b => b.addEventListener("click", () => {
        const i = Number(b.dataset.tplUp);
        [template.sections[i - 1], template.sections[i]] = [template.sections[i], template.sections[i - 1]];
        mount();
      }));
      $$("[data-tpl-down]").forEach(b => b.addEventListener("click", () => {
        const i = Number(b.dataset.tplDown);
        [template.sections[i + 1], template.sections[i]] = [template.sections[i], template.sections[i + 1]];
        mount();
      }));
      $("#tplAdd").addEventListener("click", () => {
        template.sections.push({ heading: "", body: "" });
        mount();
      });
      $("#tplReset").addEventListener("click", () => {
        if (!confirm("Start this template again from scratch? Contracts you've already created keep their own wording.")) return;
        openTemplateSetup(onDone);
      });
      $("#tplCancel").addEventListener("click", () => (onDone ? onDone() : closeModal()));
      $("#tplSave").addEventListener("click", () => {
        state.settings.contractTemplate = {
          title: (template.title || "DJ Services Agreement").trim(),
          sections: template.sections
            .map(sec => ({ heading: (sec.heading || "").trim(), body: (sec.body || "").trim() }))
            .filter(sec => sec.heading || sec.body),
        };
        save();
        render();
        toast("Template saved — new contracts will use it");
        if (onDone) onDone(); else closeModal();
      });
    }

    mount();
  }

  /* ---------- Option helpers ---------- */

  function eventOptionsAll(selectedId) {
    return [...state.events]
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
      .map(e => `<option value="${e.id}" ${e.id === selectedId ? "selected" : ""}>${escapeHtml(e.title)} — ${escapeHtml(fmtGigDates(e))}</option>`)
      .join("");
  }

  function invoiceOptions(selectedId) {
    return [...state.invoices]
      .sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""))
      .map(i => `<option value="${i.id}" ${i.id === selectedId ? "selected" : ""}>${escapeHtml(i.number)} — ${escapeHtml(clientName(i.clientId))} (${money(invTotal(i))})</option>`)
      .join("");
  }

  /* ================= API KEYS =================
     A key lets something else — an agent, a script, another service —
     read and write this account through the deployed API. Only the
     SHA-256 of a key is ever stored, so the list below can show which
     keys exist and when they were last used without anyone, including
     this app, being able to recover one. The key itself is shown once
     and never again. */

  const API_KEYS = "apiKeys";

  function apiKeysReady() { return !!(cloud.user && cloud.db && cloud.fs); }

  // Secure-context only, which GitHub Pages is and file:// is not.
  function canMintKeys() {
    return apiKeysReady() && !!(window.crypto && crypto.subtle && crypto.getRandomValues);
  }

  function mintKeyValue() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const raw = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `djcf_${raw}`;
  }

  async function hashKeyValue(value) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  }

  async function listApiKeys() {
    if (!apiKeysReady()) return [];
    const { collection, query, where, getDocs } = cloud.fs;
    const snap = await getDocs(query(collection(cloud.db, API_KEYS), where("uid", "==", cloud.user.uid)));
    const keys = [];
    snap.forEach(d => keys.push({ hash: d.id, ...d.data() }));
    return keys.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  }

  async function createApiKey(name, scopes) {
    const value = mintKeyValue();
    const hash = await hashKeyValue(value);
    await cloud.fs.setDoc(cloud.fs.doc(cloud.db, API_KEYS, hash), {
      uid: cloud.user.uid,
      name: (name || "Untitled key").trim().slice(0, 60),
      scopes,
      createdAt: new Date().toISOString(),
      revokedAt: "",
      lastUsedAt: null,
    });
    return value;
  }

  async function revokeApiKey(hash) {
    await cloud.fs.setDoc(cloud.fs.doc(cloud.db, API_KEYS, hash),
      { revokedAt: new Date().toISOString() }, { merge: true });
  }

  async function deleteApiKey(hash) {
    await cloud.fs.deleteDoc(cloud.fs.doc(cloud.db, API_KEYS, hash));
  }

  function fmtStampShort(value) {
    if (!value) return "never";
    const d = value && value.toDate ? value.toDate() : new Date(value);
    if (isNaN(d)) return "never";
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }

  async function renderApiCard() {
    const card = document.getElementById("apiCard");
    if (!card) return;

    if (!apiKeysReady()) {
      card.innerHTML = `
        <div class="card-title">🔌 API access</div>
        <p class="settings-note">
          Sign in and the keys for connecting an agent or another service to this account appear here.
        </p>`;
      return;
    }

    let keys = [];
    let failed = "";
    try { keys = await listApiKeys(); }
    catch (e) { console.warn("Could not list API keys", e); failed = e.message || "Could not load your keys"; }
    if (!document.getElementById("apiCard")) return;   // navigated away

    const base = (state.settings.apiBaseUrl || "").trim();
    const live = keys.filter(k => !k.revokedAt).length;

    card.innerHTML = `
      <div class="card-title">🔌 API access</div>
      <p class="settings-note">
        A key lets an agent or another service read and write this account through your deployed API —
        the same clients, gigs and invoices you see here. Only a fingerprint of each key is stored, so a
        key is shown once when you create it and can never be read back.
      </p>

      ${failed ? `<div class="gmail-hint">⚠️ ${escapeHtml(failed)} — the Firestore rules may not be published yet.</div>` : ""}

      <div class="form-grid">
        <div class="field full"><label>Your API address
          <span class="field-hint">— printed by <code>firebase deploy</code>; used for the examples below</span></label>
          <input id="apiBaseUrl" value="${escapeHtml(base)}" placeholder="https://api-abc123-uc.a.run.app">
        </div>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;align-items:center">
        <button class="btn" id="saveApiBase">Save address</button>
        <button class="btn btn-primary" id="newApiKey" ${canMintKeys() ? "" : "disabled"}>+ Create a key</button>
        <span class="settings-note" style="margin:0">
          ${live ? `${live} key${live === 1 ? "" : "s"} in use` : "No keys yet"}
        </span>
      </div>
      ${canMintKeys() ? "" : `<div class="gmail-hint">Creating keys needs the app served over https — open it from your site rather than a file.</div>`}

      ${keys.length ? `<div class="table-wrap" style="margin-top:14px"><table>
        <thead><tr><th>Name</th><th>Can</th><th>Created</th><th>Last used</th><th></th></tr></thead>
        <tbody>
          ${keys.map(k => `<tr class="${k.revokedAt ? "key-dead" : ""}">
            <td>${escapeHtml(k.name || "Untitled")}${k.revokedAt ? ` <span class="pdf-tag">REVOKED</span>` : ""}</td>
            <td class="nowrap">${(k.scopes || []).includes("write") ? "read &amp; write" : "read"}</td>
            <td class="nowrap">${escapeHtml(fmtStampShort(k.createdAt))}</td>
            <td class="nowrap">${escapeHtml(fmtStampShort(k.lastUsedAt))}</td>
            <td class="right nowrap">
              ${k.revokedAt
                ? `<button class="btn btn-sm" data-key-del="${escapeHtml(k.hash)}">Remove</button>`
                : `<button class="btn btn-sm btn-danger" data-key-revoke="${escapeHtml(k.hash)}">Revoke</button>`}
            </td>
          </tr>`).join("")}
        </tbody></table></div>` : ""}

      ${base && live ? `<div class="notes-box" style="margin-top:14px">
        <strong>Try it</strong><br>
        <code>curl -H "Authorization: Bearer YOUR_KEY" ${escapeHtml(base.replace(/\/$/, ""))}/v1/summary</code>
      </div>` : ""}`;

    $("#saveApiBase", card).addEventListener("click", () => {
      commitSettingsRef?.();
      const raw = $("#apiBaseUrl", card).value.trim();
      if (raw && !/^https:\/\/\S+$/.test(raw)) { toast("That should be the full https:// address"); return; }
      state.settings.apiBaseUrl = raw;
      save();
      renderApiCard();
      toast(raw ? "API address saved" : "API address cleared");
    });

    $("#newApiKey", card)?.addEventListener("click", () => openApiKeyForm());

    $$("[data-key-revoke]", card).forEach(b => b.addEventListener("click", async () => {
      if (!confirm("Revoke this key? Anything using it stops working immediately.")) return;
      b.disabled = true;
      try { await revokeApiKey(b.dataset.keyRevoke); await renderApiCard(); toast("Key revoked"); }
      catch (e) { console.warn(e); b.disabled = false; toast(e.message || "Could not revoke it"); }
    }));

    $$("[data-key-del]", card).forEach(b => b.addEventListener("click", async () => {
      if (!confirm("Remove this revoked key from the list?")) return;
      b.disabled = true;
      try { await deleteApiKey(b.dataset.keyDel); await renderApiCard(); toast("Key removed"); }
      catch (e) { console.warn(e); b.disabled = false; toast(e.message || "Could not remove it"); }
    }));
  }

  function openApiKeyForm() {
    openModal(modalShell("New API key", `
      <form id="apiKeyForm">
        <p class="settings-note">
          Give the key a name you'll recognise later — what it's for, rather than what it does.
        </p>
        <div class="form-grid">
          <div class="field full"><label>What is this key for? *</label>
            <input name="name" required placeholder="e.g. Booking agent" maxlength="60">
          </div>
        </div>
        <div class="section-label">What may it do?</div>
        <label class="comp-toggle wraps" style="font-size:13.5px">
          <input type="radio" name="scope" value="write" checked> Read and write — add clients, raise invoices, record payments
        </label>
        <label class="comp-toggle wraps" style="font-size:13.5px;margin-top:8px">
          <input type="radio" name="scope" value="read"> Read only — answer questions, change nothing
        </label>
        <div class="modal-actions">
          <button type="button" class="btn" id="apiKeyCancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Create the key</button>
        </div>
      </form>`));

    $("#apiKeyCancel").addEventListener("click", closeModal);
    $("#apiKeyForm").addEventListener("submit", async e => {
      e.preventDefault();
      const btn = $("#apiKeyForm button[type=submit]");
      const fd = Object.fromEntries(new FormData(e.target).entries());
      if (!String(fd.name || "").trim()) { toast("Give the key a name"); return; }
      btn.disabled = true;
      btn.textContent = "Creating…";
      try {
        const scopes = fd.scope === "read" ? ["read"] : ["read", "write"];
        const value = await createApiKey(fd.name, scopes);
        showApiKeyOnce(value, scopes);
      } catch (err) {
        console.warn(err);
        btn.disabled = false;
        btn.textContent = "Create the key";
        toast(err.message || "Could not create the key — are the Firestore rules published?");
      }
    });
  }

  function showApiKeyOnce(value, scopes) {
    const base = (state.settings.apiBaseUrl || "").trim().replace(/\/$/, "") || "https://YOUR-API-ADDRESS";
    openModal(modalShell("Your new key", `
      <div class="notes-box" style="margin-bottom:14px">
        <strong>Copy it now.</strong> Only a fingerprint is stored, so this is the one and only time
        it can be shown. If it's lost, revoke it and make another.
      </div>
      <div class="field full">
        <label>API key${scopes.includes("write") ? "" : " (read only)"}</label>
        <input id="apiKeyValue" readonly value="${escapeHtml(value)}">
      </div>
      <div class="booking-actions">
        <button class="btn btn-primary" id="copyApiKey">🔗 Copy key</button>
      </div>
      <div class="notes-box" style="margin-top:14px">
        <strong>Point your agent at this</strong><br>
        <code>curl -H "Authorization: Bearer ${escapeHtml(value)}" \\<br>&nbsp;&nbsp;${escapeHtml(base)}/v1/summary</code>
      </div>
      <div class="modal-actions">
        <button class="btn btn-primary" id="apiKeyDone">Done</button>
      </div>`));

    $("#copyApiKey").addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(value); toast("Key copied 🔑"); }
      catch {
        const input = $("#apiKeyValue");
        input.focus(); input.select();
        toast("Press Ctrl/Cmd+C to copy");
      }
    });
    $("#apiKeyDone").addEventListener("click", () => {
      closeModal();
      if (currentView === "settings") renderApiCard();
    });
  }

  /* ================= LIVE SHARE LINK (quotes & invoices) ==============
     Sharing publishes a client-safe copy of one invoice to its own
     public Firestore document, which quote.html reads through an
     unguessable link. Every later edit re-publishes it, so the client
     keeps looking at the current numbers without anything being
     re-sent. Only the fields a client should see are copied across:
     the link can be forwarded, so their own contact details stay out. */

  const SHARE_COLLECTION = "shared";
  const SHARE_DOC_LIMIT = 900000;    // Firestore caps a document at 1 MB
  const SHARE_LOGO_LIMIT = 200000;   // a logo bigger than this isn't worth the space

  let sharePushTimer = null;
  // invoice id → the last payload published, so an unchanged invoice
  // never costs a write.
  const sharePublished = new Map();

  function shareActive(inv) { return !!(inv && inv.share && inv.share.id && !inv.share.revokedAt); }

  // Long and random: the link itself is the only thing guarding the page.
  function newShareId() {
    const bytes = new Uint8Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
  }

  function shareUrl(shareId) {
    return new URL(`quote.html?q=${encodeURIComponent(shareId)}`, location.href).href;
  }

  function shareDocRef(shareId) {
    if (!cloud.db || !cloud.fs || !cloud.user) return null;
    return cloud.fs.doc(cloud.db, SHARE_COLLECTION, shareId);
  }

  // Sharing rides on the cloud account: without one there is nowhere
  // for the client's page to read from.
  function canShare() { return !!(cloud.user && cloud.db && cloud.fs); }

  function sharePayload(inv) {
    const s = state.settings;
    const c = clientById(inv.clientId);
    const ev = inv.eventId ? eventById(inv.eventId) : null;

    const groups = (inv.groups || [])
      .filter(g => g.name || (g.items || []).length)
      .map(g => ({
        name: g.name || "",
        total: groupSum(g),
        allComp: (g.items || []).length > 0 && !(g.items || []).some(it => !isIncluded(it)),
        items: (g.items || []).filter(it => it.name).map(it => ({
          name: it.name,
          qty: Number(it.qty) || 1,
          price: Number(it.price) || 0,
          comp: isIncluded(it),
          amount: itemAmount(it),
          details: (it.details || []).filter(d => d.name).map(d => ({
            name: d.name, qty: Number(d.qty) || 1,
          })),
        })),
      }));

    return {
      v: 1,
      ownerUid: cloud.user.uid,
      revoked: false,
      currency: s.currency || "USD",
      business: {
        name: s.businessName || "",
        ownerName: s.ownerName || "",
        logoText: s.logoText || "",
        // A huge inline logo would blow the document limit for no gain.
        logoImg: s.logoImg && s.logoImg.length <= SHARE_LOGO_LIMIT ? s.logoImg : "",
        address: s.address || "",
        phone: s.phone || "",
        email: s.email || "",
      },
      doc: {
        heading: inv.status === "draft" ? "Quote" : "Invoice",
        uploaded: isUploaded(inv),
        fileName: (inv.file && inv.file.name) || "",
        number: inv.number || "",
        status: invStatus(inv),
        issueDate: inv.issueDate || "",
        dueDate: inv.dueDate || "",
        paidDate: inv.paidDate || "",
        // Deliberately no client email or phone: the link may be forwarded.
        billTo: [
          c && c.name, c && c.company,
          ev ? `${ev.title} — ${fmtGigDates(ev)}` : "",
          ev && ev.venue,
        ].filter(Boolean),
        groups,
        discounts: (inv.discounts || []).map(d => ({
          name: d.name || "Discount", amount: Math.abs(Number(d.amount) || 0),
        })),
        payments: (inv.payments || []).map(p => ({
          date: p.date || "", note: p.note || "Payment",
          method: p.method || "", amount: Number(p.amount) || 0,
        })),
        taxRate: Number(inv.taxRate) || 0,
        tax: invTax(inv),
        subtotal: invSubtotal(inv),
        discountTotal: invDiscountTotal(inv),
        total: invTotal(inv),
        paid: invPaid(inv),
        balance: invBalance(inv),
        fullyPaid: isFullyPaid(inv) && invPaid(inv) > 0,
        notes: inv.notes || "",
        hotelText: inv.hotelEnabled ? (inv.hotelText || "") : "",
        paymentInstructions: s.paymentInstructions || "",
      },
    };
  }

  async function publishShare(inv) {
    if (!shareActive(inv) || !canShare()) return false;

    const payload = sharePayload(inv);
    const fingerprint = JSON.stringify(payload);
    if (sharePublished.get(inv.id) === fingerprint) return true;   // nothing changed

    const body = { ...payload, updatedAt: cloud.fs.serverTimestamp(), updatedAtMs: Date.now() };
    if (fingerprint.length > SHARE_DOC_LIMIT) {
      body.business = { ...body.business, logoImg: "" };
      if (JSON.stringify(body).length > SHARE_DOC_LIMIT) {
        throw new Error("This invoice is too large to share — a big logo image is the usual cause.");
      }
    }
    await cloud.fs.setDoc(shareDocRef(inv.share.id), body);
    sharePublished.set(inv.id, fingerprint);
    return true;
  }

  // Called from save(): any edit anywhere — line items, a new deposit,
  // even the business name in Settings — refreshes every live link.
  function queueSharePush() {
    if (!canShare() || !state.invoices.some(shareActive)) return;
    clearTimeout(sharePushTimer);
    sharePushTimer = setTimeout(pushShares, 1200);
  }

  async function pushShares() {
    for (const inv of state.invoices.filter(shareActive)) {
      try { await publishShare(inv); }
      catch (e) { console.warn("Could not refresh a live link", e); }
    }
  }

  // Firestore queues a write until it can reach the server, so its
  // promise can sit unresolved for a long time on a bad connection.
  // The write still lands; the UI just shouldn't wait forever for it.
  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = new Error("Still saving…");
        err.queued = true;
        reject(err);
      }, ms);
      promise.then(v => { clearTimeout(timer); resolve(v); },
                   e => { clearTimeout(timer); reject(e); });
    });
  }

  // Resolves to true when the link is live, false when the write is
  // queued and will land as soon as there's a connection.
  async function createShare(inv) {
    if (!navigator.onLine) throw new Error("You're offline — reconnect to create a live link.");
    inv.share = { id: newShareId(), createdAt: new Date().toISOString() };
    sharePublished.delete(inv.id);
    try {
      await withTimeout(publishShare(inv), 12000);
    } catch (e) {
      if (!e.queued) { delete inv.share; throw e; }   // never advertise a link that isn't coming
      save();
      return false;
    }
    save();
    return true;
  }

  // The document is overwritten with a tombstone rather than deleted, so
  // an old link explains itself instead of looking broken.
  async function revokeShare(inv) {
    if (!inv.share || !inv.share.id) return true;
    let live = true;
    if (canShare()) {
      try {
        await withTimeout(cloud.fs.setDoc(shareDocRef(inv.share.id), {
          v: 1, ownerUid: cloud.user.uid, revoked: true,
          updatedAt: cloud.fs.serverTimestamp(), updatedAtMs: Date.now(),
        }), 12000);
      } catch (e) {
        if (!e.queued) throw e;
        live = false;      // queued: the link goes dark once we're back online
      }
    }
    inv.share = { ...inv.share, revokedAt: new Date().toISOString() };
    sharePublished.delete(inv.id);
    save();
    return live;
  }

  // Used when an invoice is deleted: a dead link is better than one
  // showing numbers that no longer exist, but a failure here must not
  // block the delete.
  async function retireShare(inv) {
    if (!shareActive(inv)) return;
    try { await revokeShare(inv); }
    catch (e) { console.warn("Could not switch off the live link", e); }
  }

  function shareEmailSubject(inv) {
    const s = state.settings;
    const what = inv.status === "draft" ? "quote" : "invoice";
    return `Your ${what} from ${s.businessName} — ${inv.number}`;
  }

  function shareEmailText(inv, url) {
    const s = state.settings;
    const c = clientById(inv.clientId);
    const what = inv.status === "draft" ? "quote" : "invoice";
    return [
      `Hi ${c ? c.name.split(" ")[0] : "there"},`,
      ``,
      `Here is your ${what} from ${s.businessName}:`,
      url,
      ``,
      `That page stays up to date — if we change anything, or once a payment lands, it updates itself. No need to wait for a new email.`,
      ``,
      invPaid(inv) > 0
        ? `${what === "quote" ? "Quote" : "Invoice"} total ${money(invTotal(inv))} · received ${money(invPaid(inv))} · balance ${money(Math.max(0, invBalance(inv)))}`
        : `Total: ${money(invTotal(inv))}`,
      ``,
      `Thank you!`,
      s.ownerName || s.businessName,
      s.phone || "",
    ].join("\n");
  }

  function shareEmailHtml(inv, url) {
    const s = state.settings;
    const c = clientById(inv.clientId);
    const what = inv.status === "draft" ? "quote" : "invoice";
    return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#222;">
      <div style="max-width:560px;margin:0 auto;background:#fff;">
        <div style="background:#111;color:#fff;padding:26px 32px;">
          <div style="font-size:12px;color:#bbb;letter-spacing:1px;">${escapeHtml(s.businessName)}</div>
          <div style="font-size:27px;font-weight:300;">Your ${what} — ${escapeHtml(inv.number)}</div>
        </div>
        <div style="padding:24px 32px 6px;font-size:15px;line-height:1.6;">
          Hi ${escapeHtml(c ? c.name.split(" ")[0] : "there")},<br><br>
          Here is your ${what}. It's a live page — if anything changes, or once a payment lands, it updates itself.
        </div>
        <p style="margin:22px 32px;">
          <a href="${escapeHtml(url)}" style="background:#e85d26;color:#fff;text-decoration:none;font-weight:bold;padding:13px 26px;border-radius:8px;display:inline-block;font-size:15px;">View your ${what}</a>
        </p>
        <div style="padding:0 32px;font-size:12.5px;color:#777;line-height:1.6;">Or paste this into your browser:<br>
          <a href="${escapeHtml(url)}" style="color:#e85d26;">${escapeHtml(url)}</a>
        </div>
        <div style="padding:18px 32px;font-size:14px;color:#333;">
          ${invPaid(inv) > 0
            ? `Total ${money(invTotal(inv))} &nbsp;·&nbsp; received ${money(invPaid(inv))} &nbsp;·&nbsp; <strong>balance ${money(Math.max(0, invBalance(inv)))}</strong>`
            : `<strong>Total: ${money(invTotal(inv))}</strong>`}
        </div>
        <div style="padding:6px 32px 28px;font-size:13px;color:#555;line-height:1.7;">
          Thank you!<br><strong>${escapeHtml(s.ownerName || s.businessName)}</strong><br>
          ${escapeHtml(s.phone || "")}<br>${escapeHtml(s.email || "")}
        </div>
      </div>
    </body></html>`;
  }

  function openShareLinkModal(invId) {
    const inv = invoiceById(invId);
    if (!inv) return;
    const what = inv.status === "draft" ? "quote" : "invoice";

    if (!canShare()) {
      openModal(modalShell("A live link needs your account", `
        <p class="settings-note">
          The client's page reads this ${what} from your cloud account — that's what keeps it live.
          Sign in (or turn on cloud sync in Settings) and the link shows up here.
        </p>
        <div class="modal-actions">
          <button class="btn" id="shareBack">Back to the invoice</button>
          <button class="btn btn-primary" id="shareSettings">Open Settings</button>
        </div>`));
      $("#shareBack").addEventListener("click", () => openInvoiceDetail(invId));
      $("#shareSettings").addEventListener("click", () => { closeModal(); go("settings"); });
      return;
    }

    const c = clientById(inv.clientId);
    const active = shareActive(inv);
    const url = active ? shareUrl(inv.share.id) : "";
    const gmailPossible = !!(c && c.email && (canUseAccountForGmail() || state.settings.googleClientId));

    if (!active) {
      openModal(modalShell(`Share this ${what} live`, `
        <p class="settings-note">
          This creates a private page for ${c ? escapeHtml(c.name) : "your client"} at a link only they get.
          Every change you make here — new line items, a different price, a deposit you record —
          shows up on their page straight away, so you never have to re-send a ${what}.
        </p>
        <div class="notes-box" style="margin-top:12px">
          They'll see the ${what} itself and what's still owed. They won't see your other clients,
          your gig notes, or anything else in here.
        </div>
        <div class="modal-actions">
          <button class="btn" id="shareCancel">Cancel</button>
          <button class="btn btn-primary" id="shareCreate">🔗 Create the live link</button>
        </div>`));

      $("#shareCancel").addEventListener("click", () => openInvoiceDetail(invId));
      $("#shareCreate").addEventListener("click", async () => {
        const btn = $("#shareCreate");
        btn.disabled = true;
        btn.textContent = "Creating…";
        try {
          const live = await createShare(inv);
          render();
          openShareLinkModal(invId);
          toast(live ? "Live link ready 🔗" : "Link created — it goes live once your connection catches up");
        } catch (e) {
          console.warn(e);
          btn.disabled = false;
          btn.textContent = "🔗 Create the live link";
          toast(e.message || "Could not create the link — check your connection");
        }
      });
      return;
    }

    openModal(modalShell(`Live ${what} link`, `
      <p class="settings-note">
        Send this to ${c ? escapeHtml(c.name) : "your client"}. The page updates itself every time you
        change this ${what}, so the link only ever needs to go out once.
      </p>

      <div class="field full">
        <label>Their link</label>
        <input id="shareUrlInput" readonly value="${escapeHtml(url)}">
      </div>

      <div class="booking-actions">
        <button class="btn" id="copyShareLink">🔗 Copy link</button>
        ${c && c.email ? `<button class="btn" id="mailShareLink">✉️ Email (mail app)</button>` : ""}
        ${gmailPossible ? `<button class="btn btn-primary" id="gmailShareLink">📨 Send via Gmail</button>` : ""}
        <button class="btn" id="previewShareLink">👁 See what they see</button>
      </div>

      ${!(c && c.email) ? `<div class="gmail-hint">This client has no email on file — copy the link and text it to them, or add an email address first.</div>` : ""}

      ${c && c.email && plannerEmail(c)
        ? `<div class="gmail-hint">📋 ${escapeHtml(plannerLabel(c))} is copied when you send this.</div>` : ""}

      <div class="share-stop">
        <button class="btn btn-sm btn-danger" id="stopShareLink">Stop sharing</button>
        <span class="hint">Switches the link off. Anyone who still has it sees a short "no longer available" note.</span>
      </div>

      <div class="modal-actions">
        <button class="btn" id="shareDone">Done</button>
      </div>`));

    $("#shareDone").addEventListener("click", () => openInvoiceDetail(invId));

    $("#copyShareLink").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(url);
        toast("Link copied 🔗");
      } catch {
        const input = $("#shareUrlInput");
        input.focus();
        input.select();
        toast("Press Ctrl/Cmd+C to copy");
      }
    });

    $("#previewShareLink").addEventListener("click", () => window.open(url, "_blank", "noopener"));

    $("#mailShareLink")?.addEventListener("click", () => {
      window.location.href = `mailto:${encodeURIComponent(c.email)}?subject=${encodeURIComponent(shareEmailSubject(inv))}${ccParam(c)}&body=${encodeURIComponent(shareEmailText(inv, url))}`;
      toast("Opening your mail app…");
    });

    $("#gmailShareLink")?.addEventListener("click", async () => {
      const btn = $("#gmailShareLink");
      btn.disabled = true;
      try {
        if (!hasGoogleScope(GMAIL_SCOPE)) { toast("Connecting to Gmail…"); await ensureGoogleScope(GMAIL_SCOPE); }
        toast("Sending…");
        const send = () => gmailSend(c.email, shareEmailSubject(inv), shareEmailHtml(inv, url), null, moneyCc(c));
        try {
          await send();
        } catch (err) {
          if (!err || !err.expired) throw err;
          await ensureGoogleScope(GMAIL_SCOPE);
          await send();
        }
        if (inv.status === "draft") { inv.status = "sent"; save(); render(); }
        closeModal();
        toast(`Link sent to ${c.email}${plannerEmail(c) ? `, copied to ${plannerEmail(c)}` : ""} 🔗`);
      } catch (err) {
        console.warn(err);
        btn.disabled = false;
        if (err && (err.setupNeeded || err.needsConsent)) showGoogleProblem(err, "Gmail");
        else toast(err.message || "Could not send — try the mail app instead");
      }
    });

    $("#stopShareLink").addEventListener("click", async () => {
      if (!confirm("Switch this link off? The client will no longer be able to open it.")) return;
      const btn = $("#stopShareLink");
      btn.disabled = true;
      try {
        const done = await revokeShare(inv);
        render();
        toast(done ? "Link switched off" : "Link switched off — it stops working once you're back online");
        openInvoiceDetail(invId);
      } catch (e) {
        console.warn(e);
        btn.disabled = false;
        toast(e.message || "Could not switch the link off — check your connection");
      }
    });
  }

  /* ================= ATTACHMENTS (uploaded invoice PDFs) =================
     Files are cached in IndexedDB on the device and, when small enough,
     mirrored to their own Firestore document so they follow the account
     to other devices. The main data document only ever holds metadata. */

  const ATTACH_DB = "djclientflow-files";
  const ATTACH_STORE = "files";
  const SYNC_FILE_LIMIT = 700 * 1024;        // base64 of this still fits one Firestore doc
  const MAX_FILE_SIZE = 10 * 1024 * 1024;

  let attachDbPromise = null;
  function attachDb() {
    if (attachDbPromise) return attachDbPromise;
    attachDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(ATTACH_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(ATTACH_STORE)) db.createObjectStore(ATTACH_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return attachDbPromise;
  }

  function idbRun(mode, fn) {
    return attachDb().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(ATTACH_STORE, mode);
      const req = fn(tx.objectStore(ATTACH_STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }

  function fileDocRef(fileId) {
    if (!cloud.user || !cloud.db || !cloud.fs) return null;
    return cloud.fs.doc(cloud.db, "djclientflow", cloud.user.uid, "files", fileId);
  }

  // rec: { name, type, size, data } where data is base64 without the data: prefix
  async function saveAttachment(fileId, rec) {
    let cached = true;
    try { await idbRun("readwrite", store => store.put(rec, fileId)); }
    catch (e) { cached = false; console.warn("Could not cache file locally", e); }

    const ref = fileDocRef(fileId);
    // null means "no account to sync to", which is different from
    // "should have synced but didn't" — only the latter is worth flagging.
    let synced = ref ? false : null;
    if (ref && rec.size <= SYNC_FILE_LIMIT) {
      try { await cloud.fs.setDoc(ref, rec); synced = true; }
      catch (e) { console.warn("Could not sync file to the cloud", e); }
    }
    return { cached, synced };
  }

  async function loadAttachment(fileId) {
    try {
      const local = await idbRun("readonly", store => store.get(fileId));
      if (local) return local;
    } catch (e) { console.warn("Local file read failed", e); }

    const ref = fileDocRef(fileId);
    if (!ref) return null;
    try {
      const snap = await cloud.fs.getDoc(ref);
      if (!snap.exists()) return null;
      const rec = snap.data();
      try { await idbRun("readwrite", store => store.put(rec, fileId)); } catch { /* cache is optional */ }
      return rec;
    } catch (e) {
      console.warn("Cloud file read failed", e);
      return null;
    }
  }

  async function deleteAttachment(fileId) {
    try { await idbRun("readwrite", store => store.delete(fileId)); } catch { /* ignore */ }
    const ref = fileDocRef(fileId);
    if (ref) { try { await cloud.fs.deleteDoc(ref); } catch (e) { console.warn(e); } }
  }

  function attachmentBlob(rec) {
    const bin = atob(rec.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: rec.type || "application/pdf" });
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  function fmtBytes(n) {
    if (!n) return "0 KB";
    return n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  // Blob URLs opened for a preview are revoked when the modal closes.
  let openObjectUrls = [];
  function trackObjectUrl(url) { openObjectUrls.push(url); return url; }
  function releaseObjectUrls() {
    openObjectUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch { /* ignore */ } });
    openObjectUrls = [];
  }

  /* ================= CLOUD SYNC (Firebase) =================
     One document per signed-in user holds the whole database.
     Firestore's realtime listener keeps every device in step and
     its offline cache means the app keeps working with no signal. */

  const FIREBASE_VERSION = "10.12.5";
  const DEVICE_KEY = "djclientflow.deviceId";
  const LINKED_KEY = "djclientflow.linkedUid";
  const PRELINK_BACKUP_KEY = BASE_KEY + ".prelink-backup";
  // Where a copy is kept when the cloud copy is about to replace what
  // is on this device, so an overwrite is never the end of the story.
  const RESCUE_KEY = BASE_KEY + ".rescue";
  const CLOUD_DOC_LIMIT = 900000; // Firestore caps a document at 1 MB.

  let deviceId = localStorage.getItem(DEVICE_KEY);
  if (!deviceId) { deviceId = uid(); localStorage.setItem(DEVICE_KEY, deviceId); }

  const cloud = {
    status: "off", // off | connecting | signed-out | live | error
    user: null, error: "", lastSyncedAt: null,
    auth: null, db: null, docRef: null, unsub: null,
    fs: null, authMod: null, applyingRemote: false, pushTimer: null, booted: false,
  };

  // Settings that stay on this device: the Firebase keys are needed
  // *before* sync can start, so they must never arrive from the cloud.
  const LOCAL_ONLY_SETTINGS = ["firebaseConfig"];

  // A config baked into firebase-config.js turns the app into a
  // multi-user product: everyone signs into their own account.
  function hostedConfig() {
    const c = window.DJCF_FIREBASE_CONFIG;
    if (!c || !c.apiKey || String(c.apiKey).startsWith("YOUR_")) return null;
    return c;
  }
  function accountsMode() { return !!hostedConfig(); }
  function activeConfig() { return hostedConfig() || state.settings.firebaseConfig || null; }

  function firebaseConfigured() {
    const c = activeConfig();
    return !!(c && c.apiKey && c.projectId && c.appId);
  }

  const appInfo = () => ({
    productName: "DJ ClientFlow",
    tagline: "Clients, gigs and invoices — all in one place.",
    ...(window.DJCF_APP_INFO || {}),
  });

  // Accepts the config block copied straight out of the Firebase console.
  function parseFirebaseConfig(text) {
    const out = {};
    ["apiKey", "authDomain", "projectId", "storageBucket", "messagingSenderId", "appId"].forEach(k => {
      const m = String(text).match(new RegExp(k + "\\s*[:=]\\s*[\"'`]([^\"'`]+)[\"'`]"));
      if (m) out[k] = m[1];
    });
    return out.apiKey && out.projectId && out.appId ? out : null;
  }

  function setCloudStatus(status, error = "") {
    cloud.status = status;
    cloud.error = error;
    refreshCloudUi();
  }

  function cloudLabel() {
    // While anything is still owed to the cloud, say so rather than
    // claiming to be synced.
    if (cloud.user && hasUnpushedWork() && cloud.status !== "error") {
      return navigator.onLine ? "☁️ Saving…" : "☁️ Offline — not saved yet";
    }
    switch (cloud.status) {
      case "live": return navigator.onLine ? "☁️ Synced" : "☁️ Offline — will sync";
      case "connecting": return "☁️ Connecting…";
      case "signed-out": return "☁️ Sign in to sync";
      case "error": return "⚠️ Sync problem";
      default: return "💾 This device only";
    }
  }

  function refreshCloudUi() {
    const el = document.getElementById("cloudStatus");
    if (el) {
      el.textContent = cloudLabel();
      el.className = "cloud-status status-" + cloud.status;
      el.title = cloud.user ? `Signed in as ${cloud.user.email}` : "";
    }

    const box = document.getElementById("accountBox");
    if (box) {
      if (cloud.user) {
        const name = cloud.user.displayName || cloud.user.email || "Your account";
        const initial = (name[0] || "?").toUpperCase();
        box.classList.remove("hidden");
        box.innerHTML = `
          <div class="acct-row">
            <div class="acct-avatar">${escapeHtml(initial)}</div>
            <div class="acct-meta">
              <div class="acct-name">${escapeHtml(name)}</div>
              <div class="acct-email">${escapeHtml(cloud.user.email || "")}</div>
            </div>
          </div>
          <button class="acct-signout" id="sidebarSignOut">Sign out</button>`;
        $("#sidebarSignOut", box).addEventListener("click", cloudSignOut);
      } else if (accountsMode() && isGuest()) {
        box.classList.remove("hidden");
        box.innerHTML = `<button class="acct-signin" id="sidebarSignIn">Sign in to sync →</button>`;
        $("#sidebarSignIn", box).addEventListener("click", () => {
          localStorage.removeItem(GUEST_KEY);
          authMode = "signin";
          showAuthScreen();
        });
      } else {
        box.classList.add("hidden");
        box.innerHTML = "";
      }
    }

    const hint = document.getElementById("sidebarHint");
    if (hint) {
      hint.textContent = cloud.user
        ? "Your data is saved to your account and synced to every device."
        : accountsMode()
          ? "Guest mode — data stays in this browser until you sign in."
          : "Turn on cloud sync in Settings to reach your data from any device.";
    }

    if (currentView === "settings") renderCloudCard();
  }

  async function initCloud() {
    if (!firebaseConfigured()) {
      setCloudStatus("off");
      showApp();
      return;
    }
    setCloudStatus("connecting");
    if (accountsMode() && !isGuest()) showAuthScreen({ loading: true });
    try {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`),
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`),
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`),
      ]);
      cloud.fs = fsMod;
      cloud.authMod = authMod;
      const app = appMod.initializeApp(activeConfig());
      cloud.auth = authMod.getAuth(app);
      // Offline cache: the app still works with no connection and
      // queues writes until it is back.
      try {
        cloud.db = fsMod.initializeFirestore(app, { localCache: fsMod.persistentLocalCache({}) });
      } catch {
        cloud.db = fsMod.getFirestore(app);
      }
      authMod.onAuthStateChanged(cloud.auth, user => {
        cloud.booted = true;
        if (user) onSignedIn(user);
        else onSignedOut();
      });
    } catch (e) {
      console.error("Cloud sync failed to start", e);
      cloud.booted = true;
      setCloudStatus("error", navigator.onLine
        ? "Could not reach the sign-in service. Check the Firebase config."
        : "You're offline — showing the data saved on this device.");
      // Never strand someone behind a login screen that cannot load:
      // fall back to whatever this device already has.
      showApp();
    }
  }

  function onSignedIn(user) {
    const switched = !!(gmailToken && gmailToken.uid && gmailToken.uid !== user.uid);
    cloud.user = user;
    if (switched) disconnectGmail();
    sharePublished.clear();
    const previousKey = storageKey();
    activeUid = user.uid;
    // Load (or start) this account's own local cache before syncing.
    state = load();
    loadBase();
    saveLocal();
    loadGoogleToken();     // this account's Gmail permission, not the last one's
    guestDataPendingImport = localStorage.getItem(GUEST_KEY) === "1" ? previousKey : null;
    localStorage.removeItem(GUEST_KEY);
    showApp();
    go("dashboard");
    startSync(user);
  }

  function onSignedOut() {
    cloud.user = null;
    disconnectGmail();        // never leave one account's mailbox open to the next
    stopSync();
    activeUid = null;
    sharePublished.clear();   // the next account must not inherit this one's "already published"
    watchContracts();         // drops the listeners on the last account's contracts
    setCloudStatus(accountsMode() ? "signed-out" : "off");
    if (accountsMode() && !isGuest()) {
      state = emptyState();   // nothing of the last account stays on screen
      authMode = "signin";
      authValues = { name: "", email: "" };
      showAuthScreen();
    } else {
      state = load();
      showApp();
      render();
    }
  }

  function isGuest() { return localStorage.getItem(GUEST_KEY) === "1"; }

  function continueAsGuest() {
    localStorage.setItem(GUEST_KEY, "1");
    activeUid = null;
    state = load();
    showApp();
    render();
    refreshCloudUi();
    toast("Using this device only — create an account any time to sync");
  }

  async function cloudSignOut() {
    if (!confirm("Sign out? Your data stays safe in your account.")) return;
    localStorage.removeItem(LINKED_KEY);
    localStorage.removeItem(GUEST_KEY);
    try { await cloud.authMod.signOut(cloud.auth); } catch (e) { console.warn(e); }
    if (!accountsMode()) { activeUid = null; state = load(); render(); }
    toast("Signed out");
  }

  function authErrorMessage(e) {
    const map = {
      "auth/invalid-email": "That email address doesn't look right.",
      "auth/missing-password": "Enter your password.",
      "auth/weak-password": "Password needs to be at least 6 characters.",
      "auth/email-already-in-use": "That email already has an account — try signing in instead.",
      "auth/invalid-credential": "Email or password is incorrect.",
      "auth/wrong-password": "Email or password is incorrect.",
      "auth/user-not-found": "No account with that email yet — create one below.",
      "auth/too-many-requests": "Too many attempts. Wait a minute and try again.",
      "auth/popup-closed-by-user": "Sign-in window closed.",
      "auth/popup-blocked": "Your browser blocked the popup — allow popups and retry.",
      "auth/unauthorized-domain": "This site's domain isn't authorized in Firebase → Authentication → Settings → Authorized domains.",
      "auth/operation-not-allowed": "That sign-in method isn't enabled in your Firebase project yet.",
      "auth/network-request-failed": "Network problem — check your connection.",
    };
    return map[e?.code] || e?.message || "Something went wrong. Please try again.";
  }

  /* ---------------- Login screen ---------------- */

  let authMode = "signin"; // signin | signup | reset
  let guestDataPendingImport = null;
  // Kept across re-renders so a wrong password never costs someone
  // the name and email they already typed.
  let authValues = { name: "", email: "" };

  function showApp() {
    const screen = $("#authScreen");
    screen.classList.add("hidden");
    screen.innerHTML = "";        // don't leave a stale login form in the DOM
    authValues = { name: "", email: "" };
    $("#appShell").classList.remove("hidden");
  }

  function showAuthScreen(opts = {}) {
    $("#appShell").classList.add("hidden");
    const screen = $("#authScreen");
    screen.classList.remove("hidden");
    renderAuthScreen(opts);
  }

  function renderAuthScreen({ loading = false, busy = false, error = "", notice = "" } = {}) {
    const info = appInfo();
    const screen = $("#authScreen");

    if (loading) {
      screen.innerHTML = `
        <div class="auth-card">
          <div class="auth-logo">🎧</div>
          <div class="auth-brand">${escapeHtml(info.productName)}</div>
          <div class="auth-loading">Loading…</div>
        </div>`;
      return;
    }

    const isSignup = authMode === "signup";
    const isReset = authMode === "reset";
    const title = isSignup ? "Create your account" : isReset ? "Reset your password" : "Welcome back";
    const cta = isSignup ? "Create account" : isReset ? "Send reset link" : "Sign in";

    screen.innerHTML = `
      <div class="auth-card">
        <div class="auth-logo">🎧</div>
        <div class="auth-brand">${escapeHtml(info.productName)}</div>
        <div class="auth-tagline">${escapeHtml(info.tagline)}</div>

        <div class="auth-title">${title}</div>
        ${error ? `<div class="auth-error">${escapeHtml(error)}</div>` : ""}
        ${notice ? `<div class="auth-notice">${escapeHtml(notice)}</div>` : ""}

        <form id="authForm" novalidate>
          ${isSignup ? `
            <div class="field"><label>Your name</label>
              <input name="name" autocomplete="name" placeholder="DJ RND" value="${escapeHtml(authValues.name)}">
            </div>` : ""}
          <div class="field"><label>Email</label>
            <input name="email" type="email" autocomplete="email" required placeholder="you@email.com" value="${escapeHtml(authValues.email)}">
          </div>
          ${!isReset ? `
            <div class="field"><label>Password</label>
              <input name="password" type="password" required
                     autocomplete="${isSignup ? "new-password" : "current-password"}"
                     placeholder="${isSignup ? "At least 6 characters" : "Your password"}">
            </div>` : ""}
          <button type="submit" class="btn btn-primary auth-submit" ${busy ? "disabled" : ""}>
            ${busy ? "Working…" : cta}
          </button>
        </form>

        ${!isReset ? `
          <div class="auth-divider"><span>or</span></div>
          <button class="btn auth-google" id="authGoogle" ${busy ? "disabled" : ""}>
            <span class="g-mark">G</span> Continue with Google
          </button>` : ""}

        <div class="auth-links">
          ${authMode === "signin" ? `
            <button class="linkish" data-mode="signup">Create an account</button>
            <button class="linkish" data-mode="reset">Forgot password?</button>` : ""}
          ${authMode === "signup" ? `<button class="linkish" data-mode="signin">I already have an account</button>` : ""}
          ${authMode === "reset" ? `<button class="linkish" data-mode="signin">Back to sign in</button>` : ""}
        </div>

        <div class="auth-guest">
          <button class="linkish subtle" id="authGuest">Skip — just use this device</button>
        </div>
      </div>`;

    // Carry typed values through mode switches too.
    const form = $("#authForm", screen);
    form.addEventListener("input", () => {
      authValues.name = form.name?.value ?? authValues.name;
      authValues.email = form.email?.value ?? authValues.email;
    });

    $$("[data-mode]", screen).forEach(b => b.addEventListener("click", () => {
      authMode = b.dataset.mode;
      renderAuthScreen();
    }));
    $("#authGuest", screen).addEventListener("click", continueAsGuest);
    $("#authGoogle", screen)?.addEventListener("click", googleSignIn);
    $("#authForm", screen).addEventListener("submit", submitAuthForm);
  }

  async function submitAuthForm(e) {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.target).entries());
    const email = (fd.email || "").trim();
    const password = fd.password || "";
    authValues = { name: fd.name || "", email };
    const {
      createUserWithEmailAndPassword, signInWithEmailAndPassword,
      sendPasswordResetEmail, updateProfile,
    } = cloud.authMod;

    renderAuthScreen({ busy: true });
    try {
      if (authMode === "reset") {
        await sendPasswordResetEmail(cloud.auth, email);
        authMode = "signin";
        renderAuthScreen({ notice: `Password reset link sent to ${email}. Check your inbox.` });
        return;
      }
      if (authMode === "signup") {
        const cred = await createUserWithEmailAndPassword(cloud.auth, email, password);
        if (fd.name) {
          try { await updateProfile(cred.user, { displayName: fd.name }); } catch { /* non-fatal */ }
          pendingOwnerName = fd.name;
        }
      } else {
        await signInWithEmailAndPassword(cloud.auth, email, password);
      }
      // onAuthStateChanged takes it from here.
    } catch (err) {
      console.warn(err);
      renderAuthScreen({ error: authErrorMessage(err) });
    }
  }

  let pendingOwnerName = "";

  async function googleSignIn() {
    renderAuthScreen({ busy: true });
    try {
      const provider = new cloud.authMod.GoogleAuthProvider();
      await cloud.authMod.signInWithPopup(cloud.auth, provider);
    } catch (err) {
      console.warn(err);
      renderAuthScreen({ error: authErrorMessage(err) });
    }
  }

  // Legacy/self-host path: sign in from Settings without the full gate.
  async function cloudSignIn() {
    if (!firebaseConfigured()) { toast("Add your Firebase config first"); return; }
    if (!cloud.auth) await initCloud();
    if (!cloud.auth) return;
    try {
      await cloud.authMod.signInWithPopup(cloud.auth, new cloud.authMod.GoogleAuthProvider());
      toast("Signed in — your data now syncs ☁️");
    } catch (e) {
      console.warn(e);
      setCloudStatus("signed-out", authErrorMessage(e));
      toast(authErrorMessage(e));
    }
  }

  function stopSync() {
    if (cloud.unsub) { cloud.unsub(); cloud.unsub = null; }
    cloud.docRef = null;
  }

  function startSync(user) {
    const { doc, onSnapshot } = cloud.fs;
    stopSync();
    cloud.docRef = doc(cloud.db, "djclientflow", user.uid);
    let first = true;
    setCloudStatus("connecting");

    cloud.unsub = onSnapshot(cloud.docRef, { includeMetadataChanges: true }, snap => {
      // Skip the echo of our own not-yet-acknowledged write.
      if (snap.metadata.hasPendingWrites) return;
      const data = snap.exists() ? snap.data() : null;

      if (first) {
        first = false;
        reconcileFirstSync(user, data);
        setCloudStatus("live");
        flushCloudPush();     // anything typed while this was connecting
        // Catch up any live client links that changed while this device
        // was offline, or that another device couldn't publish.
        queueSharePush();
        watchContracts();
        return;
      }
      if (!data) return;
      cloud.lastSyncedAt = Date.now();
      // Our own save coming back, or nothing new. Compared by content, not
      // by device: two tabs of one browser are the same device.
      if (cloudBase && SYNC.same(normalised(data), cloudBase)) { setCloudStatus("live"); return; }
      applyRemote(data);
      if (data.deviceId !== deviceId) {
        toast(data.deviceId === "api" ? "Updated through the API ☁️" : "Updated from another device ☁️");
      }
      setCloudStatus("live");
    }, err => {
      console.error("Sync listener failed", err);
      setCloudStatus("error", err?.code === "permission-denied"
        ? "Firestore rules are blocking access — see the README setup step."
        : "Lost connection to the cloud; local saving still works.");
    });
  }

  // First snapshot after signing in on a device decides who wins.
  function reconcileFirstSync(user, remote) {
    const hasData = s => s && (s.clients.length || s.events.length || s.invoices.length);
    const alreadyLinked = localStorage.getItem(LINKED_KEY) === user.uid;

    // The cloud copy is only truth when it already has whatever this
    // device has. Anything typed before this first snapshot arrived —
    // the app is usable for that whole stretch — has not been pushed
    // yet, and is merged rather than thrown away.
    if (remote && (!hasData(state) || (alreadyLinked && !hasUnpushedWork()))) {
      applyRemote(remote);                   // the account's cloud copy is truth
    } else if (remote && cloudBase) {
      mergeCloud(remote);                    // both changed since they last agreed
      flushCloudPush();
    } else if (remote) {
      // This device had its own records: keep both, never drop anything.
      try { localStorage.setItem(PRELINK_BACKUP_KEY, JSON.stringify(state)); } catch { /* quota */ }
      const added = mergeRemoteIntoLocal(remote);
      flushCloudPush();
      toast(added
        ? `Merged with your account — ${added} record${added === 1 ? "" : "s"} added ☁️`
        : "Merged with your account ☁️");
    } else {
      // Brand new account: personalize it, and offer to carry over
      // anything created before signing up.
      if (pendingOwnerName && !state.settings.ownerName) state.settings.ownerName = pendingOwnerName;
      if (user.email && !state.settings.email) state.settings.email = user.email;
      pendingOwnerName = "";
      offerGuestImport();
      pushCloud(true);
      toast("Account ready — your data now syncs ☁️");
    }
    localStorage.setItem(LINKED_KEY, user.uid);
    cloud.lastSyncedAt = Date.now();
  }

  // Someone who tried the app as a guest and then signed up keeps their work.
  function offerGuestImport() {
    if (!guestDataPendingImport) return;
    const raw = localStorage.getItem(guestDataPendingImport);
    guestDataPendingImport = null;
    if (!raw) return;
    let guestState;
    try { guestState = JSON.parse(raw); } catch { return; }
    const count = (guestState.clients || []).length + (guestState.events || []).length
      + (guestState.invoices || []).length + (guestState.contracts || []).length;
    if (!count) return;
    if (!confirm(`Bring the ${count} record${count === 1 ? "" : "s"} you created before signing up into this account?`)) return;
    state.clients = guestState.clients || [];
    state.events = guestState.events || [];
    state.invoices = (guestState.invoices || []).map(migrateInvoice);
    state.contracts = guestState.contracts || [];
    state.packages = guestState.packages || [];
    const keptLocal = {};
    LOCAL_ONLY_SETTINGS.forEach(k => { keptLocal[k] = state.settings[k]; });
    state.settings = { ...state.settings, ...(guestState.settings || {}), ...keptLocal };
    saveLocal();
    render();
  }

  /* What the cloud last held that this device has taken in: the common
     ground a merge is measured from. Kept beside the account's data, so
     work done offline still merges properly after a reload. */
  const SYNC = window.DJCF_SYNC;
  let cloudBase = null;
  let baseSeq = 0;
  function baseKey() { return storageKey() + ".base"; }
  function setBase(snapshot) {
    cloudBase = snapshot;
    baseSeq++;
    try { localStorage.setItem(baseKey(), JSON.stringify(snapshot)); }
    // An out-of-date base is worse than none: it would undo changes.
    catch { try { localStorage.removeItem(baseKey()); } catch { /* ignore */ } }
  }
  function loadBase() {
    try { cloudBase = JSON.parse(localStorage.getItem(baseKey()) || "null"); } catch { cloudBase = null; }
  }

  function remoteToState(data) {
    const keptLocal = {};
    LOCAL_ONLY_SETTINGS.forEach(k => { keptLocal[k] = state.settings[k]; });
    const next = { settings: { ...defaultSettings(), ...(data.settings || {}), ...keptLocal }, trash: {} };
    // A record deleted through the API is only marked, so it can be
    // restored. It is set aside here and goes back up with every save.
    SYNC.LISTS.forEach(key => {
      const all = data[key] || [];
      next[key] = all.filter(r => !r.deletedAt);
      next.trash[key] = all.filter(r => r.deletedAt);
    });
    next.invoices = next.invoices.map(migrateInvoice);
    return next;
  }

  // This device's data in the shape the cloud document holds it.
  function stateToCloud(from) {
    const settings = { ...from.settings };
    LOCAL_ONLY_SETTINGS.forEach(k => delete settings[k]);
    const out = { settings };
    SYNC.LISTS.forEach(key => { out[key] = [...(from[key] || []), ...((from.trash || {})[key] || [])]; });
    return JSON.parse(JSON.stringify(out));
  }
  const normalised = data => stateToCloud(remoteToState(JSON.parse(JSON.stringify(data))));

  /* Takes new contents into the records already in memory rather than
     swapping them for copies. An open form holds on to its record, and
     would otherwise save into one that no longer belongs to anything. */
  function adopt(next) {
    SYNC.LISTS.forEach(key => {
      const have = new Map((state[key] || []).map(r => [r.id, r]));
      next[key] = next[key].map(rec => {
        const old = have.get(rec.id);
        if (!old) return rec;
        Object.keys(old).forEach(k => { if (!(k in rec)) delete old[k]; });
        return Object.assign(old, rec);
      });
    });
    state = next;
    cloud.applyingRemote = true;
    try { saveLocal(); render(); } finally { cloud.applyingRemote = false; }
  }

  function mergeCloud(data) {
    const theirs = normalised(data);
    adopt(remoteToState(SYNC.merge(cloudBase, stateToCloud(state), theirs).data));
    setBase(theirs);
    cloud.lastSyncedAt = Date.now();
    watchContracts();
  }

  /* Replacing local state with the cloud copy is only safe when the
     cloud has everything this device has. If anything here never made
     it up, the two are merged instead — a stale cloud copy must never
     be able to delete work that was only ever saved on this device. */
  function applyRemote(data) {
    if (hasUnpushedWork() && hasRecords(state)) {
      if (cloudBase) mergeCloud(data); else mergeRemoteIntoLocal(data);
      flushCloudPush();
      return;
    }
    stashRescueCopy("replaced by the cloud copy");
    adopt(remoteToState(data));
    setBase(normalised(data));
    cloud.lastSyncedAt = Date.now();
    // A contract sent from another device needs watching from this one too.
    watchContracts();
  }

  function hasRecords(s) {
    return !!(s && ((s.clients || []).length || (s.events || []).length
      || (s.invoices || []).length || (s.contracts || []).length));
  }

  /* A copy of what was on this device immediately before it was
     replaced. Nothing reads it automatically — it exists so that a bad
     overwrite is recoverable rather than final. */
  function stashRescueCopy(reason) {
    if (!hasRecords(state)) return;
    try {
      localStorage.setItem(RESCUE_KEY, JSON.stringify({
        at: new Date().toISOString(), reason, uid: activeUid, state,
      }));
    } catch { /* quota — the live copy matters more */ }
  }

  // Union by id — the cloud copy wins a tie, local-only records are kept.
  function mergeRemoteIntoLocal(data) {
    const remote = remoteToState(data);
    let added = 0;
    SYNC.LISTS.forEach(key => {
      const gone = new Set((remote.trash[key] || []).map(r => r.id));
      const merged = new Map((remote[key] || []).map(r => [r.id, r]));
      (state[key] || []).forEach(localRec => {
        if (!merged.has(localRec.id) && !gone.has(localRec.id)) { merged.set(localRec.id, localRec); added++; }
      });
      remote[key] = [...merged.values()];
    });
    adopt(remote);
    setBase(normalised(data));
    return added;
  }

  /* Every local change bumps `pushSeq`; a push that lands records the
     sequence it carried in `pushedSeq`. Anything above that line is
     work the cloud has never seen, and is what stops the cloud copy
     being allowed to overwrite this device. */
  let pushSeq = 0;
  let pushedSeq = 0;
  let pushRetry = null;

  /* The counters live in memory, so on their own they forget everything
     the moment the page reloads — which is exactly when the cloud copy
     gets to decide what survives. A marker alongside the account's data
     carries the fact across, so work that never went up is still known
     to be owed on the next load. */
  function unpushedKey() { return storageKey() + ".unpushed"; }
  function markUnpushed() { try { localStorage.setItem(unpushedKey(), "1"); } catch { /* quota */ } }
  function clearUnpushed() { try { localStorage.removeItem(unpushedKey()); } catch { /* ignore */ } }

  function hasUnpushedWork() {
    if (pushSeq > pushedSeq) return true;
    try { return localStorage.getItem(unpushedKey()) === "1"; } catch { return false; }
  }

  function queueCloudPush() {
    if (cloud.applyingRemote) return;        // our own echo, not a change
    pushSeq++;
    markUnpushed();
    refreshCloudUi();
    // The work is remembered either way and goes up the moment it can;
    // it used to be dropped here and never sent. While connecting, the
    // first snapshot flushes it. After a failure, trying again as soon
    // as there is something new beats waiting out the retry timer.
    if (!cloud.docRef) return;
    if (cloud.status !== "live" && cloud.status !== "error") return;
    clearTimeout(cloud.pushTimer);
    cloud.pushTimer = setTimeout(() => pushCloud(), 900);
  }

  // Called whenever the connection comes good again.
  function flushCloudPush() {
    if (!cloud.docRef || !hasUnpushedWork() || cloud.applyingRemote) return;
    clearTimeout(cloud.pushTimer);
    pushCloud(true);
  }

  async function pushCloud(silent = false) {
    if (!cloud.docRef || !cloud.fs) return;
    const carrying = pushSeq;
    const mine = stateToCloud(state);
    const startedAt = baseSeq;
    let landed = null;
    try {
      // Read, merge and write as one step: anything the API or another
      // device saved since the last sync is kept, not written over.
      await cloud.fs.runTransaction(cloud.db, async tx => {
        const snap = await tx.get(cloud.docRef);
        const found = snap.exists() ? snap.data() : null;
        if (found && Number(found.schema) > 2) throw new Error("Your data has moved to a newer version — reload the app.");
        const theirs = found ? normalised(found) : null;
        landed = !theirs ? { data: mine, renumbered: [] }
          : SYNC.merge(cloudBase || SYNC.unionBase(mine, theirs), mine, theirs);
        if (theirs && SYNC.same(landed.data, theirs)) return;
        const payload = { ...landed.data, deviceId, updatedAt: cloud.fs.serverTimestamp(), schema: 2 };
        if (JSON.stringify(payload).length > CLOUD_DOC_LIMIT) {
          throw new Error("Your data is too large to sync — a big logo image is the usual cause.");
        }
        tx.set(cloud.docRef, payload);
      });
      // Bring back whatever the merge picked up, around anything typed
      // while the save was in flight.
      const here = stateToCloud(state);
      const next = SYNC.merge(mine, here, landed.data).data;
      if (!SYNC.same(next, here)) adopt(remoteToState(next));
      if (baseSeq === startedAt) setBase(landed.data);
      landed.renumbered.forEach(x => toast(`${x.from} was already taken, so yours is now ${x.to}`));
      pushedSeq = Math.max(pushedSeq, carrying);
      if (pushSeq <= pushedSeq) clearUnpushed();
      cloud.lastSyncedAt = Date.now();
      clearTimeout(pushRetry);
      pushRetry = null;
      setCloudStatus("live");
    } catch (e) {
      console.error("Cloud push failed", e);
      if (!silent && /too large/.test(e?.message || "")) toast("Too large to sync — try a smaller logo image");
      // The work stays above the line, so it goes up on the next try
      // rather than being forgotten.
      setCloudStatus(navigator.onLine ? "error" : "live",
        navigator.onLine ? (e?.message || "Could not save to the cloud") : "");
      clearTimeout(pushRetry);
      pushRetry = setTimeout(() => { pushRetry = null; flushCloudPush(); }, 15000);
    }
  }

  window.addEventListener("online", () => {
    if (cloud.status === "off") return;
    refreshCloudUi();
    flushCloudPush();
  });
  window.addEventListener("offline", refreshCloudUi);

  /* ---------------- Init ---------------- */

  saveLocal(); // syncs sidebar business name without a cloud round-trip
  // Pick up a Google token saved on a previous visit. Runs here rather
  // than beside its own declaration: it reads `cloud`, which is a const
  // further down the file and would still be in its dead zone.
  loadGoogleToken();
  render();
  refreshCloudUi();
  initCloud();
  refreshUpdatesBadge();
})();

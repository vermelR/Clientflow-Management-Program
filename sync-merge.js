/* Three-way merge for account data.

   The whole account is one cloud document, and this app is no longer
   the only thing writing to it: the API does too, as does the same
   account open on another device. Saving "what this screen has" would
   erase whatever they added since. So a save compares three copies —
   the last one both sides agreed on, this device's, and the cloud's —
   and keeps every change made on either side.

   A plain script with no dependencies: loaded before app.js in the
   browser, and required directly by the tests. */

(root => {
  "use strict";

  const LISTS = ["clients", "events", "invoices", "contracts", "packages"];
  const COUNTERS = ["nextInvoiceNumber", "nextContractNumber"];
  const isObject = v => !!v && typeof v === "object" && !Array.isArray(v);
  const hasIds = list => Array.isArray(list) && list.every(x => isObject(x) && x.id);

  /** Equal by content. Key order never matters, and neither does the
      difference between a missing field and an undefined one. */
  function same(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
    if (!isObject(a) || !isObject(b)) return false;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => same(a[k], b[k]));
  }

  /** One value changed on one side takes that side's change. Changed on
      both, it is merged as deep as it can be, and then this device wins:
      somebody just typed it. */
  function mergeValue(base, mine, theirs) {
    if (same(mine, base)) return theirs;
    if (same(theirs, base) || same(mine, theirs)) return mine;
    if (isObject(mine) && isObject(theirs)) {
      const from = isObject(base) ? base : {}, out = {};
      for (const k of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
        const v = mergeValue(from[k], mine[k], theirs[k]);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    if (hasIds(mine) && hasIds(theirs) && mine.length + theirs.length) {
      return mergeList(hasIds(base) ? base : [], mine, theirs);
    }
    return mine;
  }

  function mergeList(base, mine, theirs) {
    const was = new Map(base.map(r => [r.id, r]));
    const cloud = new Map(theirs.map(r => [r.id, r]));
    const here = new Set(mine.map(r => r.id));
    const out = [];
    for (const rec of mine) {
      const old = was.get(rec.id), other = cloud.get(rec.id);
      if (other) out.push(mergeValue(old, rec, other));
      // Removed over there: gone, unless it was changed here meanwhile.
      else if (!old || !same(old, rec)) out.push(rec);
    }
    for (const rec of theirs) {
      if (here.has(rec.id)) continue;
      const old = was.get(rec.id);
      if (!old || !same(old, rec)) out.push(rec);
    }
    return out;
  }

  const digits = number => Number((/(\d+)$/.exec(number || "") || [])[1]) || 0;

  /** Two devices can hand out the same number at the same moment. The one
      created here moves on, as long as no client has seen it yet. */
  function settleNumbers(list, before, cloudList, settings, counterKey, prefix, renumbered) {
    const known = new Set((before || []).map(r => r.id));
    const cloudIds = new Set(cloudList.map(r => r.id));
    const taken = new Set(list.map(r => r.number));
    list.forEach((rec, i) => {
      const fresh = !known.has(rec.id) && !cloudIds.has(rec.id);
      const seen = rec.sentAt || rec.share || (rec.status && rec.status !== "draft");
      if (!fresh || seen || !list.some(o => o.id !== rec.id && o.number === rec.number)) return;
      let n = Math.max(Number(settings[counterKey]) || 1, digits(rec.number) + 1);
      while (taken.has(prefix + String(n).padStart(3, "0"))) n++;
      const number = prefix + String(n).padStart(3, "0");
      renumbered.push({ id: rec.id, from: rec.number, to: number });
      list[i] = { ...rec, number };
      taken.add(number);
      settings[counterKey] = n + 1;
    });
  }

  /** base, mine and theirs each hold {settings, clients, events, invoices,
      contracts, packages}. None of them is modified. */
  function merge(base, mine, theirs, now = new Date().toISOString()) {
    const out = { settings: { ...mergeValue(base.settings, mine.settings, theirs.settings) } };
    for (const k of COUNTERS) {
      const [b, m, t] = [base, mine, theirs].map(s => s.settings[k]);
      if (!same(m, b) && !same(t, b)) out.settings[k] = Math.max(Number(m) || 1, Number(t) || 1);
    }
    for (const key of LISTS) {
      const was = new Map((base[key] || []).map(r => [r.id, r]));
      // Anything changed here is stamped, so "what changed since" works
      // for edits made in the app as well as through the API.
      const stamped = (mine[key] || []).map(r => (same(was.get(r.id), r) ? r : { ...r, updatedAt: now }));
      out[key] = mergeList(base[key] || [], stamped, theirs[key] || []);
    }
    const renumbered = [];
    settleNumbers(out.invoices, base.invoices, theirs.invoices || [], out.settings, "nextInvoiceNumber", out.settings.invoicePrefix || "INV-", renumbered);
    settleNumbers(out.contracts, base.contracts, theirs.contracts || [], out.settings, "nextContractNumber", out.settings.contractPrefix || "AGR-", renumbered);
    return { data: out, renumbered };
  }

  /** With no agreed copy to compare with, nothing can be called deleted:
      both sides' records are kept, and the cloud wins where both have one. */
  function unionBase(mine, theirs) {
    const out = { settings: mine.settings };
    for (const key of LISTS) {
      const cloud = new Set((theirs[key] || []).map(r => r.id));
      out[key] = (mine[key] || []).filter(r => cloud.has(r.id));
    }
    return out;
  }

  const api = { merge, unionBase, same, LISTS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.DJCF_SYNC = api;
})(typeof self !== "undefined" ? self : this);

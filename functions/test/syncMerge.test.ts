/* The merge the app runs before every save. Losing a record here would
   lose it for good, so each way two sides can disagree is spelled out. */

import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports -- a plain browser script */
const { merge, same, unionBase } = require(resolve(__dirname, "../../../sync-merge.js"));

const NOW = "2027-03-15T12:00:00.000Z";
const snap = (over: object = {}) => ({
  settings: { businessName: "B", nextInvoiceNumber: 7, nextContractNumber: 1 },
  clients: [{ id: "a", name: "A", phone: "1" }, { id: "b", name: "B" }],
  events: [], contracts: [], packages: [],
  invoices: [{ id: "i", number: "INV-001", status: "sent", payments: [] as object[], notes: "" }],
  ...structuredClone(over),
}) as any;
const run = (base: any, mine: any, theirs: any) => merge(base, mine, theirs, NOW).data;
const ids = (l: any[]) => l.map(x => x.id);

test("merge: changes on both sides are all kept", () => {
  const mine = snap(), theirs = snap();
  mine.clients.push({ id: "m", name: "Mine" });
  mine.clients[0].phone = "2";
  theirs.clients.push({ id: "t", name: "Theirs" });
  theirs.clients[0].email = "a@example.invalid";
  const out = run(snap(), mine, theirs);
  assert.deepEqual(ids(out.clients), ["a", "b", "m", "t"]);
  assert.deepEqual(out.clients[0], { id: "a", name: "A", phone: "2", email: "a@example.invalid", updatedAt: NOW });
});

test("merge: payments recorded in two places both count", () => {
  const mine = snap(), theirs = snap();
  mine.invoices[0].payments = [{ id: "p1", amount: 5 }];
  mine.invoices[0].notes = "called";
  theirs.invoices[0].payments = [{ id: "p2", amount: 7 }];
  const [inv] = run(snap(), mine, theirs).invoices;
  assert.deepEqual(ids(inv.payments).sort(), ["p1", "p2"]);
  assert.equal(inv.notes, "called");
});

test("merge: the same field changed twice keeps what was typed here", () => {
  const mine = snap(), theirs = snap();
  mine.clients[0].phone = "mine"; theirs.clients[0].phone = "theirs";
  assert.equal(run(snap(), mine, theirs).clients[0].phone, "mine");
});

test("merge: deletions carry over, unless the other side was working on the record", () => {
  const without = snap(); without.clients = [without.clients[0]];
  assert.deepEqual(ids(run(snap(), without, snap()).clients), ["a"]);
  assert.deepEqual(ids(run(snap(), snap(), without).clients), ["a"]);
  const edited = snap(); edited.clients[1].phone = "9";
  assert.deepEqual(ids(run(snap(), without, edited).clients), ["a", "b"]);
  assert.deepEqual(ids(run(snap(), edited, without).clients), ["a", "b"]);
});

test("merge: one side doing nothing changes nothing, whatever the key order", () => {
  const theirs = snap({ clients: [{ phone: "1", name: "A", id: "a" }, { id: "b", name: "B", gone: undefined }] });
  assert.ok(same(theirs, snap()));
  assert.ok(same(run(snap(), snap(), theirs), theirs));
  assert.equal(run(snap(), snap(), theirs).clients[0].updatedAt, undefined, "nothing is stamped");
});

test("merge: a number handed out twice moves on here, not on the one already saved", () => {
  const mine = snap(), theirs = snap();
  mine.invoices.push({ id: "m", number: "INV-007", status: "draft" }); mine.settings.nextInvoiceNumber = 8;
  theirs.invoices.push({ id: "t", number: "INV-007", status: "draft" }); theirs.settings.nextInvoiceNumber = 8;
  const { data, renumbered } = merge(snap(), mine, theirs, NOW);
  assert.deepEqual(data.invoices.map((i: any) => i.number), ["INV-001", "INV-008", "INV-007"]);
  assert.equal(data.settings.nextInvoiceNumber, 9);
  assert.deepEqual(renumbered, [{ id: "m", from: "INV-007", to: "INV-008" }]);

  mine.invoices[1].status = "sent";
  assert.deepEqual(merge(snap(), mine, theirs, NOW).renumbered, [], "a number a client has seen never changes");
});

test("merge: numbering follows whoever is further along, and can still be set by hand", () => {
  const mine = snap(), theirs = snap();
  mine.settings.nextInvoiceNumber = 8; theirs.settings.nextInvoiceNumber = 12;
  assert.equal(run(snap(), mine, theirs).settings.nextInvoiceNumber, 12);
  mine.settings.nextInvoiceNumber = 3;
  assert.equal(run(snap(), mine, snap()).settings.nextInvoiceNumber, 3);
});

test("merge: with no common copy, everything is kept and the cloud wins ties", () => {
  const mine = snap({ settings: { businessName: "Default" }, clients: [{ id: "a", name: "Stale" }, { id: "m", name: "Mine" }] });
  const theirs = snap();
  const out = run(unionBase(mine, theirs), mine, theirs);
  assert.deepEqual(ids(out.clients).sort(), ["a", "b", "m"]);
  assert.equal(out.clients.find((c: any) => c.id === "a").name, "A");
  assert.equal(out.settings.businessName, "B");
});

import assert from "node:assert/strict";
import test from "node:test";
import { addUp, branchOwed, branchStatus, collectedShare, gapRows, headOfficeCall, isHeadOffice, periodDays, sortBranches, type HeadBranch, type MissingInvoice } from "./head-office";

const branch = (name: string, extra: Partial<HeadBranch> = {}): HeadBranch => ({ id: name, code: name, name, staff: 5, bills: 10, first_on: "2026-12-01", last_at: "2026-12-30T04:00:00Z", billed: 1000, received: 400, unpaid: 300, unpaid_bills: 3, unpaid_old: 1,
  credit: 200, credit_bills: 2, insurance: 100, insurance_bills: 1, approval: 0, approval_bills: 0, unread: 0, customers: 50, insurers: 5, payments: 2, missing: 4, ...extra });

test("only an accounts head with no branch is head office", () => {
  assert.equal(isHeadOffice({ role: "accounts_head", branch_id: null }), true);
  assert.equal(isHeadOffice({ role: "accounts_head", branch_id: "b" }), false);
  assert.equal(isHeadOffice({ role: "super_admin", branch_id: null }), false);
});
test("periods cover whole days, with weeks from Monday", () => {
  assert.deepEqual(periodDays("today", "2026-12-30"), { from: "2026-12-30", to: "2026-12-30" });
  assert.deepEqual(periodDays("yesterday", "2027-01-01"), { from: "2026-12-31", to: "2026-12-31" });
  assert.deepEqual(periodDays("week", "2026-12-30"), { from: "2026-12-28", to: "2026-12-30" });
  assert.deepEqual(periodDays("week", "2026-12-28").from, "2026-12-28", "Monday"); assert.equal(periodDays("week", "2027-01-03").from, "2026-12-28", "Sunday");
  assert.deepEqual(periodDays("month", "2026-12-30"), { from: "2026-12-01", to: "2026-12-30" });
});
test("each branch has one status", () => {
  const b = { staff: 5, bills: 9, first_on: "2026-12-01" }, today = "2026-12-30";
  assert.equal(branchStatus(b, "2026-12-27", today), "active"); assert.equal(branchStatus(b, "2026-12-26", today), "quiet");
  assert.equal(branchStatus({ ...b, first_on: "2026-12-24" }, "2026-12-29", today), "new"); assert.equal(branchStatus({ ...b, first_on: "2026-12-23" }, "2026-12-29", today), "active");
  assert.equal(branchStatus({ ...b, first_on: "2026-12-26" }, "2026-12-26", today), "quiet", "started and stopped");
  assert.equal(branchStatus({ staff: 5, bills: 0, first_on: null }, null, today), "waiting"); assert.equal(branchStatus({ staff: 0, bills: 0, first_on: null }, null, today), "none");
});
test("totals add up and unused branches always sort last", () => {
  const a = branch("A"), b = branch("B", { unpaid: 900, billed: 100, received: 100, missing: 0 }), idle = branch("Idle", { bills: 0, payments: 0, billed: 0, received: 0, unpaid: 0, credit: 0, insurance: 0, customers: 0, insurers: 0, missing: 0, last_at: null }), empty = { ...idle, name: "Empty", staff: 0 };
  assert.equal(branchOwed(a), 600); const sum = addUp([a, b, idle]); assert.equal(sum.unpaid, 1200); assert.equal(sum.customers, 100); assert.equal(sum.unpaid + sum.credit + sum.insurance + sum.approval, [a, b, idle].reduce((n, x) => n + branchOwed(x), 0));
  assert.equal(collectedShare(a), 40); assert.equal(collectedShare(idle), null); assert.equal(collectedShare({ billed: 1000, received: 999 }), 99, "never rounded up to fully collected");
  const names = (by: Parameters<typeof sortBranches>[1], down: boolean) => sortBranches([empty, idle, a, b], by, down).map(x => x.name);
  assert.deepEqual(names("owed", true), ["B", "A", "Idle", "Empty"]); assert.deepEqual(names("owed", false), ["A", "B", "Idle", "Empty"]); assert.deepEqual(names("name", false), ["A", "B", "Empty", "Idle"]);
});
test("neighbouring missing numbers share a row", () => {
  const miss = (invoice: string, after: string): MissingInvoice => ({ branch_ids: ["b"], series: "TXA26-", type: null, invoice, from: "2026-12-01", to: "2026-12-02", after, before: "x", draft_by: null });
  assert.deepEqual(gapRows([miss("TXA26-105", "TXA26-104"), miss("TXA26-103", "TXA26-101"), miss("TXA26-102", "TXA26-101")]).map(g => g.map(m => m.invoice)), [["TXA26-105"], ["TXA26-102", "TXA26-103"]]);
});
test("page requests are checked before they reach the database", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  assert.deepEqual(headOfficeCall({ view: "invoices", branch: id, status: "unpaid", query: " A% ", from: "2026-12-01", to: "2026-12-30", after: { at: "2026-12-30T04:00:00.123456+00:00", id } }), { fn: "app_head_invoices", args: { filter: { branch: id, from: "2026-12-01", to: "2026-12-30", query: " A% ", status: "unpaid" }, after: { at: "2026-12-30T04:00:00.123456+00:00", id }, page_size: 50 } });
  assert.deepEqual(headOfficeCall({ view: "missing", from: "", branch: "" }).args, { branch: null, since: null });
  for (const bad of [{ view: "delete" }, {}, { view: "invoices", branch: "x" }, { view: "invoices", status: "toString" }, { view: "invoices", size: 5000 }, { view: "invoices", from: "2026-02-31" }, { view: "invoices", from: "2026-12-30", to: "2026-12-01" }, { view: "overview" }, { view: "bill" }, { view: "people" }, { view: "invoices", after: { at: "nonsense", id } }, { view: "invoices", query: "x".repeat(101) }, { view: "invoices", query: { a: 1 } }])
    assert.throws(() => headOfficeCall(bad as Record<string, unknown>), /./, JSON.stringify(bad));
});

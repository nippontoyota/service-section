import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSnapshot } from "./test-fixtures";
import { olderNeeded, withOlder, type OlderBills } from "./desk-older";

const base = fixtureSnapshot(), bill = (id: string, created_at: string, extra = {}) => ({ ...base.bills[0], id, created_at, ...extra }), pay = (id: string, bill_id: string) => ({ ...base.payments[0], id, bill_id });
const current = { ...base, bills: [bill("new", "2026-12-30T00:00:00Z"), bill("reopened", "2026-12-01T00:00:00Z", { status: "ready" })], payments: [pay("p-new", "new")], cutoff: "2026-12-24", older: 2 };
const older: OlderBills = { owner: "me", cutoff: "2026-12-24", done: true, bills: [bill("old", "2026-12-10T00:00:00Z"), bill("reopened", "2026-12-01T00:00:00Z", { status: "paid" })], payments: [pay("p-old", "old"), pay("p-stale", "reopened")] };

test("older bills join the current ones, newest first, and never replace them", () => {
  const all = withOlder(current, older, "me");
  assert.deepEqual(all.bills.map(b => b.id), ["new", "old", "reopened"]);
  assert.equal(all.bills.find(b => b.id === "reopened")!.status, "ready", "the refreshed copy wins");
  assert.deepEqual(all.payments.map(p => p.id), ["p-new", "p-old"], "a payment since reversed does not come back");
});
test("older bills belong to one person and one day", () => {
  assert.equal(withOlder(current, older, "someone-else"), current); assert.equal(withOlder(current, null, "me"), current);
  assert.equal(olderNeeded(current, null, "me"), true); assert.equal(olderNeeded(current, older, "me"), false); assert.equal(olderNeeded(current, { ...older, done: false }, "me"), true);
  assert.equal(olderNeeded(current, older, "someone-else"), true); assert.equal(olderNeeded({ ...current, cutoff: "2026-12-25" }, older, "me"), true, "the next day more bills have aged");
  assert.equal(olderNeeded({ ...current, older: 0 }, null, "me"), false); assert.equal(olderNeeded(current, null, undefined), false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSnapshot } from "./test-fixtures";
import { indiaDate } from "./desk";
import { submittedDay } from "./settlement";
import { dashboardViews, sectionBills } from "./bill-sections";

const flatten = (groups: ReturnType<typeof sectionBills>["today"]) => groups.flatMap(g => g.bills);

test("India midnight is the exact boundary submittedDay relies on", () => {
  assert.equal(submittedDay({ uploads: { original_filename: "x", confirmed_at: "2026-11-03T18:29:59Z" } } as never), "2026-11-03");
  assert.equal(submittedDay({ uploads: { original_filename: "x", confirmed_at: "2026-11-03T18:30:00Z" } } as never), "2026-11-04");
});

test("today's confirmed bills and unconfirmed drafts land in today; yesterday's do not", () => {
  const data = fixtureSnapshot();
  const [a, b] = data.bills;
  a.uploads = { original_filename: "a.pdf", confirmed_at: new Date().toISOString() };
  b.uploads = { original_filename: "b.pdf", confirmed_at: null };
  const [, , c] = data.bills;
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  c.uploads = { original_filename: "c.pdf", confirmed_at: yesterday };
  c.amount_paise = 100000; c.approval_status = "pending";
  const sections = sectionBills(data.bills, data.payments);
  const todayIds = flatten(sections.today).map(x => x.id);
  assert.ok(todayIds.includes(a.id));
  assert.ok(todayIds.includes(b.id));
  assert.ok(!todayIds.includes(c.id));
});

test("past bills split into pending and completed by payment/approval state", () => {
  const data = fixtureSnapshot();
  const [a, b] = data.bills;
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  a.uploads = { original_filename: "a.pdf", confirmed_at: yesterday };
  a.amount_paise = 50000; a.approval_status = "approved";
  data.payments = [{ id: "p-a", bill_id: a.id, amount_paise: 50000, method: "Cash", occurred_at: yesterday, recorded_at: yesterday, recorded_by: "demo-cashier", source: "cashier", reversal_of: null, reason: null }];
  b.uploads = { original_filename: "b.pdf", confirmed_at: yesterday };
  b.amount_paise = 75000; b.approval_status = "pending";
  const sections = sectionBills([a, b], data.payments);
  assert.ok(flatten(sections.pastCompleted).some(x => x.id === a.id));
  assert.ok(flatten(sections.pastPending).some(x => x.id === b.id));
});

test("the dashboard counts a bill paid on its first day as completed, and today's unpaid bill as pending", () => {
  const base = fixtureSnapshot().bills[0], now = new Date().toISOString(), yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const bill = (id: string, confirmed_at: string | null, extra: Partial<typeof base> = {}) => ({ ...base, id, amount_paise: 50000, approval_status: "pending" as const, cancelled_at: null, settlement: null, uploads: { original_filename: "t.pdf", confirmed_at }, ...extra });
  const paidExtra = { approval_status: "approved" as const };
  const bills = [bill("paid-today", now, paidExtra), bill("due-today", now), bill("draft", null), bill("part-today", now, paidExtra), bill("cancelled-today", now, { cancelled_at: now }), bill("paid-before", yesterday, paidExtra), bill("due-before", yesterday)];
  const pay = (bill_id: string, amount_paise: number) => ({ ...fixtureSnapshot().payments[0], id: "p-" + bill_id, bill_id, amount_paise, is_archived: false });
  const views = dashboardViews(bills, [pay("paid-today", 50000), pay("paid-before", 50000), pay("part-today", 20000)]);
  const ids = (list: typeof bills) => list.map(b => b.id);
  assert.deepEqual(ids(views.completed as typeof bills), ["paid-today", "cancelled-today", "paid-before"]);
  assert.deepEqual(ids(views.today_pending as typeof bills), ["due-today", "draft", "part-today"], "part paid is not completed");
  assert.deepEqual(ids(views.past_pending as typeof bills), ["due-before"]);
  assert.equal(views.today_all.length, 5, "a paid bill still counts as one of today's");
  assert.equal(views.today_pending.length + views.past_pending.length + views.completed.length, views.all.length, "pending and completed always add up to the total");
});

test("a cancelled bill leaves the past-pending bucket even though it was never paid", () => {
  const data = fixtureSnapshot();
  const [a, b] = data.bills;
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  a.uploads = { original_filename: "a.pdf", confirmed_at: yesterday };
  a.amount_paise = 50000; a.approval_status = "pending"; a.cancelled_at = yesterday; a.cancelled_by = "demo-tl"; a.cancellation_reason = "Wrong invoice, resubmitting";
  b.uploads = { original_filename: "b.pdf", confirmed_at: yesterday };
  b.amount_paise = 75000; b.approval_status = "pending";
  const sections = sectionBills([a, b], []);
  assert.ok(flatten(sections.pastCompleted).some(x => x.id === a.id), "cancelled bill moves to the completed bucket");
  assert.ok(!flatten(sections.pastPending).some(x => x.id === a.id));
  assert.ok(flatten(sections.pastPending).some(x => x.id === b.id), "an uncancelled pending bill stays pending");
});

test("past-pending bills sort with the most recently submitted day first", () => {
  const data = fixtureSnapshot();
  const [, a, , b, c] = data.bills; // Rahul Menon, Suresh Kumar, Priya Das — distinct customers
  const day = (offset: number) => new Date(Date.now() - offset * 24 * 60 * 60 * 1000).toISOString();
  a.uploads = { original_filename: "a.pdf", confirmed_at: day(3) }; a.approval_status = "pending";
  b.uploads = { original_filename: "b.pdf", confirmed_at: day(1) }; b.approval_status = "pending";
  c.uploads = { original_filename: "c.pdf", confirmed_at: day(2) }; c.approval_status = "pending";
  const sections = sectionBills([a, b, c], []);
  const order = flatten(sections.pastPending).map(x => x.id);
  assert.deepEqual(order, [b.id, c.id, a.id]);
});

test("customer grouping is preserved inside each section", () => {
  const data = fixtureSnapshot();
  const [a, , third] = data.bills; // a and third ("Asha Nair") share a customer in the fixture
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  a.uploads = { original_filename: "a.pdf", confirmed_at: yesterday }; a.approval_status = "pending";
  third.uploads = { original_filename: "c.pdf", confirmed_at: yesterday }; third.approval_status = "pending";
  const sections = sectionBills([a, third], []);
  assert.equal(sections.pastPending.length, 1);
  assert.equal(sections.pastPending[0].bills.length, 2);
});

test("today bucket beats India-midnight comparison with indiaDate()", () => {
  const data = fixtureSnapshot();
  const [a] = data.bills;
  a.uploads = { original_filename: "a.pdf", confirmed_at: new Date().toISOString() };
  const sections = sectionBills([a], []);
  assert.equal(submittedDay(a), indiaDate());
  assert.ok(flatten(sections.today).some(x => x.id === a.id));
});

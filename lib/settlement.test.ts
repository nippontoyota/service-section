import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSnapshot } from "./test-fixtures";
import { balance, cashierDailyReport, indiaDate, isPaid, type DeskBill } from "./desk";
import { cashierRows, demoSettlement, normalizeSettlementRequest, payerBalance, receivableGroups, releaseCleared, rupees, sameCustomerBills, sameVehicleBills } from "./settlement";
import { demoAction } from "./desk-demo";
import { gatePassDocument } from "./gate-pass-document";

test("today uses submission date, search spans all dates and repeated tokens stay separate", () => {
 const data = fixtureSnapshot(); data.payments = [];
 data.bills[0].uploads!.confirmed_at = "2026-11-19T18:29:59Z";
 data.bills[2].uploads!.confirmed_at = "2026-11-19T18:30:00Z";
 data.bills[0].token_number = data.bills[2].token_number = "1";
 data.bills[2].invoice_date = "2026-10-01";
 assert.equal(cashierRows(data, "overview", "2026-11-20", "").some(b => b.id === data.bills[0].id), false);
 assert.equal(cashierRows(data, "overview", "2026-11-20", "").some(b => b.id === data.bills[2].id), true);
 assert.equal(cashierRows(data, "overview", "2026-11-20", "Asha").length, 2);
 assert.ok(cashierRows(data, "overview", "2026-11-20", "1").some(b => b.id === data.bills[0].id));
 assert.equal(sameVehicleBills(data.bills[0], data.bills).length, 1, "customer's other vehicle is excluded");
 data.bills[2].vehicle_no_display = data.bills[0].vehicle_no_display.replaceAll(" ", "");
 assert.equal(sameVehicleBills(data.bills[0], data.bills).length, 2);
 data.bills[0].vehicle_no_display = data.bills[2].vehicle_no_display = "";
 assert.equal(sameVehicleBills(data.bills[0], data.bills).length, 1, "two new cars without plates are told apart by chassis");
 data.bills[0].vehicle_no_display = "MV01\nGSJ26"; data.bills[2].vehicle_no_display = "MV01 GSJ26";
 assert.equal(sameVehicleBills(data.bills[0], data.bills).length, 1, "a job-card series is not a plate");
 data.bills[0].vehicle_no_display = ""; data.bills[2].vehicle_no_display = "KL 07 AB 1234"; data.bills[2].vin = data.bills[0].vin; data.bills[2].customer_id = "someone-else";
 assert.equal(sameVehicleBills(data.bills[0], data.bills).length, 2, "one chassis is one car, even under two customer records");
 assert.equal(sameVehicleBills(data.bills[2], data.bills).length, 2);
 data.bills[2].customer_id = data.bills[0].customer_id; data.bills[2].vehicle_no_display = data.bills[0].vin = data.bills[2].vin = "";
 assert.equal(sameVehicleBills(data.bills[0], data.bills).length, 2, "same customer's other no-vehicle (counter-sale) bills still group together");
});

test("daily report shows both pending and paid bills submitted on the chosen day, scoped to that day", () => {
 const data = fixtureSnapshot();
 const today = indiaDate();
 assert.ok(isPaid(data.bills[0], data.payments), "fixture bill 0 is paid by default");
 assert.equal(isPaid(data.bills[2], data.payments), false, "fixture bill 2 is unpaid by default");
 const rows = cashierRows(data, "daily", today, "");
 assert.ok(rows.some(b => b.id === data.bills[0].id), "paid bill for the day is included");
 assert.ok(rows.some(b => b.id === data.bills[2].id), "pending bill for the day is included");
 assert.equal(cashierRows(data, "daily", "2026-01-01", "").length, 0, "a different day shows neither");
});

test("a freshly TL-approved, unacknowledged bill still appears so the cashier can accept it", () => {
 const data = fixtureSnapshot(); data.payments = [];
 const bill = data.bills[0], cashier = data.staff.find(p => p.role === "cashier")!;
 bill.uploads!.confirmed_at = "2026-11-19T06:00:00Z";
 bill.settlement = { id: crypto.randomUUID(), number: 1, kind: "credit", state: "approved", details: { responsibleStaff: cashier.full_name }, revoked: false, created_at: new Date().toISOString(), recorded_by: cashier.id };
 assert.ok(cashierRows(data, "receivables", "2026-11-20", "").some(b => b.id === bill.id), "shows under receivables regardless of submission day, before acknowledgment");
 assert.equal(cashierRows(data, "overview", "2026-11-19", "").some(b => b.id === bill.id), true, "still shows under overview for its own submission day");
 assert.equal(cashierRows(data, "overview", "2026-11-20", "").some(b => b.id === bill.id), false, "overview stays scoped to the selected day");
 bill.settlement.acknowledged_at = new Date().toISOString();
 assert.ok(cashierRows(data, "receivables", "2026-11-20", "").some(b => b.id === bill.id), "still visible once acknowledged");
 bill.settlement = { ...bill.settlement, state: "pending", acknowledged_at: undefined };
 assert.equal(cashierRows(data, "receivables", "2026-11-20", "").some(b => b.id === bill.id), false, "a bill still awaiting TL approval stays hidden from the cashier");
});

test("receivables keep one customer's unpaid credit together and everything else apart", () => {
 const base = fixtureSnapshot().bills[0];
 const bill = (id: string, customer: string | undefined, kind: "credit" | "insurance" | null, extra: Partial<DeskBill> = {}): DeskBill => ({ ...base, id, customer_id: customer, customer_reference: null, amount_paise: 100000, customer_share_paise: null,
  settlement: kind && { id: "s-" + id, number: 1, kind, state: "approved", details: {}, revoked: false, created_at: "2026-12-01T00:00:00Z", recorded_by: null }, ...extra });
 const ids = (rows: DeskBill[], payments: Parameters<typeof receivableGroups>[1] = []) => receivableGroups(rows, payments).map(g => g.map(b => b.id));
 const rows = [bill("a1", "A", "credit"), bill("b1", "B", "credit"), bill("ins", "A", "insurance"), bill("a2", "A", "credit", { vehicle_no_display: "KL 01 ZZ 9999" }), bill("cash", "A", null)];
 assert.deepEqual(ids(rows), [["a1", "a2"], ["b1"], ["ins"], ["cash"]], "placed at the first bill, across vehicles");
 assert.deepEqual(ids(rows).flat().sort(), rows.map(b => b.id).sort(), "every bill is listed exactly once");
 const paid = [{ ...fixtureSnapshot().payments[0], bill_id: "a2", payer: "customer" as const, amount_paise: 100000, is_archived: false }];
 assert.deepEqual(ids(rows, paid), [["a1"], ["b1"], ["ins"], ["a2"], ["cash"]], "a paid bill found by a search is not counted as owed");
 assert.deepEqual(ids(rows, [{ ...paid[0], amount_paise: 40000 }])[0], ["a1", "a2"], "part paid is still owed");
 assert.deepEqual(ids([bill("x", undefined, "credit", { customer_name: "SAME NAME", vehicle_no_display: "KL01AA1111", vin: "" }), bill("y", undefined, "credit", { customer_name: "SAME NAME", vehicle_no_display: "KL02BB2222", vin: "" })]), [["x"], ["y"]], "the same name alone is not the same customer");
 assert.deepEqual(ids([]), []);
});

test("legacy insurance release permission is preserved and respects payment reversal", () => {
 let data = fixtureSnapshot(); data.payments = [];
 const bill = data.bills[0], cashier = data.staff.find(p => p.role === "cashier")!, admin = data.staff.find(p => p.role === "super_admin")!;
 bill.settlement = { id: crypto.randomUUID(), number: 1, kind: "insurance", state: "legacy_approved", details: { insurer: "Legacy insurer" }, revoked: false, created_at: new Date().toISOString(), recorded_by: cashier.id };
 bill.customer_share_paise = 200000;
 data = demoSettlement(data, cashier, normalizeSettlementRequest({ action: "collect_batch", requestId: crypto.randomUUID(), entries: [{ billId: bill.id, amountPaise: 200000, method: "Cash" }], payer: "customer", details: {} }));
 assert.equal(payerBalance(data.bills[0], data.payments), 0);
 assert.equal(payerBalance(data.bills[0], data.payments, "insurer"), 1800000);
 assert.equal(balance(data.bills[0], data.payments), 1800000);
 assert.equal(releaseCleared(data.bills[0], data.payments), true);
 assert.ok(cashierRows(data, "receivables", indiaDate(), "").some(b => b.id === bill.id));
 assert.equal(cashierDailyReport(data, indiaDate()).collectedAmount, 200000);
 data = demoAction(data, admin, "reverse", data.payments[0].id, "Wrong entry");
 assert.equal(releaseCleared(data.bills[0], data.payments), false);
});

test("combined demo collection is atomic and validates amounts, references and approvals", () => {
 const data = fixtureSnapshot(); data.payments = [];
 const cashier = data.staff.find(p => p.role === "cashier")!;
 const body = { action: "collect_batch", requestId: crypto.randomUUID(), entries: [{ billId: data.bills[0].id, amountPaise: data.bills[0].amount_paise!, method: "GPay", transactionId: "0001" }, { billId: data.bills[2].id, amountPaise: data.bills[2].amount_paise!, method: "GPay", transactionId: "0001" }], payer: "customer", details: {} };
 assert.equal(sameCustomerBills(data.bills[0], data.bills).length, 2);
 const wrongCustomer = { ...body, entries: [body.entries[0], { billId: data.bills[1].id, amountPaise: data.bills[1].amount_paise!, method: "GPay", transactionId: "0001" }] };
 assert.throws(() => demoSettlement(data, cashier, normalizeSettlementRequest(wrongCustomer)), /one customer/);
 assert.equal(data.payments.length, 0);
 const unread = structuredClone(data); unread.bills[2].invoice_date = null;
 assert.throws(() => demoSettlement(unread, cashier, normalizeSettlementRequest(body)), /Readable submitted/);
 assert.equal(unread.payments.length, 0);
 const draft = structuredClone(data); draft.bills[2].uploads!.confirmed_at = null;
 assert.throws(() => demoSettlement(draft, cashier, normalizeSettlementRequest(body)), /Readable submitted/);
 const next = demoSettlement(data, cashier, normalizeSettlementRequest(body));
 assert.equal(next.payments.length, 2); assert.equal(next.payments[0].transaction_id, "0001");
 assert.equal(new Set(next.payments.map(p => p.collection_id)).size, 1);
 assert.equal(next.bills[0].status, "paid"); assert.equal(next.bills[2].status, "paid");
 assert.deepEqual(next.bills[1], data.bills[1], "unselected bill stays unchanged");
 assert.deepEqual(demoSettlement(next, cashier, normalizeSettlementRequest(body)), next, "retry does not duplicate payments");
 const credit = { ...body, action: "arrange", kind: "credit", details: { approvedBy: "Manager", approvedOn: "2026-11-28", dueDate: "2026-12-01" } };
 assert.throws(() => demoSettlement(data, cashier, normalizeSettlementRequest(credit)), /Refresh/);
 assert.throws(() => normalizeSettlementRequest({ ...body, entries: body.entries.map(e => ({ ...e, transactionId: " " })) }), /required/);
 assert.throws(() => normalizeSettlementRequest({ ...body, action: "arrange", kind: "credit" }), /approver/);
 assert.throws(() => normalizeSettlementRequest({ ...body, entries: [{ ...body.entries[0], amountPaise: -1 }] }), /Invalid/);
 // A bill can now repeat across entries -- that's how a split payment across methods
 // works -- as long as the entries for that bill together cover what's due.
 const ordinary = data.bills[1];
 const split = { action: "collect_batch", requestId: crypto.randomUUID(), payer: "customer", details: {},
  entries: [{ billId: ordinary.id, amountPaise: Math.floor(ordinary.amount_paise! / 2), method: "Cash" }, { billId: ordinary.id, amountPaise: ordinary.amount_paise! - Math.floor(ordinary.amount_paise! / 2), method: "GPay", transactionId: "9999" }] };
 const splitResult = demoSettlement(data, cashier, normalizeSettlementRequest(split));
 const splitPayments = splitResult.payments.filter(p => p.bill_id === ordinary.id);
 assert.equal(splitPayments.length, 2);
 assert.deepEqual(new Set(splitPayments.map(p => p.method)), new Set(["Cash", "GPay"]));
 assert.equal(splitResult.bills.find(b => b.id === ordinary.id)!.status, "paid");
 const short = { ...split, requestId: crypto.randomUUID(), entries: [{ ...split.entries[0] }] };
 assert.throws(() => demoSettlement(data, cashier, normalizeSettlementRequest(short)), /credit form for part payment/);
 assert.equal(rupees("2000.01"), 200001);
 for (const value of ["1e3", "NaN", "-1", "1.234", ""]) assert.throws(() => rupees(value));
 const missing: DeskBill = { ...data.bills[0], amount_paise: null };
 assert.equal(releaseCleared(missing, []), false);
});

test("gate-pass print document escapes user text and includes all photographed fields and QR", () => {
 const html = gatePassDocument({ id: "test", status: "Valid", number: 123, customerName: '<script>alert("x")</script>', vehicle: "KL01AB1234", issuedBy: "Cashier", issuedAt: "2026-11-19T18:30:00Z", documents: [{ billId: "1", invoiceNumber: "INV-1", invoiceDate: "2026-11-19", jobNumber: "RO-1", jobDate: "2026-11-18", amount: null }] }, "data:image/png;base64,AAA", "test-nonce");
 assert.ok(html.includes("GP-000123")); assert.ok(html.includes("20/11/2026"));
 assert.ok(html.includes("R.O./W.O. No.")); assert.ok(html.includes("Tax Inv. No."));
 assert.ok(html.includes("RO-1")); assert.ok(html.includes("INV-1")); assert.ok(html.includes("Gate pass QR code"));
 assert.ok(html.includes("Signature of Cashier / Advisor")); assert.ok(html.includes("A5 portrait"));
 assert.ok(!html.includes('<script>alert("x")</script>')); assert.ok(html.includes("&lt;script&gt;"));
 assert.ok(gatePassDocument({ status: "Invalid" }, "", "nonce").includes("Invalid"));
});

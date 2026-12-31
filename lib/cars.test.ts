import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSnapshot } from "./test-fixtures";
import type { DeskBill, Payment } from "./desk";
import type { BillGroup } from "./bill-group";
import type { Settlement } from "./settlement";
import { advisorCars, advisorNeeds, carMatches, carProgress, carVin, groupCars, groupMissing, myDay, waitingGroupFor } from "./cars";

const now = Date.parse("2026-12-31T06:00:00Z"), day = 86400000, ago = (days: number) => new Date(now - days * day).toISOString();
const base = fixtureSnapshot().bills[0], vin = (n: number) => "MBJTESTCAR" + (1000000 + n);
let serial = 0;
const bill = (b: Partial<DeskBill> & { days?: number } = {}): DeskBill => { const { days = 0, ...rest } = b, id = "b" + ++serial; return { ...base, id, upload_id: "u" + id, uploaded_by: "sa", customer_id: "c" + id, customer_reference: null, customer_name: "Test Customer", vehicle_no_display: "", vin: "", invoice_reference: "INV-" + id, amount_paise: 100000,
  settlement: null, group: null, gate_completed: false, cancelled_at: null, approval_status: "pending", status: "ready", created_at: ago(days), uploads: { original_filename: "t.pdf", confirmed_at: ago(days) }, field_confidence: { document: { kind: "invoice", billType: "Tax invoice", billedTo: "", typeEvidence: "" } }, ...rest }; };
const pay = (b: DeskBill, amount = b.amount_paise!): Payment => { b.approval_status = "approved"; return { id: "p" + b.id, bill_id: b.id, amount_paise: amount, method: "Cash", occurred_at: b.created_at, recorded_at: b.created_at, recorded_by: null, source: "cashier", reversal_of: null, reason: null }; };
const group = (over: Partial<BillGroup> = {}): BillGroup => ({ id: "g1", customer_id: "c", vehicle: "KL01", status: "waiting", declared_departments: ["accessories"], declared_total: 2, declared_by: "sa", created_at: ago(0), completed_at: null, completed_by: null, release_reason: null, ...over });
const roles: Record<string, string> = { sa: "service_advisor", acc: "accessories", bp: "service_advisor_bp" }, roleOf = (b: DeskBill) => roles[b.uploaded_by!];
const labels = { accessories: "Accessories", service_advisor_bp: "Service advisor BP" }, sizes = (bills: DeskBill[]) => groupCars(bills).map(c => c.bills.length).sort();
const settled = (state: string, over: Partial<Settlement> = {}) => ({ id: "s" + ++serial, kind: "credit", state, revoked: false, details: {}, ...over }) as unknown as Settlement;

test("one car's bills come together by VIN, then plate and customer, then customer", () => {
  assert.equal(carVin(" mbj-testcar1000001 "), vin(1)); assert.equal(carVin("MBJ123"), ""); assert.equal(carVin(null), "");
  assert.deepEqual(sizes([bill({ vin: vin(1), customer_id: "a" }), bill({ vin: vin(1), customer_id: "b", uploaded_by: "acc" })]), [2]);
  assert.deepEqual(sizes([bill({ vin: vin(1), customer_id: "a", vehicle_no_display: "KL01A1" }), bill({ vin: vin(2), customer_id: "a", vehicle_no_display: "KL01A1" })]), [1, 1], "two chassis are two cars");
  assert.deepEqual(sizes([bill({ customer_id: "a", vehicle_no_display: "KL 01 A 1" }), bill({ customer_id: "a", vehicle_no_display: "KL01A1" }), bill({ customer_id: "z", vehicle_no_display: "KL01A1" })]), [1, 2]);
  assert.deepEqual(sizes([bill({ customer_id: "a", vehicle_no_display: "KL01A1" }), bill({ customer_id: "a", vehicle_no_display: "KL01A1", vin: vin(3) })]), [2], "a bill without a VIN finds the car by plate");
  assert.deepEqual(sizes([bill({ customer_id: "a" }), bill({ customer_id: "a" }), bill({ customer_id: "b" })]), [1, 2]);
  assert.deepEqual(sizes([bill({ customer_id: "a" }), bill({ customer_id: "a", vin: vin(4) })]), [1, 1], "a counter sale is not put on a car");
});
test("a new visit starts once the car has left or a week has passed", () => {
  assert.deepEqual(sizes([bill({ vin: vin(1), days: 3, gate_completed: true }), bill({ vin: vin(1), days: 2, gate_completed: true }), bill({ vin: vin(1), days: 1 })]), [1, 2]);
  assert.deepEqual(sizes([bill({ vin: vin(1), days: 9 }), bill({ vin: vin(1), days: 1 })]), [1, 1]); assert.deepEqual(sizes([bill({ vin: vin(1), days: 6 }), bill({ vin: vin(1) })]), [2]);
  assert.deepEqual(sizes([bill({ vin: vin(1), days: 20, group: group() }), bill({ vin: vin(1), days: 1, group: group() })]), [2], "bills declared together stay together");
});
test("the steps show where a car stands, and approval only for credit or insurance", () => {
  const show = (bills: DeskBill[], payments: Payment[] = []) => { const p = carProgress(groupCars(bills)[0], payments, now); return p.steps.map(s => s.name + ":" + s.state + (s.note ? "(" + s.note + ")" : "")).join(" ") + " | " + p.stage + " " + p.due; };
  const plate = "KL01A1", one = bill({ vehicle_no_display: plate });
  assert.equal(show([one]), "Uploaded:done Paid:now Left:later | open 100000"); assert.equal(show([one], [pay(one)]), "Uploaded:done Paid:done Left:now | ready 0");
  one.gate_completed = true; assert.equal(show([one], [pay(one)]), "Uploaded:done Paid:done Left:done | finished 0");
  const sale = bill(); assert.equal(show([sale], [pay(sale)]), "Uploaded:done Paid:done | finished 0", "no vehicle, nothing to leave");
  const old = bill({ vehicle_no_display: plate, days: 3 }); assert.equal(show([old], [pay(old)]).split("|")[1], " finished 0", "a branch that does not scan at the gate");
  assert.equal(show([bill({ vin: vin(1), group: group() })]), "Uploaded:now(1 of 2 bills) Paid:later Left:later | open 100000");
  assert.equal(show([bill({ vin: vin(1), uploads: { original_filename: "t", confirmed_at: null } })]), "Uploaded:now(Not submitted) Paid:later Left:later | open 100000");
  const two = [bill({ vin: vin(1) }), bill({ vin: vin(1), uploaded_by: "acc" })]; assert.equal(show(two, [pay(two[0])]), "Uploaded:done Paid:now(1 of 2) Left:later | open 100000");
  const credit = (state: string) => bill({ vin: vin(1), settlement: settled(state, { acknowledged_at: ago(0) }), credit_limit_paise: 100000, approval_status: "approved" });
  assert.match(show([credit("pending")]), /Approved:now\(Waiting\) Paid:later/); assert.match(show([credit("returned")]), /Approved:stopped\(Returned\) Paid:later/); assert.equal(show([credit("approved")]), "Uploaded:done Approved:done Paid:done(On credit) Left:now | ready 0");
  assert.equal(show([bill({ vin: vin(1), cancelled_at: ago(0) })]), " | finished 0");
});
test("Needs you lists only this person's stuck bills, each with its own next step", () => {
  const g = group({ declared_departments: ["accessories", "service_advisor_bp"], declared_total: 3 }), draft = { original_filename: "t", confirmed_at: null }, back = settled("returned", { return_reason: "Add the due date" });
  const bills = [bill({ vehicle_no_display: "KL01A1", days: 5 }), bill({ vehicle_no_display: "KL01A2", days: 1 }), bill({ vehicle_no_display: "KL01A3", uploads: draft }), bill({ vehicle_no_display: "KL01A4", uploads: draft, invoice_reference: null }), bill({ vin: vin(5), vehicle_no_display: "KL01A5", group: g, days: 4 }), bill({ vin: vin(5), group: g, uploaded_by: "acc", days: 4 }),
    bill({ vehicle_no_display: "KL01A6", customer_id: "x", settlement: back }), bill({ vehicle_no_display: "KL01A6", customer_id: "x", settlement: back }), bill({ vehicle_no_display: "KL01A7", settlement: settled("draft") }), bill({ vehicle_no_display: "KL01A8", days: 6, uploaded_by: "acc" }), bill({ vehicle_no_display: "KL01A9", days: 6, cancelled_at: ago(1) }), bill({ vehicle_no_display: "KL01B1", days: 3, settlement: settled("pending") })];
  const needs = (id: string) => advisorNeeds(groupCars(bills), { bills, payments: [] }, { id }, roleOf, labels, now).map(n => n.kind + " " + n.title);
  assert.deepEqual(needs("sa"), ["returned KL01A6: credit request returned", "blocked KL01A4: cannot be submitted", "submit KL01A3: uploaded, not submitted", "unsent KL01A7: credit request not sent", "waiting KL01A5: waiting for the Service advisor BP bill", "unpaid KL01A1: unpaid for 5 days", "unpaid KL01B1: waiting for approval for 3 days"]);
  assert.deepEqual(needs("acc"), ["waiting KL01A5: waiting for the Service advisor BP bill", "unpaid KL01A8: unpaid for 6 days"]); assert.deepEqual(needs("nobody"), []);
  const paid = bills[0]; assert.ok(!advisorNeeds(groupCars([paid]), { bills: [paid], payments: [pay(paid)] }, { id: "sa" }, roleOf, labels, now).length);
  assert.deepEqual(groupMissing(group({ declared_total: 3 }), [bill({ group: g, uploaded_by: "acc" })], roleOf), ["accessories"], "each has sent one, so one may owe another");
});
test("cards are this person's cars, with accessories' oldest unpaid first", () => {
  const a = bill({ vin: vin(1), days: 5, uploaded_by: "acc" }), b = bill({ vin: vin(2), days: 2, uploaded_by: "acc" }), c = bill({ vin: vin(3), days: 1, uploaded_by: "acc" }), mine = bill({ vin: vin(2), days: 2 }), payments = [pay(c)], cars = groupCars([a, b, c, mine]);
  const order = (id: string, role: "accessories" | "service_advisor") => advisorCars(cars, payments, { id, role }, now).map(x => x.vin);
  assert.deepEqual(order("acc", "accessories"), [vin(1), vin(2), vin(3)]); assert.deepEqual(order("acc", "service_advisor"), [vin(3), vin(2), vin(1)]); assert.deepEqual(order("sa", "service_advisor"), [vin(2)]);
  assert.ok(carMatches(cars[0], vin(1).toLowerCase())); assert.ok(!carMatches(cars[0], "nothing"));
});
test("a bill for a car that is waited for needs no question", () => {
  const stale = bill({ vin: vin(1), created_at: ago(9), uploads: undefined, group: group({}) }); assert.equal(waitingGroupFor(bill({ vin: vin(1), created_at: ago(0), uploads: undefined }), [stale]), null, "an earlier visit");
  const waiting = bill({ vin: vin(1), customer_id: "a", group: group({ customer_id: "a", vehicle: "KL01A1" }) }), all = [waiting];
  assert.equal(waitingGroupFor(bill({ vin: vin(1), customer_id: "b" }), all)?.id, "g1"); assert.equal(waitingGroupFor(bill({ customer_id: "a", vehicle_no_display: "KL01 A1" }), all)?.id, "g1");
  assert.equal(waitingGroupFor(bill({ vin: vin(2) }), all), null); assert.equal(waitingGroupFor(bill({ vin: vin(1) }), [{ ...waiting, group: group({ status: "complete" }) }]), null);
});
test("my day counts this person's own bills, and keeps credit apart from what is unpaid", () => {
  const today = "2026-12-31", paid = bill({ amount_paise: 1000 }), part = bill({ amount_paise: 5000 }), credit = bill({ amount_paise: 7000, approval_status: "approved", credit_limit_paise: 7000, settlement: settled("approved", { acknowledged_at: ago(0) }) }), asked = bill({ amount_paise: 300, settlement: settled("pending") });
  const insured = bill({ amount_paise: 9000, customer_share_paise: 2000, approval_status: "approved", settlement: settled("approved", { kind: "insurance", acknowledged_at: ago(0) }) }), note = bill({ amount_paise: null, amount_evidence: "No monetary total stated; AMC", bill_type: "AMC", field_confidence: { document: { kind: "amc_note", billType: "AMC", billedTo: "", typeEvidence: "" } } });
  const old = bill({ amount_paise: 400, days: 3 }), oldPaid = bill({ amount_paise: 800, days: 3 }), gone = bill({ cancelled_at: ago(0) }), draft = bill({ uploads: { original_filename: "t.pdf", confirmed_at: null } }), other = bill({ uploaded_by: "acc" });
  const partly = { ...pay(part, 2000) }; part.approval_status = "pending"; const payments = [pay(paid), partly, pay(oldPaid)];
  const d = myDay([paid, part, credit, asked, insured, note, old, oldPaid, gone, draft, other], payments, { id: "sa" }, today);
  assert.equal(d.bills.length, 6); assert.equal(d.billed, 1000 + 5000 + 7000 + 300 + 9000); assert.equal(d.unpaid, 3000 + 300 + 2000); assert.equal(d.onCredit, 7000); assert.equal(myDay([bill({ amount_paise: 50, settlement: settled("approved"), approval_status: "approved", credit_limit_paise: 50 })], [], { id: "sa" }, today).unpaid, 50, "until the cashier accepts it"); assert.deepEqual(d.earlier, { count: 1, unpaid: 400 });
  assert.deepEqual(myDay([other], [], { id: "sa" }, today), { bills: [], billed: 0, unpaid: 0, onCredit: 0, earlier: { count: 0, unpaid: 0 } });
});

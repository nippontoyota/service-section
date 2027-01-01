import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSnapshot } from "./test-fixtures";
import { demoAction } from "./desk-demo";
import { demoApproval, normalizeApprovalRequest } from "./approval";
import { demoDeclareBillGroups } from "./bill-group";
import { cancelBlock, cancelOwner, demoCancelBill, demoKeepBill, demoReplaceBills, demoSetCanceller, mayCancel, normalizeReplacements, pdfAlreadySubmitted, replacedBy, replacementMatches, replaces, submittedPdfMessage, validateReplacement } from "./cancellation";
import { canApprove, cashierDailyReport, groupCustomers, indiaDate, isAccountType, jobTitle, report, reviewsRequests, type Snapshot } from "./desk";
import { cashierRows, releaseCleared, sameCustomerBills, sameVehicleBills } from "./settlement";

const who = (data: Snapshot, id: string) => data.staff.find(p => p.id === id)!;
function setup() {
  const data = fixtureSnapshot(); data.payments = [];
  for (const b of data.bills) { b.approval_status = "pending"; b.approved_at = null; b.approved_by = null; }
  who(data, "demo-accessories").can_cancel_accessories = true;
  return data;
}
// Bills 0 and 2 belong to the same customer; put them on one vehicle for one amount.
function pair(uploader = "demo-advisor") {
  const data = setup(), [old, , next] = data.bills;
  for (const b of [old, next]) { b.uploaded_by = uploader; b.vehicle_no_display = "KL 07 AB 1234"; b.amount_paise = 100000; }
  next.uploads = { ...next.uploads!, confirmed_at: null };
  return { data, old, next };
}

test("each department's bills answer to their own canceller", () => {
  const data = setup(), bill = data.bills[1];
  for (const [uploader, canceller] of [["demo-advisor", "demo-tl"], ["demo-counter-sale", "demo-tl"], ["demo-bp-advisor", "demo-bp-manager"], ["demo-accessories", "demo-accessories"]]) {
    bill.uploaded_by = uploader;
    assert.deepEqual(data.staff.filter(p => mayCancel(p, bill, data)).map(p => p.id), [canceller], uploader);
  }
  who(data, "demo-tl").can_approve = false; bill.uploaded_by = "demo-advisor";
  assert.ok(!mayCancel(who(data, "demo-tl"), bill, data), "an oversight Team Leader cannot cancel");
  who(data, "demo-accessories").can_cancel_accessories = false; bill.uploaded_by = "demo-accessories";
  assert.ok(!mayCancel(who(data, "demo-accessories"), bill, data), "an unassigned accessories person cannot cancel");
  bill.cancel_by = null; assert.equal(cancelOwner(bill, data), null, "the server's answer wins");
});
test("a BP bill goes to the Team Leader only while another department's bill is live on the same vehicle", () => {
  const { data, old, next } = pair(); old.uploaded_by = "demo-bp-advisor"; next.uploads!.confirmed_at = new Date().toISOString();
  assert.equal(cancelOwner(old, data), "team_leader");
  next.gate_completed = true; assert.equal(cancelOwner(old, data), "bp_team_leader");
  next.gate_completed = false; next.vehicle_no_display = "KL 99 Z 1"; assert.equal(cancelOwner(old, data), "bp_team_leader");
  who(data, "demo-bp-manager").active = false; assert.equal(cancelOwner(old, data), "team_leader", "no BP Team Leader in the branch");
});
test("a chosen counter sale person cancels counter bills instead of the Team Leader, and a branch without one keeps mixed BP bills with the BP Manager", () => {
  const { data, old, next } = pair("demo-counter-sale"), admin = who(data, "demo-admin");
  assert.throws(() => demoSetCanceller(data, admin, "demo-accessories", true, "counter_sale"), /active counter sale account/);
  const on = demoSetCanceller(data, admin, "demo-counter-sale", true, "counter_sale"), bill = on.bills.find(b => b.id === old.id)!;
  assert.deepEqual(on.staff.filter(p => mayCancel(p, bill, on)).map(p => p.id), ["demo-counter-sale"]);
  assert.ok(demoCancelBill(on, who(on, "demo-counter-sale"), old.id, "Wrong bill").bills.find(b => b.id === old.id)!.cancelled_at);
  assert.throws(() => demoSetCanceller({ ...on, staff: [...on.staff, { ...who(on, "demo-counter-sale"), id: "cs2", can_cancel_counter_sale: false }] }, admin, "cs2", true, "counter_sale"), /already cancels counter sale bills/);
  next.uploads!.confirmed_at = new Date().toISOString(); old.uploaded_by = "demo-bp-advisor"; assert.equal(cancelOwner(old, data), "team_leader");
  for (const p of data.staff) if (p.role === "team_leader") p.active = false;
  assert.equal(cancelOwner(old, data), "bp_team_leader");
});
test("replacing asks, links, and never cancels by itself", () => {
  const { data, old, next } = pair();
  assert.deepEqual(replacementMatches(next, data).map(b => b.id), [old.id]);
  assert.throws(() => validateReplacement(next, data, undefined), /replaces DEMO-2600/); assert.throws(() => validateReplacement(next, data, "someone-else"), /replaces/);
  validateReplacement(next, data, false); validateReplacement(next, data, old.id);
  next.uploads!.confirmed_at = new Date().toISOString();
  demoReplaceBills(data, who(data, "demo-advisor"), [next], { [next.id]: old.id });
  assert.equal(old.cancelled_at, undefined); assert.equal(replacedBy(old, data.bills)?.id, next.id); assert.equal(replaces(next, data.bills)?.id, old.id);
  const kept = demoKeepBill(data, who(data, "demo-tl"), old.id); assert.equal(replacedBy(kept.bills[0], kept.bills), null);
  assert.throws(() => demoKeepBill(data, who(data, "demo-bp-manager"), old.id), /not authorised/);
  const done = demoCancelBill(data, who(data, "demo-tl"), old.id, "Replaced"); assert.ok(done.bills[0].cancelled_at); assert.equal(replaces(done.bills[2], done.bills)?.cancelled, true);
});
test("a different amount, vehicle or a settled bill is not a replacement match", () => {
  const { data, old, next } = pair();
  next.amount_paise = 1; assert.equal(replacementMatches(next, data).length, 0); next.amount_paise = 100000;
  old.vehicle_no_display = "KL 1"; assert.equal(replacementMatches(next, data).length, 0); old.vehicle_no_display = next.vehicle_no_display;
  old.status = "paid"; assert.equal(replacementMatches(next, data).length, 0); old.status = "ready";
  old.cancelled_at = "x"; assert.equal(replacementMatches(next, data).length, 0);
});
test("a cancelled bill leaves totals, collections, matching bills and release", () => {
  const { data, old, next } = pair(); next.uploads!.confirmed_at = new Date().toISOString();
  const before = report(data), done = demoCancelBill(data, who(data, "demo-tl"), old.id, "Wrong"), after = report(done), [gone, , live] = done.bills;
  assert.equal(before.unpaidAmount - after.unpaidAmount, 100000); assert.equal(before.pending.length - after.pending.length, 1);
  assert.equal(cashierDailyReport(done, indiaDate()).bills, data.bills.length - 1);
  assert.equal(groupCustomers([gone, live])[0].total, 100000); assert.equal(groupCustomers([gone, live])[0].bills.length, 2, "still listed");
  assert.deepEqual(sameVehicleBills(live, done.bills).map(b => b.id), [live.id]); assert.deepEqual(sameCustomerBills(live, done.bills).map(b => b.id), [live.id]);
  assert.ok(!cashierRows(done, "overview", indiaDate(), "").some(b => b.id === gone.id)); assert.equal(releaseCleared(gone, []), false);
  assert.throws(() => demoAction(done, who(done, "demo-cashier"), "collect", gone.id, "", "Cash"), /was cancelled/);
  assert.throws(() => demoCancelBill(done, who(done, "demo-tl"), gone.id, "again"), /already cancelled/);
});
test("collected, departed and shared bills explain why they cannot be cancelled", () => {
  const { data, old, next } = pair();
  const paid = demoAction(data, who(data, "demo-cashier"), "collect", old.id, "", "Cash"); assert.match(cancelBlock(paid.bills[0], paid)!, /reverse the collection/);
  old.gate_completed = true; assert.match(cancelBlock(old, data)!, /already left/); old.gate_completed = false;
  const s = { id: "s1", number: 1, kind: "credit" as const, state: "pending" as const, details: {}, revoked: false, created_at: "", recorded_by: "demo-advisor" };
  old.settlement = { ...s }; next.settlement = { ...s }; assert.match(cancelBlock(old, data)!, /rejects the request/);
  old.settlement.state = "approved"; next.settlement.state = "approved"; assert.match(cancelBlock(old, data)!, /administrator must revoke/);
  next.settlement = null; assert.equal(cancelBlock(old, data), null);
  assert.equal(demoCancelBill(data, who(data, "demo-tl"), old.id, "Wrong").bills[0].settlement!.revoked, true);
});
test("an advisor can take a bill off a returned request but not add one", () => {
  const { data, old, next } = pair(); next.uploads!.confirmed_at = new Date().toISOString();
  const save = (d: Snapshot, bills: string[], extra = {}) => demoApproval(d, who(d, "demo-advisor"), normalizeApprovalRequest({ action: "save_request", requestId: crypto.randomUUID(), kind: "credit", entries: bills.map(billId => ({ billId, creditPaise: 1 })), details: { responsibleStaffId: "demo-advisor" }, ...extra }));
  let d = save(data, [old.id, next.id]); const s = d.bills[0].settlement!;
  d = save(d, [next.id], { settlementId: s.id, revision: s.revision });
  assert.equal(d.bills[0].settlement, null); assert.equal(d.bills[0].payment_route, "ordinary"); assert.equal(d.bills[2].settlement!.id, s.id);
  assert.throws(() => save(d, [old.id, next.id], { settlementId: s.id, revision: d.bills[2].settlement!.revision }), /locked/);
});
test("a replacement does not complete a group that still waits on another department", () => {
  const { data, old, next } = pair(); const two = { hasOtherBills: true, departments: ["service_advisor", "accessories"], totalCount: 2 };
  demoDeclareBillGroups(data, { id: "demo-advisor" }, [old], { [old.id]: two }); next.uploads!.confirmed_at = new Date().toISOString();
  demoReplaceBills(data, { id: "demo-advisor" }, [next], { [next.id]: old.id }); demoDeclareBillGroups(data, { id: "demo-advisor" }, [next], { [next.id]: two });
  assert.equal(data.bills[2].group!.status, "waiting"); assert.equal(data.bills[2].group!.id, data.bills[0].group!.id);
});
test("one accessories canceller per branch, set by the administrator", () => {
  const data = setup(); data.staff.push({ ...who(data, "demo-accessories"), id: "acc2", full_name: "Second", can_cancel_accessories: false });
  assert.throws(() => demoSetCanceller(data, who(data, "demo-admin"), "acc2", true, "accessories"), /already cancels/); assert.throws(() => demoSetCanceller(data, who(data, "demo-tl"), "acc2", true, "accessories"), /Super admin/);
  const off = demoSetCanceller(data, who(data, "demo-admin"), "demo-accessories", false, "accessories"); assert.equal(who(demoSetCanceller(off, who(off, "demo-admin"), "acc2", true, "accessories"), "acc2").can_cancel_accessories, true);
});
test("replacement answers are validated before they reach the database", () => {
  assert.equal(normalizeReplacements(undefined), null); assert.deepEqual(normalizeReplacements({ a: "b", c: false }), { a: "b", c: false });
  for (const bad of [[], "x", { a: true }, { a: "" }, { a: null }]) assert.throws(() => normalizeReplacements(bad), /Invalid/);
});
test("a PDF is a duplicate only while one of its bills is live", () => {
  const data = setup(), [a, b] = data.bills;
  for (const x of [a, b]) { x.upload_id = "same"; x.uploads = { ...x.uploads!, file_hash: "h" }; }
  assert.equal(pdfAlreadySubmitted(data.bills, "h"), true); assert.equal(pdfAlreadySubmitted(data.bills, "h", "same"), false, "not a duplicate of itself");
  a.cancelled_at = new Date().toISOString(); assert.equal(pdfAlreadySubmitted(data.bills, "h"), true, "the other bill in the PDF is live");
  b.cancelled_at = a.cancelled_at; assert.equal(pdfAlreadySubmitted(data.bills, "h"), false); assert.equal(pdfAlreadySubmitted(data.bills, undefined), false);
  assert.match(submittedPdfMessage(["TXK-1", null]), /already been submitted as TXK-1\./); assert.match(submittedPdfMessage([null]), /already been submitted\. Use/);
});

test("a Service Manager and a BP Manager cancel what the matching leader cancels, and only managers approve for BP", () => {
  const data = setup(), bill = data.bills[0], tl = who(data, "demo-tl"), bp = who(data, "demo-bp-manager");
  data.staff.push({ ...tl, id: "sm", manager: true }, { ...bp, id: "bpm", manager: true });
  bill.uploaded_by = "demo-advisor"; assert.ok(mayCancel(who(data, "sm"), bill, data)); assert.ok(!mayCancel(who(data, "bpm"), bill, data));
  assert.deepEqual(["demo-tl", "sm", "demo-bp-manager", "bpm", "demo-cashier"].map(id => reviewsRequests(who(data, id))), [true, true, false, true, false]);
  assert.ok(!canApprove(bp)); assert.ok(canApprove(who(data, "bpm")));
  assert.deepEqual(["demo-tl", "sm", "demo-bp-manager", "bpm"].map(id => jobTitle(who(data, id))), ["Team Leader", "Service Manager", "BP Team Leader", "BP Manager"]);
  assert.ok(isAccountType("bp_manager")); for (const bad of ["manager", "toString", null, ""]) assert.ok(!isAccountType(bad));
});

test("where a branch has a General Manager, only they cancel, whatever the department", () => {
  const data = setup(), bill = data.bills[1]; who(data, "demo-counter-sale").can_cancel_counter_sale = true;
  const gm = { ...who(data, "demo-tl"), id: "gm", staff_id: "gm", full_name: "General Head", general_manager: true }; data.staff.push(gm, { ...gm, id: "sm", staff_id: "sm", general_manager: false, manager: true });
  assert.ok(isAccountType("general_manager")); assert.equal(jobTitle(gm), "General Manager");
  for (const uploader of ["demo-advisor", "demo-counter-sale", "demo-bp-advisor", "demo-accessories"]) { bill.uploaded_by = uploader; assert.deepEqual(data.staff.filter(p => mayCancel(p, bill, data)).map(p => p.id), ["gm"], uploader); }
  assert.throws(() => demoCancelBill(data, who(data, "demo-tl"), bill.id, "Wrong"), /not authorised/); assert.ok(demoCancelBill(data, gm, bill.id, "Wrong").bills.find(b => b.id === bill.id)!.cancelled_at);
  // The department rules come back if that login is turned off.
  gm.active = false; bill.uploaded_by = "demo-accessories"; assert.deepEqual(data.staff.filter(p => p.active && mayCancel(p, bill, data)).map(p => p.id), ["demo-accessories"]);
});

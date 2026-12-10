import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSnapshot } from "./test-fixtures";
import { demoAction } from "./desk-demo";
import { demoSettlement, normalizeSettlementRequest } from "./settlement";
import { demoDeclareBillGroups, demoReleaseBillGroup, isBillGroupWaiting, validateDeclaration } from "./bill-group";

test("validateDeclaration enforces the mandatory prompt and, when other bills exist, the department and count details", () => {
  assert.throws(() => validateDeclaration(undefined), /Say whether/);
  assert.throws(() => validateDeclaration({ hasOtherBills: "yes" as unknown as boolean }), /Say whether/);
  assert.doesNotThrow(() => validateDeclaration({ hasOtherBills: false }));
  assert.throws(() => validateDeclaration({ hasOtherBills: true }), /departments/);
  assert.throws(() => validateDeclaration({ hasOtherBills: true, departments: ["accessories"] }), /invoices/);
  assert.throws(() => validateDeclaration({ hasOtherBills: true, departments: ["not_a_role"], totalCount: 2 }), /departments/);
  assert.throws(() => validateDeclaration({ hasOtherBills: true, departments: ["accessories", "accessories"], totalCount: 2 }), /departments/);
  assert.throws(() => validateDeclaration({ hasOtherBills: true, departments: ["accessories"], totalCount: 1 }), /invoices/);
  assert.doesNotThrow(() => validateDeclaration({ hasOtherBills: true, departments: ["accessories", "counter_sale"], totalCount: 2 }));
});

test("declaring other bills opens a waiting group; a same customer+vehicle upload joins it and completes it at the declared total", () => {
  const data = fixtureSnapshot();
  const [a, b] = data.bills; // same vehicle number, different customer_id in the fixture
  b.customer_id = a.customer_id; b.vehicle_no_display = a.vehicle_no_display;
  demoDeclareBillGroups(data, { id: "demo-advisor" }, [a], { [a.id]: { hasOtherBills: true, departments: ["accessories"], totalCount: 2 } });
  assert.ok(isBillGroupWaiting(a));
  assert.equal(a.group!.declared_total, 2);
  assert.equal(data.audit[0].action, "declared_bill_group");
  demoDeclareBillGroups(data, { id: "demo-accessories" }, [b], { [b.id]: { hasOtherBills: false } });
  assert.equal(b.group!.id, a.group!.id);
  assert.equal(data.audit[0].action, "bill_group_complete");
  assert.equal(a.group!.status, "complete");
  assert.equal(b.group!.status, "complete");
});

test("a bill for a different vehicle never joins an unrelated open group", () => {
  const data = fixtureSnapshot();
  const [a, , , c] = data.bills;
  demoDeclareBillGroups(data, { id: "demo-advisor" }, [a], { [a.id]: { hasOtherBills: true, departments: ["accessories"], totalCount: 2 } });
  demoDeclareBillGroups(data, { id: "demo-counter-sale" }, [c], { [c.id]: { hasOtherBills: false } });
  assert.equal(c.group, undefined);
  assert.ok(isBillGroupWaiting(a));
});

test("any uploader with a bill in the group can release it early, with a reason; others cannot", () => {
  const data = fixtureSnapshot();
  const [a] = data.bills;
  const advisor = data.staff.find(p => p.role === "service_advisor")!;
  const accessories = data.staff.find(p => p.role === "accessories")!;
  demoDeclareBillGroups(data, advisor, [a], { [a.id]: { hasOtherBills: true, departments: ["accessories"], totalCount: 2 } });
  const groupId = a.group!.id;
  assert.throws(() => demoReleaseBillGroup(data, accessories, groupId, "Customer is leaving"), /Only staff with a bill/);
  assert.throws(() => demoReleaseBillGroup(data, advisor, groupId, ""), /Reason required/);
  const released = demoReleaseBillGroup(data, advisor, groupId, "Customer is leaving");
  assert.equal(released.bills[0].group!.status, "complete");
  assert.equal(released.bills[0].group!.release_reason, "Customer is leaving");
  assert.throws(() => demoReleaseBillGroup(released, advisor, groupId, "Again"), /already released/);
});

test("cashier collection and approval are held while a bill's group is still waiting, and open up once it completes", () => {
  const data = fixtureSnapshot();
  const [a] = data.bills;
  a.settlement = undefined; a.approval_status = "pending"; a.approved_by = null; a.approved_at = null;
  const advisor = data.staff.find(p => p.role === "service_advisor")!;
  const cashier = data.staff.find(p => p.role === "cashier")!;
  demoDeclareBillGroups(data, advisor, [a], { [a.id]: { hasOtherBills: true, departments: ["accessories"], totalCount: 2 } });
  assert.throws(() => demoAction(data, cashier, "approve", a.id), /Other departments/);
  assert.throws(() => demoSettlement(data, cashier, normalizeSettlementRequest({ action: "collect_batch", requestId: crypto.randomUUID(), entries: [{ billId: a.id, amountPaise: a.amount_paise, method: "Cash" }], payer: "customer", details: {} })), /Other departments/);
  const released = demoReleaseBillGroup(data, advisor, a.group!.id, "Customer is leaving");
  const approved = demoAction(released, cashier, "approve", a.id);
  assert.equal(approved.bills.find(b => b.id === a.id)!.approval_status, "approved");
});

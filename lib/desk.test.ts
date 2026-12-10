import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSnapshot } from "./test-fixtures";
import { teamLeaderBranchBills } from "./desk";

test("team leader's branch dashboard keeps only service_advisor bills, settlement or not", () => {
  const data = fixtureSnapshot();
  const accessoriesBill = data.bills[0];
  accessoriesBill.uploaded_by = "demo-accessories";
  accessoriesBill.settlement = null;
  const accessoriesBillWithSettlement = data.bills[1];
  const advisorBill = data.bills[2];
  advisorBill.uploaded_by = "demo-advisor";
  accessoriesBillWithSettlement.uploaded_by = "demo-accessories";
  accessoriesBillWithSettlement.settlement = { id: crypto.randomUUID(), number: 1, kind: "credit", state: "approved", details: {}, revoked: false, created_at: new Date().toISOString(), recorded_by: "demo-tl" };

  const result = teamLeaderBranchBills(data.bills, data.staff);

  assert.ok(result.some(b => b.id === advisorBill.id), "service_advisor's own bill stays visible");
  assert.ok(!result.some(b => b.id === accessoriesBill.id), "accessories bill without a settlement is excluded");
  assert.ok(!result.some(b => b.id === accessoriesBillWithSettlement.id), "accessories bill with a settlement is still excluded from the general dashboard");
});

import assert from "node:assert/strict";
import test from "node:test";
import { dayReceipts, fromInsurers, linesTotal, takenByAccounts } from "./accounts";
import type { DeskBill, Payment, Role, Snapshot, Staff } from "./desk";
import { demoConfirmHandover, handovers, handoverWaiting, needsHandover } from "./handover";
import { demoSettlement, normalizeSettlementRequest, recordablePayers } from "./settlement";
import { fixtureSnapshot } from "./test-fixtures";

const person = (role: Role, more: Partial<Staff> = {}): Staff => ({ id: role, staff_id: role, full_name: role, role, active: true, must_change_password: false, branch_id: "B", ...more });
const cashier = person("cashier"), accounts = person("accounts_head"), leader = person("team_leader"), bpManager = person("bp_team_leader", { manager: true });
const payment = (id: string, more: Partial<Payment> = {}): Payment => ({ id, bill_id: "b1", amount_paise: 1000, method: "Cash", occurred_at: "2026-12-30T05:00:00Z", recorded_at: "2026-12-30T05:00:00Z", recorded_by: "team_leader", source: "cashier", reversal_of: null, reason: null, taken_by: "leader", handover_due: true, handed_over_at: null, ...more });
function start(kind: "credit" | "insurance" | null, more: Partial<DeskBill> = {}, state = "approved") {
  const data = fixtureSnapshot();
  data.bills = [{ ...data.bills[0], id: "b1", approval_status: "pending", cancelled_at: null, amount_paise: 100000, customer_share_paise: kind === "insurance" ? 40000 : null, group: undefined,
    settlement: kind ? { id: "s1", number: 1, kind, state, revoked: false, details: {}, created_at: "2026-12-29T05:00:00Z", recorded_by: "x" } as unknown as DeskBill["settlement"] : undefined, ...more }];
  data.payments = []; data.staff = [cashier, accounts, leader, bpManager];
  return data;
}

test("each person can record only the payments they are allowed to, before the cashier accepts", () => {
  const who = (data: Snapshot, actor: Staff) => recordablePayers(data.bills[0], data.payments, actor);
  const credit = start("credit"), insurance = start("insurance"), ordinary = start(null);
  for (const [actor, onCredit, onInsurance, onOrdinary] of [
    [cashier, ["customer"], ["customer", "insurer"], ["customer"]], [accounts, ["customer"], ["insurer", "customer"], []], [leader, ["customer"], [], []], [bpManager, ["customer"], [], []],
    // Head office, a Team Leader who does not approve, a BP Team Leader who is not the manager, and advisors.
    [person("accounts_head", { branch_id: null }), [], [], []], [person("team_leader", { can_approve: false }), [], [], []], [person("bp_team_leader"), [], [], []], [person("service_advisor"), [], [], []], [person("super_admin"), [], [], []], [person("team_leader", { general_manager: true }), [], [], []],
  ] as [Staff, string[], string[], string[]][]) assert.deepEqual([who(credit, actor), who(insurance, actor), who(ordinary, actor)], [onCredit, onInsurance, onOrdinary], actor.role);
  for (const state of ["draft", "pending", "returned", "revoked"]) for (const actor of [cashier, accounts, leader]) assert.deepEqual(who(start("credit", {}, state), actor), [], state);
  // Once the customer's share is paid, only the insurer is left to pay.
  insurance.payments = [payment("p", { amount_paise: 40000, payer: "customer" })];
  assert.deepEqual([who(insurance, cashier), who(insurance, accounts)], [["insurer"], ["insurer"]]);
  credit.payments = [payment("p", { amount_paise: 100000 })]; for (const actor of [cashier, accounts, leader]) assert.deepEqual(who(credit, actor), []);
});

test("a leader's cash settles the bill now and joins the cashier's receipts when it is confirmed", () => {
  assert.deepEqual(["Cash", "Cheque", "Demand Draft", "Other: coupon", "GPay", "Card", "Bank Transfer"].map(needsHandover), [true, true, true, true, false, false, false]);
  const pay = (data: Snapshot, actor: Staff, amountPaise: number, method: string, payer = "customer") => demoSettlement(data, actor, normalizeSettlementRequest({ action: "collect_batch", requestId: crypto.randomUUID(), payer, details: {}, entries: [{ billId: "b1", amountPaise, method, transactionId: "R1" }] }));
  let data = pay(pay(start("credit"), leader, 60000, "Cash"), leader, 40000, "GPay");
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }), total = () => dayReceipts(data, today).reduce((sum, g) => sum + g.total, 0);
  assert.equal(data.bills[0].status, "paid"); assert.equal(total(), 40000, "GPay counts at once, cash does not");
  const [held] = handovers(data); assert.deepEqual([held.by, held.total, held.rows.length], ["team_leader", 60000, 1]); assert.deepEqual(handovers(data, "bp_team_leader"), []);
  for (const actor of [leader, accounts]) assert.throws(() => demoConfirmHandover(data, actor, [held.rows[0].payment.id]), /Only the cashier/);
  data = demoConfirmHandover(data, cashier, [held.rows[0].payment.id]); assert.deepEqual(handovers(data), []); assert.equal(total(), 100000);
  assert.equal(demoConfirmHandover(data, cashier, [held.rows[0].payment.id]).payments.find(p => p.handover_due)!.handed_over_at, data.payments.find(p => p.handover_due)!.handed_over_at);
  assert.throws(() => pay(start("insurance"), leader, 100, "Cash"), /cannot be recorded here/); assert.throws(() => pay(start(null), accounts, 100000, "Cash"), /cannot be recorded here/);
});

test("receipts use the day the money arrived, and leave out what accounts took", () => {
  const data = start("credit"), sum = (from: string, to = from) => dayReceipts(data, from, to).reduce((n, g) => n + linesTotal(g.rows), 0);
  data.payments = [payment("held", { amount_paise: 1 }), payment("given", { amount_paise: 20, handed_over_at: "2026-12-31T05:00:00Z", handed_over_to: "cashier" }),
    payment("own", { amount_paise: 300, taken_by: "cashier", handover_due: false }), payment("before", { amount_paise: 4000, taken_by: undefined, handover_due: undefined, handed_over_at: undefined }), payment("office", { amount_paise: 50000, taken_by: "accounts", handover_due: false })];
  assert.deepEqual([sum("2026-12-30"), sum("2026-12-31"), sum("2026-12-29", "2026-12-31")], [4300, 20, 4320]); assert.equal(linesTotal(takenByAccounts(data, "2026-12-30")), 50000);
  data.payments.push(payment("insurer", { amount_paise: 600000, payer: "insurer", method: "Cheque", taken_by: "cashier", handover_due: false }));
  assert.equal(sum("2026-12-30"), 4300); assert.equal(linesTotal(fromInsurers(data, "2026-12-30")), 600000);
  // A reversal undoes only what had been counted.
  data.payments.push(payment("undoHeld", { amount_paise: -1, source: "reversal", reversal_of: "held" }), payment("undoGiven", { amount_paise: -20, source: "reversal", reversal_of: "given", recorded_at: "2026-12-31T08:00:00Z", handed_over_at: "2026-12-31T08:00:00Z" }));
  assert.equal(sum("2026-12-31"), 0); assert.equal(handoverWaiting(data.payments[0], data.payments), false); assert.deepEqual(handovers(data), []);
});

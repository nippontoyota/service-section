import { arrangementApproved, approvalState, cashierAccessible, type ApprovalEntry, type ApprovalState, type Followup } from "./approval";
import { needsHandover } from "./handover";
import { balance, canApprove, collected, customerKey, reviewsRequests, indiaDate, isCancelled, isPaid, isSupportingNote, paymentMethod, transactionId, type DeskBill, type Payment, type Snapshot, type Staff } from "./desk";

export type SettlementDetails = {
  insurer?: string; contactPerson?: string; contactNumber?: string; responsibleStaff?: string; responsibleStaffId?: string;
  // The Nippon employee who answers for a credit. Listed = the server found the ID on the company list.
  employeeId?: string; employeeName?: string; employeeDepartment?: string; employeeBranch?: string; employeeListed?: boolean;
  approvedBy?: string; approvedOn?: string; dueDate?: string; remarks?: string;
  followup1?: string; followup2?: string;
};
export type Settlement = { state?: ApprovalState; revision?: number; advisor_name?: string; approved_name?: string; approved_title?: string | null; approved_by?: string; approved_at?: string; acknowledged_at?: string; return_reason?: string; proposal?: ApprovalEntry[]; followups?: Followup[]; submitted_snapshot?: unknown; approved_snapshot?: unknown; id: string; number: number; kind: "insurance" | "credit"; details: SettlementDetails; revoked: boolean; created_at: string; recorded_by: string | null; receipt_number?: number | null; receipt_issued_at?: string | null; receipt_issued_by?: string | null };
// method/transactionId travel per entry (per payment line), not once for the whole
// batch, so one bill's payment can be split across several methods in one submission.
export type SettlementEntry = { billId: string; amountPaise: number; method: string; transactionId: string | null; customerSharePaise?: number };
export type SettlementRequest = {
  action: "collect_batch" | "arrange" | "update_settlement" | "revoke_settlement";
  requestId: string; entries: SettlementEntry[]; payer: "customer" | "insurer";
  kind?: "insurance" | "credit"; settlementId?: string; details: SettlementDetails;
};
export const vehicleKey = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
// Mirrors gate_plate() in SQL: "MV01 GSJ26" is a branch code and job-card series misread as a plate.
export const plateKey = (value: string) => vehicleKey(value).replace(/^[A-Z]{2}\d{2}[A-Z]?(GSJ|BPJ|BPE)\d{2}$/, "");
export const submittedDay = (bill: DeskBill) => bill.uploads?.confirmed_at ? indiaDate(bill.uploads.confirmed_at) : "";
export function payerCollected(bill: Pick<DeskBill, "id">, payments: Payment[], payer: "customer" | "insurer") {
  return payments.filter(p => p.bill_id === bill.id && !p.is_archived && (p.payer || "customer") === payer).reduce((sum, p) => sum + p.amount_paise, 0);
}
export function payerBalance(bill: Pick<DeskBill, "id" | "amount_paise" | "customer_share_paise" | "settlement">, payments: Payment[], payer: "customer" | "insurer" = "customer") {
  if (bill.amount_paise === null) return null;
  const insurance = bill.settlement?.kind === "insurance";
  const share = insurance ? bill.customer_share_paise ?? bill.amount_paise : bill.amount_paise;
  return (payer === "customer" ? share : insurance ? bill.amount_paise - share : 0) - payerCollected(bill, payments, payer);
}
// Whose payment this person can record on this bill, the likelier one first. app_settle_bills decides the
// same way. The cashier need not have accepted the request yet: that is only for the gate pass.
export function recordablePayers(bill: DeskBill, payments: Payment[], actor: Staff): ("customer" | "insurer")[] {
  const s = bill.settlement;
  if (!bill.uploads?.confirmed_at || isCancelled(bill) || isSupportingNote(bill) || !arrangementApproved(s) || s?.revoked) return [];
  const leader = reviewsRequests(actor) && canApprove(actor) && !actor.general_manager;
  const allowed: ("customer" | "insurer")[] = actor.role === "cashier" ? ["customer", "insurer"] : actor.role === "accounts_head" && actor.branch_id && s ? ["insurer", "customer"] : leader && s?.kind === "credit" ? ["customer"] : [];
  return allowed.filter(payer => (payerBalance(bill, payments, payer) ?? 0) > 0);
}
export function releaseCleared(bill: DeskBill, payments: Payment[]) {
  if (!bill.uploads?.confirmed_at || isCancelled(bill) || !cashierAccessible(bill)) return false;
  if (isSupportingNote(bill) || isPaid(bill, payments)) return true;
  if (bill.approval_status !== "approved" || !bill.settlement || bill.settlement.revoked || bill.amount_paise === null) return false;
  return bill.settlement.kind === "insurance" ? payerBalance(bill, payments) === 0
    : balance(bill, payments)! <= (bill.credit_limit_paise ?? -1);
}
export function settlementStatus(bill: DeskBill, payments: Payment[]) {
  if (bill.settlement && !arrangementApproved(bill.settlement)) return ({ draft: "Request draft", pending: "Awaiting TL approval", returned: "Returned by TL", revoked: "Approval revoked" } as Record<string, string>)[approvalState(bill.settlement)] || "Awaiting TL approval";
  if (isPaid(bill, payments)) return "Paid in full";
  if (bill.settlement?.state === "approved" && !bill.settlement.acknowledged_at) return "TL approved · awaiting cashier";
  if (isSupportingNote(bill)) return "No collection required";
  if (bill.settlement?.revoked) return "Approval revoked";
  if (bill.settlement?.kind === "credit") return releaseCleared(bill, payments) ? "Credit outstanding" : "Credit needs review";
  if (bill.settlement?.kind === "insurance") return payerBalance(bill, payments) === 0 ? "Insurer outstanding" : "Customer share due";
  return collected(bill, payments) > 0 ? "Part paid" : "In progress";
}
// Mirrors gate_bills() in SQL: the customer's bills with this plate, and any bill with the same chassis.
export function sameVehicleBills(selected: DeskBill, bills: DeskBill[]) {
  const live = bills.filter(b => b.uploads?.confirmed_at && !isCancelled(b)), chassis = vehicleKey(selected.vin);
  const plate = plateKey(selected.vehicle_no_display) || (chassis && live.map(b => vehicleKey(b.vin) === chassis ? plateKey(b.vehicle_no_display) : "").find(Boolean)) || "";
  const samePlate = (b: DeskBill) => (b.customer_id || customerKey(b)) === (selected.customer_id || customerKey(selected))
    && plateKey(b.vehicle_no_display) === plate && Boolean(plate || (!chassis && !vehicleKey(b.vin)));
  const cars = new Set([chassis, ...(plate ? live.filter(samePlate).map(b => vehicleKey(b.vin)) : [])].filter(Boolean));
  return live.filter(b => b.id === selected.id || samePlate(b) || cars.has(vehicleKey(b.vin)))
    .sort((a, b) => (a.invoice_date || "9999").localeCompare(b.invoice_date || "9999") || a.id.localeCompare(b.id));
}
export function sameCustomerBills(selected: DeskBill, bills: DeskBill[]) {
  const customer = selected.customer_id || customerKey(selected);
  return bills.filter(b => !isCancelled(b) && (b.customer_id || customerKey(b)) === customer)
    .sort((a, b) => (a.invoice_date || "9999").localeCompare(b.invoice_date || "9999") || a.id.localeCompare(b.id));
}
export function cashierRows(snapshot: Snapshot, tab: string, day: string, query: string) {
  const search = query.trim().toLowerCase();
  return snapshot.bills.filter(b => {
    const s = b.settlement;
    // cashierAccessible gates whether a bill is *collectible* (false until the
    // cashier acknowledges a freshly TL-approved request) -- but the cashier
    // still needs to see the bill in their ledger to reach that acknowledgment
    // button in the first place, or it can never be accepted.
    const awaitingAcknowledgment = s?.state === "approved" && !s.revoked && !s.acknowledged_at;
    if (!b.uploads?.confirmed_at || isCancelled(b) || (!cashierAccessible(b) && !awaitingAcknowledgment)) return false;
    const paid = isPaid(b, snapshot.payments) || isSupportingNote(b);
    // "daily" is the end-of-day report: every bill submitted on the chosen date,
    // pending or paid, so the cashier can hand a complete day's record to a manager.
    const inView = tab === "archive" ? paid : tab === "receivables" ? !paid && Boolean(b.settlement) : tab === "daily" ? true : !paid && !releaseCleared(b, snapshot.payments);
    // Search spans submitted history, including released receivables and paid bills.
    if (search) return [b.token_number, b.customer_name, b.customer_reference, b.vehicle_no_display, b.vin, b.invoice_reference, b.job_card_reference].some(v => v?.toLowerCase().includes(search));
    return inView && ((tab !== "overview" && tab !== "daily") || submittedDay(b) === day);
  });
}
// Receivables: a customer's unpaid credit bills together, placed where the first of them falls.
// The insurer owes an insurance bill, so those (and paid bills found by a search) stay on their own.
export function receivableGroups(rows: DeskBill[], payments: Payment[]) {
  const groups = new Map<string, DeskBill[]>();
  for (const b of rows) {
    const unpaidCredit = b.settlement?.kind === "credit" && !isCancelled(b) && (payerBalance(b, payments) || 0) > 0;
    const key = unpaidCredit ? "customer:" + (b.customer_id || customerKey(b)) : "bill:" + b.id;
    groups.set(key, [...(groups.get(key) ?? []), b]);
  }
  return [...groups.values()];
}
export function rupees(value: string) {
  if (!/^\d+(\.\d{1,2})?$/.test(value.trim())) throw new Error("Enter a valid amount with up to two decimal places");
  const [whole, fraction = ""] = value.trim().split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(result) || result > 100000000000) throw new Error("Amount is too large");
  return result;
}
export function normalizeSettlementRequest(body: Record<string, unknown>): SettlementRequest {
  if (!["collect_batch", "arrange", "update_settlement", "revoke_settlement"].includes(String(body.action))) throw new Error("Unknown settlement operation");
  if (typeof body.requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.requestId)) throw new Error("Collection reference required");
  if (!Array.isArray(body.entries) || body.entries.length > 100 || ((body.action === "arrange" || body.action === "collect_batch") && !body.entries.length)) throw new Error("Select between 1 and 100 bills");
  // A bill can repeat across entries -- that's how one bill's payment splits across
  // several methods in one submission -- so each entry carries its own method/reference.
  const entries = body.entries.map((entry: SettlementEntry & { otherMethod?: unknown }) => {
    if (!entry || typeof entry.billId !== "string" || !Number.isSafeInteger(entry.amountPaise) || entry.amountPaise < 0 || entry.amountPaise > 100000000000) throw new Error("Invalid bill allocation");
    if (entry.customerSharePaise !== undefined && (!Number.isSafeInteger(entry.customerSharePaise) || entry.customerSharePaise < 0 || entry.customerSharePaise > 100000000000)) throw new Error("Invalid customer share");
    const method = entry.amountPaise > 0 ? paymentMethod(entry.method, entry.otherMethod) : "";
    return { billId: entry.billId, amountPaise: entry.amountPaise, method, transactionId: entry.amountPaise > 0 ? transactionId(entry.transactionId, method) : null,
      ...(entry.customerSharePaise !== undefined ? { customerSharePaise: entry.customerSharePaise } : {}) };
  });
  if (body.payer !== "customer" && body.payer !== "insurer") throw new Error("Select the payer");
  if (body.action === "arrange" && !["insurance", "credit"].includes(String(body.kind))) throw new Error("Select insurance or credit");
  const details: SettlementDetails = {};
  for (const key of ["insurer", "contactPerson", "contactNumber", "responsibleStaff", "approvedBy", "approvedOn", "dueDate", "remarks", "followup1", "followup2"] as const) {
    const value = (body.details as SettlementDetails | undefined)?.[key];
    if (value !== undefined && (typeof value !== "string" || value.length > 1000)) throw new Error("Invalid form details");
    if (value !== undefined) details[key] = value.trim();
  }
  for (const key of ["approvedOn", "dueDate"] as const) if (details[key] && (!/^\d{4}-\d{2}-\d{2}$/.test(details[key]!) || new Date(details[key]!).toISOString().slice(0, 10) !== details[key])) throw new Error("Invalid date");
  if (body.action === "arrange") {
    if (body.payer !== "customer") throw new Error("Initial collection must be from the customer");
    if (body.kind === "insurance" && !details.insurer) throw new Error("Insurer name required");
    if (body.kind === "credit" && (!details.approvedBy || !details.approvedOn || !details.dueDate || details.dueDate < details.approvedOn)) throw new Error("Outside approver, approval date and valid due date required");
  }
  if (body.action === "revoke_settlement" && !details.remarks) throw new Error("A correction reason is required");
  if (body.action === "collect_batch" && !entries.some(e => e.amountPaise > 0)) throw new Error("Enter an amount to collect");
  return { action: body.action as SettlementRequest["action"], requestId: body.requestId, entries, payer: body.payer,
    kind: body.kind as SettlementRequest["kind"], settlementId: typeof body.settlementId === "string" ? body.settlementId : undefined,
    details };
}

export function demoSettlement(snapshot: Snapshot, actor: Staff, request: SettlementRequest): Snapshot {
  if (request.action === "arrange" || request.action === "update_settlement") throw new Error("Refresh the workspace: advisors prepare requests and the TL approves them");
  if (!actor.active || actor.must_change_password || !["cashier", "super_admin", "accounts_head", "team_leader", "bp_team_leader"].includes(actor.role)) throw new Error("Cashier access required");
  const previous = snapshot.audit.find(a => a.detail.requestId === request.requestId);
  if (previous) { if (previous.actor_id !== actor.id || JSON.stringify(previous.detail.request) !== JSON.stringify(request)) throw new Error("Collection reference already used"); return snapshot; }
  const next = structuredClone(snapshot), now = new Date().toISOString();
  let bills: DeskBill[];
  if (request.action === "revoke_settlement") {
    bills = next.bills.filter(b => b.settlement?.id === request.settlementId);
    if (!bills.length) throw new Error("Settlement not found");
    if (actor.role !== "super_admin") throw new Error("Admin correction required");
    for (const bill of bills) { bill.settlement!.revoked = true; bill.settlement!.state = "revoked"; bill.settlement!.revision = (bill.settlement!.revision || 0) + 1; }
  } else {
    if (actor.role === "super_admin") throw new Error("Cashier role required");
    bills = request.entries.map(e => { const b = next.bills.find(b => b.id === e.billId); if (!b) throw new Error("Bill not found"); return b; });
    if (bills.some(isCancelled)) throw new Error("This bill was cancelled. Collect on the bill that replaced it.");
    const allowed = sameCustomerBills(bills[0], next.bills);
    if (bills.some(b => !allowed.includes(b) || !b.uploads?.confirmed_at || isSupportingNote(b) || b.amount_paise === null || !b.invoice_date || !b.invoice_reference?.trim())) throw new Error("Readable submitted bills for one customer required");
    for (const [index, bill] of bills.entries()) {
      const entry = request.entries[index];
      if (!arrangementApproved(bill.settlement)) throw new Error("TL approval required");
      if (actor.role !== "cashier" && !recordablePayers(bill, next.payments, actor).includes(request.payer)) throw new Error("This payment cannot be recorded here");
      if (bill.group && bill.group.status !== "complete") throw new Error("Other departments still need to upload this customer's linked bills before payment can be collected");
      if (entry.amountPaise > payerBalance(bill, next.payments, request.payer)!) throw new Error("Collection exceeds the outstanding balance");
      if (next.bills.some(b => b.id !== bill.id && b.approval_status === "approved" && b.invoice_reference?.trim().toUpperCase() === bill.invoice_reference?.trim().toUpperCase())) throw new Error("This invoice has already been approved");
      bill.approval_status = "approved"; bill.approved_at ||= now; bill.approved_by ||= actor.id;
      if (entry.amountPaise > 0) next.payments.push({ id: crypto.randomUUID(), bill_id: bill.id, amount_paise: entry.amountPaise, payer: request.payer, collection_id: request.requestId, method: entry.method, transaction_id: entry.transactionId, occurred_at: now, recorded_at: now, recorded_by: actor.id, source: "cashier", reversal_of: null, reason: null,
        taken_by: actor.role === "cashier" ? "cashier" : actor.role === "accounts_head" ? "accounts" : "leader", handover_due: reviewsRequests(actor) && needsHandover(entry.method) });
      bill.status = isPaid(bill, next.payments) ? "paid" : "ready";
    }
    // An ordinary bill (no settlement) must still be fully settled within this one
    // submission -- it just no longer has to be a single payment line -- so this is
    // checked once across all of this request's entries, not per entry.
    if (request.action === "collect_batch") for (const bill of new Set(bills)) if (!bill.settlement && payerBalance(bill, next.payments, request.payer) !== 0) throw new Error("Use a credit form for part payment");
  }
  for (const bill of bills) next.audit.unshift({ id: crypto.randomUUID(), bill_id: bill.id, actor_id: actor.id, action: request.action, created_at: now, detail: { requestId: request.requestId, request } });
  next.as_of = now;
  return next;
}

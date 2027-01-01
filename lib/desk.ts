export type Role = "cashier" | "service_advisor" | "super_admin" | "security" | "team_leader" | "accessories" | "counter_sale" | "accounts_head" | "service_advisor_bp" | "bp_team_leader";
export type Branch = { id: string; code: string; name: string };
// Every Team Leader approves by default -- can_approve only turns false for a branch that
// deliberately runs multiple Team Leaders with just one of them holding approval power.
export type Staff = { id: string; staff_id: string; full_name: string; role: Role; active: boolean; must_change_password: boolean; branch_id: string | null; can_approve?: boolean; can_cancel_accessories?: boolean; can_cancel_counter_sale?: boolean; manager?: boolean; general_manager?: boolean; makes_bills?: boolean; bills_for?: string | null; leader_title?: string };
// A Service Manager is a Team Leader account with manager set, and a BP Manager is a BP Team
// Leader account with it set. A BP Team Leader without it never approves. A General Manager is a Team
// Leader account with general_manager set: approves every department, and alone cancels the branch's bills.
export const canApprove = (staff: Staff) => staff.role === "bp_team_leader" ? staff.manager === true : staff.can_approve !== false;
export const reviewsRequests = (staff: Staff) => staff.role === "team_leader" || (staff.role === "bp_team_leader" && staff.manager === true);
export type AccountType = Role | "general_manager" | "service_manager" | "bp_manager";
export const accountTypeLabels: Record<AccountType, string> = { service_advisor: "Service advisor", service_advisor_bp: "Service advisor BP", accessories: "Accessories", counter_sale: "Counter sale", cashier: "Cashier", super_admin: "Super admin", security: "Security", general_manager: "General Manager", team_leader: "Team Leader", service_manager: "Service Manager", bp_team_leader: "BP Team Leader", bp_manager: "BP Manager", accounts_head: "Accounts head" };
export const isAccountType = (value: unknown): value is AccountType => typeof value === "string" && Object.hasOwn(accountTypeLabels, value);
export const accountType = (staff: Staff): AccountType => staff.general_manager ? "general_manager" : !staff.manager ? staff.role : staff.role === "bp_team_leader" ? "bp_manager" : "service_manager";
export const jobTitle = (staff: Staff) => accountTypeLabels[accountType(staff)];
// Roles that upload bills, own drafts, and can raise their own credit/insurance requests.
export const uploaderRoles: Role[] = ["service_advisor", "accessories", "counter_sale", "service_advisor_bp"];
export const isUploaderRole = (role?: Role | string | null) => uploaderRoles.includes(role as Role);
export type PaymentEvidence = { amount_paise: number; method: string; date: string; evidence: string };
export type BillDocument = {
  kind: "invoice" | "warranty_note" | "amc_note" | "unknown";
  billType: string;
  billedTo: string;
  typeEvidence: string;
  customerPhone?: string;
};
export type DeskBill = {
  payment_route?: "ordinary" | "insurance" | "credit" | null;
  settlement?: import("./settlement").Settlement | null;
  group?: import("./bill-group").BillGroup | null;
  gate_completed?: boolean;
  cancelled_at?: string | null; cancelled_by?: string | null; cancellation_reason?: string | null;
  // Sent by the server: the role that answers for cancelling this bill, and the two ends of a replacement.
  cancel_by?: import("./cancellation").CancelOwner | null; replaces_bill_id?: string | null;
  replaced_by?: import("./cancellation").BillLink | null; replaces?: import("./cancellation").BillLink | null;
  customer_share_paise?: number | null;
  credit_limit_paise?: number | null;
  customer_phone?: string | null;
  token_number?: string | null;
  bill_type?: string; reference_file?: string;
  job_card_reference?: string | null;
  field_confidence?: { document?: BillDocument };
  customer_id?: string; customer_reference?: string | null;
  id: string; upload_id: string; customer_name: string; vehicle_no_display: string; vin: string;
  invoice_reference: string | null; invoice_date: string | null; amount_paise: number | null;
  uploaded_by: string | null; created_at: string; approved_at: string | null; approved_by: string | null;
  approval_status: "pending" | "approved"; status: string; page_from: number; page_to: number;
  extraction_issues: string[]; amount_evidence: string; payment_evidence: PaymentEvidence[];
  uploads?: { original_filename: string; confirmed_at: string | null; file_hash?: string };
};
export type Payment = { payer?: "customer" | "insurer"; collection_id?: string | null; id: string; bill_id: string; amount_paise: number; method: string; transaction_id?: string | null; occurred_at: string; recorded_at: string; recorded_by: string | null; source: string; reversal_of: string | null; reason: string | null; is_archived?: boolean;
  // Cash or a cheque a leader takes is due to the cashier, who confirms having it.
  taken_by?: "cashier" | "accounts" | "leader"; handover_due?: boolean; handed_over_at?: string | null; handed_over_to?: string | null };
export type Audit = { id: string; bill_id: string | null; actor_id: string | null; action: string; created_at: string; detail: Record<string, unknown> };
export type DraftUpload = { id: string; original_filename: string; status: string; processing_error: string | null; bills: DeskBill[] };
export type Snapshot = { drafts?: DraftUpload[]; bills: DeskBill[]; payments: Payment[]; staff: Staff[]; audit: Audit[]; branches?: Branch[]; as_of: string; schema_version?: number;
  // Finished bills left out of this answer, and the day before which they were last touched.
  older?: number; cutoff?: string;
  // Cars another department has asked this person's department to send its bill for.
  asked?: { id: string; vehicle: string; at: string; by: string; by_role: string }[] };
export type Metric = "paid" | "unpaid" | "pending";
export const paymentMethods = ["Cash", "GPay", "Card", "Bank Transfer", "Cheque", "Demand Draft", "Other"] as const;
// An insurance company pays straight into the bank, never in cash or by card.
export const insurerPaymentMethods = paymentMethods.filter(m => m !== "Cash" && m !== "Card");
export function paymentMethod(method: unknown, other: unknown = "") {
  if (typeof method !== "string" || !paymentMethods.some(value => value === method)) throw new Error("Choose a payment method");
  if (method !== "Other") return method;
  if (typeof other !== "string" || !other.trim() || other.trim().length > 100) throw new Error("Specify the other payment method (up to 100 characters)");
  return "Other: " + other.trim();
}
export function paymentReferenceLabel(method: string) {
  if (method === "Cheque") return "Cheque number";
  if (method === "Card") return "Card slip number";
  return method === "GPay" || method === "Bank Transfer" || method === "Demand Draft" ? "Transaction ID" : null;
}
// 13 to 19 digits that pass the check every bank card number passes.
function looksLikeCardNumber(value: string) {
  const digits = value.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  const sum = [...digits].reverse().reduce((total, digit, i) => { const n = Number(digit) * (i % 2 ? 2 : 1); return total + (n > 9 ? n - 9 : n); }, 0);
  return sum % 10 === 0;
}
export function transactionId(value: unknown, method: string) {
  const label = paymentReferenceLabel(method);
  if (!label) return null;
  if (typeof value !== "string" || !value.trim()) throw new Error(label + " is required");
  if (value.trim().length > 100) throw new Error(label + " must be up to 100 characters");
  if (method === "Card" && looksLikeCardNumber(value)) throw new Error("That looks like the customer's card number, which must not be saved. Enter the approval or transaction number from the slip");
  return value.trim();
}
export function tokenNumber(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length > 30) throw new Error("Token number must be up to 30 characters");
  return value.trim() || null;
}
export const money = (paise: number | null) => paise === null ? "Not extracted" : new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(paise / 100);
export const billType = (bill: Pick<DeskBill, "field_confidence" | "bill_type">) => bill.field_confidence?.document?.billType || bill.bill_type || "Type not identified";
export const isSupportingNote = (bill: DeskBill) => bill.amount_paise === null
  && (["warranty_note", "amc_note"].includes(bill.field_confidence?.document?.kind ?? "")
    || Boolean(bill.field_confidence?.document?.billType?.startsWith("Extended warranty")))
  && bill.amount_evidence.startsWith("No monetary total stated;");
// Why this file cannot be submitted, or null when it can. app_confirm_upload applies the same rule.
export function submissionProblem(bill: DeskBill): string | null {
  const document = bill.field_confidence?.document;
  if (document?.kind === "unknown") {
    if (document.billType === "Preview invoice") return "This is a preview invoice. Upload the final invoice.";
    if (document.billType === "Job card") return "This is a job card, not an invoice. Upload the final invoice.";
    return "This PDF was not recognised as an invoice. Upload the final invoice, or a warranty or AMC note.";
  }
  if (!bill.invoice_reference?.trim()) return "No invoice number could be read. Upload the final invoice.";
  if (bill.amount_paise === null && !isSupportingNote(bill)) return "The invoice total could not be read. Upload the original digital invoice.";
  return null;
}
export const billAmount = (bill: DeskBill) => isSupportingNote(bill) ? "No amount stated" : money(bill.amount_paise);
export const indiaDate = (value = new Date().toISOString()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
export const collected = (bill: DeskBill, payments: Payment[]) => payments.filter(p => p.bill_id === bill.id && !p.is_archived).reduce((sum, p) => sum + p.amount_paise, 0);
export const balance = (bill: DeskBill, payments: Payment[]) => bill.amount_paise === null ? null : bill.amount_paise - collected(bill, payments);
export const isPaid = (bill: DeskBill, payments: Payment[]) => bill.approval_status === "approved" && bill.amount_paise !== null && collected(bill, payments) === bill.amount_paise;
export const isCancelled = (bill: DeskBill) => Boolean(bill.cancelled_at);
export function customerKey(bill: Pick<DeskBill,"id"|"customer_reference"|"customer_name"|"vin"|"vehicle_no_display">) {
  const normalize = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const ref = normalize(bill.customer_reference ?? "");
  if (ref) return "REF:" + ref;
  const name = normalize(bill.customer_name);
  const vin = normalize(bill.vin);
  const vehicle = normalize(bill.vehicle_no_display);
  if (name && vin.length === 17) return "VIN:" + vin + ":" + name;
  if (name && vehicle) return "VEHICLE:" + vehicle + ":" + name;
  return "UNMATCHED:" + bill.id;
}
export function groupCustomers(bills: DeskBill[]) {
  const groups = new Map<string, { id: string; name: string; reference: string | null; bills: DeskBill[]; total: number; missingAmounts: number }>();
  for (const bill of bills) {
    const id = bill.customer_id || customerKey(bill);
    const group = groups.get(id) ?? { id, name: bill.customer_name || "Unidentified customer", reference: bill.customer_reference || null, bills: [], total: 0, missingAmounts: 0 };
    group.bills.push(bill);
    // Listed for the record, but a cancelled invoice is no longer money owed by this customer.
    if (isCancelled(bill)) { /* no amount */ } else if (bill.amount_paise === null) { if (!isSupportingNote(bill)) group.missingAmounts++; } else group.total += bill.amount_paise;
    groups.set(id, group);
  }
  return [...groups.values()];
}
// A team_leader's "All bills" dashboard is narrower than desk_snapshot() itself: the RPC still
// returns other uploader roles' bills once they carry a settlement, so the Approvals & follow-up
// queue can find them -- but the general branch ledger should only ever show service_advisor work.
export const teamLeaderBranchBills = (bills: DeskBill[], staff: Staff[]) =>
  bills.filter(b => staff.find(p => p.id === b.uploaded_by)?.role === "service_advisor");
export function report(snapshot: Snapshot, staffId = "") {
  const bills = snapshot.bills.filter(b => b.uploads?.confirmed_at && !isCancelled(b) && !isSupportingNote(b) && (!staffId || b.uploaded_by === staffId));
  const paid = bills.filter(b => isPaid(b, snapshot.payments));
  const unpaid = bills.filter(b => !isPaid(b, snapshot.payments));
  const pending = unpaid.filter(b => b.approval_status !== "approved");
  const total = (rows: DeskBill[]) => rows.reduce((sum, b) => sum + (b.amount_paise ?? 0), 0);
  return { paid, unpaid, pending, paidAmount: total(paid), collectedAmount: bills.reduce((sum, b) => sum + collected(b, snapshot.payments), 0),
    unpaidAmount: unpaid.reduce((sum, b) => sum + (balance(b, snapshot.payments) ?? 0), 0),
    unreadAmounts: unpaid.filter(b => b.amount_paise === null).length };
}

export function cashierView(bill: DeskBill, payments: Payment[]) {
  if (!bill.uploads?.confirmed_at) return null;
  if (isSupportingNote(bill) || isPaid(bill, payments)) return "archive";
  return "overview";
}

const tokenOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
export function compareCashierTokens(a: DeskBill, b: DeskBill) {
  const first = a.token_number?.trim() || "";
  const second = b.token_number?.trim() || "";
  if (Boolean(first) !== Boolean(second)) return first ? -1 : 1;
  return tokenOrder.compare(first, second)
    || Date.parse(a.uploads?.confirmed_at || a.created_at) - Date.parse(b.uploads?.confirmed_at || b.created_at)
    || a.id.localeCompare(b.id);
}

export function cashierDailyReport(snapshot: Snapshot, day: string) {
  const bills = snapshot.bills.filter(b => b.uploads?.confirmed_at && indiaDate(b.uploads.confirmed_at) === day && !isCancelled(b) && !isSupportingNote(b));
  const paid = bills.filter(b => isPaid(b, snapshot.payments));
  const unpaid = bills.filter(b => !isPaid(b, snapshot.payments));
  const total = (rows: DeskBill[]) => rows.reduce((sum, b) => sum + (b.amount_paise ?? 0), 0);
  return { bills: bills.length, paid: paid.length, unpaid: unpaid.length,
    billedAmount: total(bills), paidAmount: total(paid), collectedAmount: bills.reduce((sum, b) => sum + collected(b, snapshot.payments), 0),
    unpaidAmount: unpaid.reduce((sum, b) => sum + (balance(b, snapshot.payments) ?? 0), 0),
    unreadAmounts: bills.filter(b => b.amount_paise === null).length };
}

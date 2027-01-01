import { canApprove, customerKey, isCancelled, isSupportingNote, type DeskBill, type Payment, type Role, type Snapshot, type Staff } from "./desk";
import { payerCollected, vehicleKey } from "./settlement";

// Mirrors bill_cancel_by / app_cancel_bill / replacement_matches in
// 202612220001_bill_cancellation_by_department.sql, 202612280003_counter_sale_canceller.sql and 202701010001_general_manager.sql. The database decides; this drives the
// screens and the demo workspace.
export type CancelOwner = "general_manager" | "team_leader" | "bp_team_leader" | "accessories" | "counter_sale";
export type BillLink = { id: string; reference: string | null; cancelled?: boolean };
// A bill id means "this replaces that bill"; false means "this is a separate bill".
export type ReplacementChoice = string | false;

const roleOf = (staff: Staff[], id: string | null): Role | undefined => staff.find(p => p.id === id)?.role;
const sameCustomer = (a: DeskBill, b: DeskBill) => a.customer_id && b.customer_id ? a.customer_id === b.customer_id : customerKey(a) === customerKey(b);
const sameVisit = (a: DeskBill, b: DeskBill) => sameCustomer(a, b) && vehicleKey(a.vehicle_no_display) === vehicleKey(b.vehicle_no_display);
const isLive = (b: DeskBill) => Boolean(b.uploads?.confirmed_at) && !isCancelled(b) && !b.gate_completed;
const collectedByAnyone = (b: DeskBill, payments: Payment[]) => payerCollected(b, payments, "customer") !== 0 || payerCollected(b, payments, "insurer") !== 0;

// The one accessories or counter sale person per branch who may cancel their own department's bills.
export const cancelsDepartment = (staff: Staff) => (staff.role === "accessories" && staff.can_cancel_accessories === true) || (staff.role === "counter_sale" && staff.can_cancel_counter_sale === true);

// Which role answers for this bill. The server sends cancel_by; only the demo works it out here.
export function cancelOwner(bill: DeskBill, snapshot: Snapshot): CancelOwner | null {
  if (bill.cancel_by !== undefined) return bill.cancel_by;
  if (snapshot.staff.some(p => p.active && p.general_manager)) return "general_manager";
  const role = roleOf(snapshot.staff, bill.uploaded_by);
  if (role === "counter_sale" && snapshot.staff.some(p => p.active && p.can_cancel_counter_sale)) return "counter_sale";
  if (role === "service_advisor" || role === "counter_sale") return "team_leader";
  if (role === "accessories") return "accessories";
  if (role !== "service_advisor_bp") return null;
  const mixed = snapshot.bills.some(b => b.id !== bill.id && isLive(b) && sameVisit(b, bill) && roleOf(snapshot.staff, b.uploaded_by) !== "service_advisor_bp");
  // With no approving Team Leader in the branch there is nobody else to hand a mixed one to.
  const stays = !mixed || !snapshot.staff.some(p => p.role === "team_leader" && p.active && canApprove(p));
  return stays && snapshot.staff.some(p => p.role === "bp_team_leader" && p.active) ? "bp_team_leader" : "team_leader";
}
export function mayCancel(staff: Staff, bill: DeskBill, snapshot: Snapshot) {
  const authorised = staff.role === "bp_team_leader" || (staff.role === "team_leader" && canApprove(staff)) || cancelsDepartment(staff);
  return authorised && Boolean(bill.uploads?.confirmed_at) && cancelOwner(bill, snapshot) === (staff.general_manager ? "general_manager" : staff.role);
}
// Why a bill cannot be cancelled right now, in words the person reading it can act on.
export function cancelBlock(bill: DeskBill, snapshot: Snapshot): string | null {
  if (isCancelled(bill)) return "This bill is already cancelled";
  if (bill.gate_completed) return "The vehicle has already left on this bill, so it cannot be cancelled";
  if (bill.status === "paid" || collectedByAnyone(bill, snapshot.payments)) return "Money has been collected on this bill. The administrator must reverse the collection before it can be cancelled";
  const s = bill.settlement;
  if (s && !s.revoked && snapshot.bills.filter(b => b.settlement?.id === s.id).length > 1) return ["approved", "legacy_approved"].includes(s.state || "legacy_approved")
    ? "This bill shares an approved request with other bills. The administrator must revoke that approval first"
    : "This bill shares a request with other bills. The Team Leader rejects the request, then the advisor removes this bill from it";
  return null;
}
export function replacedBy(bill: DeskBill, bills: DeskBill[]): BillLink | null {
  if (bill.replaced_by !== undefined) return bill.replaced_by;
  const next = bills.find(b => b.replaces_bill_id === bill.id && !isCancelled(b));
  return next ? { id: next.id, reference: next.invoice_reference } : null;
}
export function replaces(bill: DeskBill, bills: DeskBill[]): BillLink | null {
  if (bill.replaces !== undefined) return bill.replaces;
  const old = bill.replaces_bill_id ? bills.find(b => b.id === bill.replaces_bill_id) : undefined;
  return old ? { id: old.id, reference: old.invoice_reference, cancelled: isCancelled(old) } : null;
}
// Older live bills a new upload may be replacing: same customer, vehicle and amount, nothing collected.
export function replacementMatches(draft: DeskBill, snapshot: Snapshot): DeskBill[] {
  if (!draft.amount_paise || isSupportingNote(draft)) return [];
  return snapshot.bills.filter(b => b.id !== draft.id && b.upload_id !== draft.upload_id && isLive(b) && b.status !== "paid"
    && b.amount_paise === draft.amount_paise && sameVisit(b, draft) && !collectedByAnyone(b, snapshot.payments) && !replacedBy(b, snapshot.bills));
}
export function validateReplacement(draft: DeskBill, snapshot: Snapshot, choice: ReplacementChoice | undefined) {
  const matches = replacementMatches(draft, snapshot);
  if (matches.length && choice !== false && !matches.some(b => b.id === choice)) throw new Error("Say whether this bill replaces " + matches.map(b => b.invoice_reference || "the earlier bill").join(" or "));
}
export function normalizeReplacements(value: unknown): Record<string, ReplacementChoice> | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid replacement answers");
  for (const choice of Object.values(value)) if (choice !== false && (typeof choice !== "string" || !choice)) throw new Error("Invalid replacement answers");
  return value as Record<string, ReplacementChoice>;
}

export function submittedPdfMessage(references: (string | null)[]) {
  const known = references.filter(Boolean).join(", ");
  return `This PDF has already been submitted${known ? " as " + known : ""}. Use the existing bill. To move it to credit or insurance, the person who uploaded it can open it and change its payment type.`;
}
// Only a PDF with a live bill is a duplicate; one whose bills were all cancelled may be submitted again.
export const pdfAlreadySubmitted = (bills: DeskBill[], hash: string | undefined, uploadId?: string) =>
  Boolean(hash) && bills.some(b => b.upload_id !== uploadId && b.uploads?.confirmed_at && b.uploads.file_hash === hash && !isCancelled(b));

// Demo equivalents. Each returns or mutates a snapshot the caller owns.
export function demoReplaceBills(snapshot: Snapshot, actor: Pick<Staff, "id">, submitted: DeskBill[], choices: Record<string, ReplacementChoice | undefined>) {
  const now = new Date().toISOString();
  for (const draft of submitted) {
    validateReplacement(draft, snapshot, choices[draft.id]);
    const bill = snapshot.bills.find(b => b.id === draft.id), old = snapshot.bills.find(b => b.id === choices[draft.id]);
    if (!bill || !old) continue;
    bill.replaces_bill_id = old.id; bill.group ??= old.group;
    snapshot.audit.unshift(
      { id: crypto.randomUUID(), bill_id: old.id, actor_id: actor.id, action: "cancellation_requested", created_at: now, detail: { reason: "Replaced by " + (bill.invoice_reference || "a new bill") } },
      { id: crypto.randomUUID(), bill_id: bill.id, actor_id: actor.id, action: "replaces_bill", created_at: now, detail: { reason: "Replaces " + (old.invoice_reference || "an earlier bill") } });
  }
}
export function demoCancelBill(snapshot: Snapshot, user: Staff, target: string, reason: string): Snapshot {
  const next = structuredClone(snapshot);
  const bill = next.bills.find(b => b.id === target);
  if (!user.active || !bill || !mayCancel(user, bill, next)) throw new Error("You are not authorised to cancel this bill");
  if (!reason.trim()) throw new Error("Say why this bill is being cancelled");
  const block = cancelBlock(bill, next);
  if (block) throw new Error(block);
  const now = new Date().toISOString();
  bill.cancelled_at = now; bill.cancelled_by = user.id; bill.cancellation_reason = reason.trim();
  if (bill.settlement && !bill.settlement.revoked) { bill.settlement.revoked = true; bill.settlement.state = "revoked"; bill.settlement.revision = (bill.settlement.revision || 0) + 1; }
  next.audit.unshift({ id: crypto.randomUUID(), bill_id: target, actor_id: user.id, action: "bill_cancelled", created_at: now, detail: { reason: bill.cancellation_reason } });
  return next;
}
export function demoKeepBill(snapshot: Snapshot, user: Staff, target: string): Snapshot {
  const next = structuredClone(snapshot);
  const bill = next.bills.find(b => b.id === target);
  if (!user.active || !bill || !mayCancel(user, bill, next)) throw new Error("You are not authorised to cancel this bill");
  const waiting = next.bills.filter(b => b.replaces_bill_id === target && !isCancelled(b));
  if (!waiting.length) throw new Error("No cancellation request is waiting on this bill");
  const now = new Date().toISOString();
  for (const b of waiting) b.replaces_bill_id = null;
  for (const b of [bill, ...waiting]) next.audit.unshift({ id: crypto.randomUUID(), bill_id: b.id, actor_id: user.id, action: "cancellation_declined", created_at: now, detail: { reason: "Both bills kept" } });
  return next;
}
export function demoSetCanceller(snapshot: Snapshot, user: Staff, target: string, enabled: boolean, department: "accessories" | "counter_sale"): Snapshot {
  if (user.role !== "super_admin") throw new Error("Super admin role required");
  const next = structuredClone(snapshot);
  const flag = department === "accessories" ? "can_cancel_accessories" : "can_cancel_counter_sale", label = department.replace("_", " ");
  const person = next.staff.find(p => p.id === target);
  if (!person) throw new Error("Staff account not found");
  if (enabled && (person.role !== department || !person.active)) throw new Error(`Choose an active ${label} account`);
  const holder = enabled && next.staff.find(p => p.id !== target && p[flag] && p.branch_id === person.branch_id);
  if (holder) throw new Error(holder.full_name + ` already cancels ${label} bills for this branch. Turn that off first.`);
  person[flag] = enabled;
  next.audit.unshift({ id: crypto.randomUUID(), bill_id: null, actor_id: user.id, action: department + "_canceller_changed", created_at: new Date().toISOString(), detail: { target, enabled } });
  return next;
}

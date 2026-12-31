import { isCancelled, isSupportingNote, type DeskBill, type Snapshot, type Staff } from "./desk";

// Departments that can carry one of a customer's linked invoices. Mirrors the
// branches' paper "2-INVOICE/SER/B&P/ACC" marking convention.
export const billGroupDepartments = ["service_advisor", "service_advisor_bp", "accessories", "counter_sale"] as const;
export type BillGroupDepartment = typeof billGroupDepartments[number];

export type BillGroup = {
  id: string; customer_id: string; vehicle: string; status: "waiting" | "complete";
  declared_departments: string[]; declared_total: number; declared_by: string;
  created_at: string; completed_at: string | null; completed_by: string | null; release_reason: string | null;
  reminded_at?: string | null; reminded_by?: string | null;
};
export type BillGroupDeclaration = { hasOtherBills: boolean; departments?: string[]; totalCount?: number };

export const normalizeVehicle = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const isBillGroupWaiting = (bill: Pick<DeskBill, "group">) => bill.group?.status === "waiting";

// Mandatory on every upload: every non-supporting-note bill must answer
// whether the customer has other bills, and if so, which departments and how many.
export function validateDeclaration(decl: BillGroupDeclaration | undefined) {
  if (!decl || typeof decl.hasOtherBills !== "boolean") throw new Error("Say whether this customer has other bills for every invoice");
  if (!decl.hasOtherBills) return;
  if (!decl.departments?.length || decl.departments.length > 4 || new Set(decl.departments).size !== decl.departments.length
    || !decl.departments.every(d => (billGroupDepartments as readonly string[]).includes(d))) throw new Error("Select which departments have the other bills");
  if (!decl.totalCount || decl.totalCount < 2 || decl.totalCount > 10 || Math.trunc(decl.totalCount) !== decl.totalCount) throw new Error("Enter how many invoices this customer has, between 2 and 10");
}

// Demo-mode equivalent of app_bill_group_declare + app_bill_group_check_complete.
// Mutates snapshot.bills/audit in place, matching the surrounding demo submit flow.
export function demoDeclareBillGroups(snapshot: Snapshot, actor: Pick<Staff, "id">, uploadedBills: DeskBill[], declarations: Record<string, BillGroupDeclaration>) {
  const now = new Date().toISOString();
  for (const draft of uploadedBills) {
    const bill = snapshot.bills.find(b => b.id === draft.id);
    if (!bill || isSupportingNote(bill) || bill.group) continue;
    const decl = declarations[bill.id];
    validateDeclaration(decl);
    const vehicle = normalizeVehicle(bill.vehicle_no_display);
    if (!vehicle) continue;
    const existing = snapshot.bills.find(b => b.id !== bill.id && isBillGroupWaiting(b) && b.customer_id === bill.customer_id && normalizeVehicle(b.vehicle_no_display) === vehicle)?.group;
    if (existing) {
      bill.group = existing;
      snapshot.audit.unshift({ id: crypto.randomUUID(), bill_id: bill.id, actor_id: actor.id, action: "joined_bill_group", created_at: now, detail: { groupId: existing.id } });
    } else if (decl!.hasOtherBills) {
      const group: BillGroup = {
        id: crypto.randomUUID(), customer_id: bill.customer_id!, vehicle, status: "waiting",
        declared_departments: decl!.departments!, declared_total: decl!.totalCount!, declared_by: actor.id,
        created_at: now, completed_at: null, completed_by: null, release_reason: null,
      };
      bill.group = group;
      snapshot.audit.unshift({ id: crypto.randomUUID(), bill_id: bill.id, actor_id: actor.id, action: "declared_bill_group", created_at: now, detail: { groupId: group.id, departments: group.declared_departments, totalCount: group.declared_total } });
    } else continue;
    const group = bill.group;
    if (group.status === "waiting") {
      // A cancelled bill, or one already replaced, is not one of the invoices we are waiting for.
      const count = snapshot.bills.filter(b => b.group?.id === group.id && !isCancelled(b) && !snapshot.bills.some(r => r.replaces_bill_id === b.id && !isCancelled(r))).length;
      if (count >= group.declared_total) {
        for (const b of snapshot.bills) if (b.group?.id === group.id) b.group = { ...b.group, status: "complete", completed_at: now };
        snapshot.audit.unshift({ id: crypto.randomUUID(), bill_id: null, actor_id: null, action: "bill_group_complete", created_at: now, detail: { groupId: group.id, bills: count } });
      }
    }
  }
}

// Demo-mode equivalent of app_remind_group, without the phones.
export function demoRemindGroup(snapshot: Snapshot, actor: Staff, groupId: string): Snapshot {
  const next = structuredClone(snapshot), bills = next.bills.filter(b => b.group?.id === groupId), now = new Date().toISOString();
  if (!bills.some(b => b.uploaded_by === actor.id)) throw new Error("Only staff with a bill for this car can send a reminder");
  if (bills[0].group!.status !== "waiting") throw new Error("Nothing is missing for this car any more. Refresh to see it.");
  if (Date.parse(bills[0].group!.reminded_at || "") > Date.parse(now) - 1800000) throw new Error("A reminder was sent less than 30 minutes ago");
  for (const b of bills) b.group = { ...b.group!, reminded_at: now, reminded_by: actor.id };
  next.as_of = now;
  return next;
}

// Demo-mode equivalent of app_bill_group_release.
export function demoReleaseBillGroup(snapshot: Snapshot, actor: Staff, groupId: string, reason: unknown): Snapshot {
  if (!(billGroupDepartments as readonly string[]).includes(actor.role)) throw new Error("Service advisor role required");
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  if (!trimmedReason) throw new Error("Reason required to release before all bills are in");
  const next = structuredClone(snapshot);
  const group = next.bills.find(b => b.group?.id === groupId)?.group;
  if (!group || group.status !== "waiting") throw new Error("Group not found or already released");
  if (!next.bills.some(b => b.group?.id === groupId && b.uploaded_by === actor.id)) throw new Error("Only staff with a bill in this group can release it");
  const now = new Date().toISOString();
  const released: BillGroup = { ...group, status: "complete", completed_at: now, completed_by: actor.id, release_reason: trimmedReason };
  for (const b of next.bills) if (b.group?.id === groupId) b.group = { ...released };
  next.audit.unshift({ id: crypto.randomUUID(), bill_id: null, actor_id: actor.id, action: "bill_group_released", created_at: now, detail: { groupId, reason: trimmedReason } });
  next.as_of = now;
  return next;
}

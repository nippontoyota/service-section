import { jobTitle, type Snapshot, type Staff } from "./desk";

// A BP Manager or BP Team Leader who also bills has one login with two sides: the account itself, and a hidden
// Service advisor BP profile (bills_for) that owns the bills. The session says which one is on screen.
export const isBillSide = (staff: Staff) => Boolean(staff.bills_for);
export const mayMakeBills = (staff: Staff) => staff.role === "bp_team_leader";
export const hasTwoSides = (staff: Staff) => isBillSide(staff) || (mayMakeBills(staff) && staff.makes_bills === true);
// The switch names the job they step away from: "Manager work" or "Leader work". While they are
// billing, the server sends the account's own title along.
export function leaderWork(staff: Staff, everyone: Staff[]) {
  const owner = everyone.find(p => p.id === staff.bills_for), title = isBillSide(staff) ? staff.leader_title ?? (owner && jobTitle(owner)) : jobTitle(staff);
  return (title?.replace(/^BP (Team )?/, "") ?? "Manager") + " work";
}
// Mirrors app_set_makes_bills() and its trigger, for the local demo workspace.
export function demoSetMakesBills(snapshot: Snapshot, user: Staff, target: string, enabled: boolean): Snapshot {
  if (user.role !== "super_admin") throw new Error("Super admin role required");
  const next = structuredClone(snapshot), person = next.staff.find(p => p.id === target);
  if (!person) throw new Error("Staff account not found");
  if (enabled && (!mayMakeBills(person) || !person.active)) throw new Error("Choose an active BP Team Leader or BP Manager account");
  const side = next.staff.find(p => p.bills_for === target);
  if (side) side.active = enabled;
  else if (enabled) next.staff.push({ id: crypto.randomUUID(), staff_id: person.staff_id + "_bills", full_name: person.full_name, role: "service_advisor_bp", active: true, must_change_password: false, branch_id: person.branch_id, bills_for: person.id });
  person.makes_bills = enabled;
  next.audit.unshift({ id: crypto.randomUUID(), bill_id: null, actor_id: user.id, action: "makes_bills_changed", created_at: new Date().toISOString(), detail: { target, enabled } });
  return next;
}

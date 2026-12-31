import type { DeskBill, Payment, Snapshot, Staff } from "./desk";

// These reach the company by themselves. Anything else a leader takes has to be carried to the cashier.
const straightToCompany = ["GPay", "Card", "Bank Transfer"];
export const needsHandover = (method: string) => !straightToCompany.includes(method);

const reversedIds = (payments: Payment[]) => new Set(payments.flatMap(p => p.reversal_of ? [p.reversal_of] : []));
const isWaiting = (p: Payment, reversed: Set<string>) => Boolean(p.handover_due) && !p.handed_over_at && p.source !== "reversal" && !p.is_archived && !reversed.has(p.id);
// Mirrors handover_waiting() in SQL.
export const handoverWaiting = (p: Payment, payments: Payment[]) => isWaiting(p, reversedIds(payments));

export type Handover = { by: string | null; rows: { payment: Payment; bill: DeskBill }[]; total: number };
// Money still with each leader, longest held first.
export function handovers(snapshot: Snapshot, by?: string): Handover[] {
  const bills = new Map(snapshot.bills.map(b => [b.id, b])), reversed = reversedIds(snapshot.payments), held = new Map<string | null, Handover>();
  const waiting = snapshot.payments.filter(p => isWaiting(p, reversed) && bills.has(p.bill_id) && (by === undefined || p.recorded_by === by))
    .sort((a, b) => Date.parse(a.recorded_at) - Date.parse(b.recorded_at) || a.id.localeCompare(b.id));
  for (const payment of waiting) {
    const group = held.get(payment.recorded_by) ?? { by: payment.recorded_by, rows: [], total: 0 };
    group.rows.push({ payment, bill: bills.get(payment.bill_id)! }); group.total += payment.amount_paise; held.set(payment.recorded_by, group);
  }
  return [...held.values()];
}

// When the money reached the cashier, or null if it has not: accounts keep what they take, and a
// leader's cash counts from the moment the cashier confirms it.
export const reachedCashier = (p: Payment) => p.taken_by === "accounts" ? null : p.handover_due ? p.handed_over_at ?? null : p.recorded_at;

export function demoConfirmHandover(snapshot: Snapshot, actor: Staff, targets: string[]): Snapshot {
  if (!actor.active || actor.role !== "cashier") throw new Error("Only the cashier can confirm money handed over");
  const next = structuredClone(snapshot), now = new Date().toISOString();
  for (const id of targets) {
    const payment = next.payments.find(p => p.id === id && p.handover_due && p.source !== "reversal");
    if (!payment) throw new Error("Payment not found");
    if (next.payments.some(p => p.reversal_of === id)) throw new Error("The administrator has reversed one of these payments. Refresh and check again.");
    if (payment.handed_over_at) continue;
    payment.handed_over_at = now; payment.handed_over_to = actor.id;
    next.audit.unshift({ id: crypto.randomUUID(), bill_id: payment.bill_id, actor_id: actor.id, action: "handover_confirmed", created_at: now, detail: { payment: id } });
  }
  next.as_of = now;
  return next;
}

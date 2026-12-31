import type { DeskBill, Payment, Snapshot } from "./desk";

// Finished bills nobody has touched for a week. They are fetched once after signing in, not on every refresh.
export type OlderBills = { owner: string; cutoff: string; bills: DeskBill[]; payments: Payment[]; done: boolean };
export type OlderPage = { cutoff: string; bills: DeskBill[]; payments: Payment[]; next: { at: string; id: string } | null };
// The refresh is always right about a bill it includes, so an old copy never hides a new payment or reversal.
export function withOlder(current: Snapshot, older: OlderBills | null, owner?: string): Snapshot {
  if (!older || !older.bills.length || older.owner !== owner) return current;
  const fresh = new Set(current.bills.map(b => b.id)), old = older.bills.filter(b => !fresh.has(b.id)), kept = new Set(old.map(b => b.id));
  return { ...current, bills: [...current.bills, ...old].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)), payments: [...current.payments, ...older.payments.filter(p => kept.has(p.bill_id))] };
}
export const olderNeeded = (current: Snapshot, older: OlderBills | null, owner?: string) => Boolean(owner && current.older) && !(older !== null && older.owner === owner && older.cutoff === current.cutoff && older.done);

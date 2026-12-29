import { arrangementApproved } from "./approval";
import { balance, indiaDate, isCancelled, paymentMethods, type DeskBill, type Payment, type Snapshot } from "./desk";

export type MoneyMethod = typeof paymentMethods[number];
// Card was typed under "Other" before it had its own choice: "Other: CARD PYMT" is card money.
export function moneyMethod(method: string): MoneyMethod {
  if (/^other:.*\bcard\b/i.test(method)) return "Card";
  return paymentMethods.find(m => m === method) ?? "Other";
}
export type CollectionLine = {
  payment: Payment; bill: DeskBill; method: MoneyMethod; insurer: boolean;
  // Set when this reference covers more than one payment that day, as the bank shows one amount.
  together: { count: number; amount: number } | null;
};
export type CollectionView = "customer" | "insurer" | MoneyMethod;
// Money recorded on one day in India, newest first. Reversals are negative, so totals stay right.
export function dailyCollections(snapshot: Snapshot, day: string) {
  const bills = new Map(snapshot.bills.map(b => [b.id, b]));
  const referenceKey = (p: Payment) => p.transaction_id?.trim() ? moneyMethod(p.method) + ":" + p.transaction_id.trim().toUpperCase() : "";
  const found = snapshot.payments.filter(p => !p.is_archived && bills.has(p.bill_id) && indiaDate(p.recorded_at) === day)
    .sort((a, b) => Date.parse(b.recorded_at) - Date.parse(a.recorded_at) || a.id.localeCompare(b.id));
  const lines: CollectionLine[] = found.map(p => {
    const same = referenceKey(p) ? found.filter(x => referenceKey(x) === referenceKey(p)) : [];
    return { payment: p, bill: bills.get(p.bill_id)!, method: moneyMethod(p.method), insurer: p.payer === "insurer",
      together: same.length > 1 ? { count: same.length, amount: same.reduce((sum, x) => sum + x.amount_paise, 0) } : null };
  });
  // An insurer pays the bank directly, so its money never joins what the cashier collected.
  const inView = (view: CollectionView) => lines.filter(l => view === "insurer" ? l.insurer : !l.insurer && (view === "customer" || l.method === view));
  const total = (view: CollectionView) => { const rows = inView(view); return { count: rows.length, amount: rows.reduce((sum, l) => sum + l.payment.amount_paise, 0) }; };
  return { lines, inView, total };
}

export type CreditBill = { bill: DeskBill; left: number; days: number; dueDate: string; overdue: boolean };
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
// Approved credit still owed, longest unpaid first. Days count from the approval, because the form
// offers today as the due date and many credits keep it.
export function unpaidCredit(snapshot: Snapshot, today = indiaDate()): CreditBill[] {
  return snapshot.bills.flatMap(bill => {
    const s = bill.settlement, left = balance(bill, snapshot.payments) ?? 0;
    if (!s || s.kind !== "credit" || !arrangementApproved(s) || isCancelled(bill) || left <= 0) return [];
    const dueDate = s.details.dueDate || "";
    return [{ bill, left, days: Math.max(0, daysBetween(indiaDate(s.approved_at || s.created_at), today)), dueDate, overdue: Boolean(dueDate) && dueDate < today }];
  }).sort((a, b) => b.days - a.days || b.left - a.left || a.bill.id.localeCompare(b.bill.id));
}

import { arrangementApproved } from "./approval";
import { balance, billType, indiaDate, isCancelled, isPaid, isSupportingNote, paymentMethods, type DeskBill, type Payment, type Snapshot } from "./desk";
import { reachedCashier } from "./handover";
import { periodDays, type Period } from "./head-office";
import { payerBalance, submittedDay } from "./settlement";

export type MoneyMethod = typeof paymentMethods[number];
// Card was typed under "Other" before it had its own choice: "Other: CARD PYMT" is card money.
export function moneyMethod(method: string): MoneyMethod {
  if (/^other:.*\bcard\b/i.test(method)) return "Card";
  return paymentMethods.find(m => m === method) ?? "Other";
}
// The heads Tally uses. FT is any money that reached the bank by transfer: GPay, QR and UPI as well as NEFT
// and the like, including those typed under Other. What cannot be placed stays under Other to be checked.
export const receiptGroups = ["Cash", "FT", "Card", "Cheque / DD", "Other"] as const;
export type ReceiptGroup = typeof receiptGroups[number];
export function receiptGroup(method: string): ReceiptGroup {
  const known = moneyMethod(method), typed = method.replace(/^other:\s*/i, "").trim();
  if (known === "Cash" || known === "Card") return known;
  if (known === "GPay" || known === "Bank Transfer") return "FT";
  if (known === "Cheque" || known === "Demand Draft") return "Cheque / DD";
  if (/^cash$/i.test(typed)) return "Cash";
  return /\b(ft|nft|neft|rtgs|imps|upi|qr|gpay|google pay|phonepe|paytm|bank transfer|net ?banking)\b/i.test(typed) ? "FT" : "Other";
}
export type CollectionLine = {
  payment: Payment; bill: DeskBill; method: MoneyMethod; insurer: boolean; day: string;
  // Set when this reference covers more than one payment that day, as the bank shows one amount.
  together: { count: number; amount: number } | null;
};
export type CollectionView = "customer" | "insurer" | MoneyMethod;
// Every payment recorded, newest first, dated by the day in India.
export function collectionLines(snapshot: Snapshot): CollectionLine[] {
  const bills = new Map(snapshot.bills.map(b => [b.id, b])), references = new Map<string, { count: number; amount: number }>();
  const found = snapshot.payments.filter(p => !p.is_archived && bills.has(p.bill_id)).map(p => {
    const method = moneyMethod(p.method), day = indiaDate(p.recorded_at), reference = p.transaction_id?.trim().toUpperCase();
    const key = reference ? [day, method, reference].join(":") : "";
    if (key) { const sum = references.get(key) ?? { count: 0, amount: 0 }; references.set(key, { count: sum.count + 1, amount: sum.amount + p.amount_paise }); }
    return { payment: p, bill: bills.get(p.bill_id)!, method, insurer: p.payer === "insurer", day, key };
  });
  return found.map(({ key, ...line }) => ({ ...line, together: (references.get(key)?.count ?? 0) > 1 ? references.get(key)! : null }))
    .sort((x, y) => Date.parse(y.payment.recorded_at) - Date.parse(x.payment.recorded_at) || x.payment.id.localeCompare(y.payment.id));
}
// Reversals are negative, so totals stay right. An insurer pays the bank directly, so its money
// never joins what the cashier collected.
export const linesInView = (lines: CollectionLine[], view: CollectionView | null) => lines.filter(l => view === null || (view === "insurer" ? l.insurer : !l.insurer && (view === "customer" || l.method === view)));
// The days a money page shows. Today and the quick choices move on by themselves at midnight.
export type DayChoice = { kind: Exclude<Period, "custom"> } | { kind: "day"; from: string } | { kind: "range"; from: string; to: string };
export function chosenDays(choice: DayChoice, today: string): { from: string; to: string } {
  if (choice.kind === "day") return { from: choice.from, to: choice.from };
  return choice.kind === "range" ? { from: choice.from, to: choice.to } : periodDays(choice.kind, today);
}
// What reached the cashier from customers on these days, whenever the bill was made, in the order it is entered in
// Tally. A leader's cash is dated by the day the cashier confirmed having it.
export function dayReceipts(snapshot: Snapshot, from: string, to = from) {
  const lines = collectionLines(snapshot).flatMap(l => { const at = l.insurer ? null : reachedCashier(l.payment); return at ? [{ ...l, at, day: indiaDate(at), group: receiptGroup(l.payment.method) }] : []; })
    .filter(l => l.day >= from && l.day <= to).reverse().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return receiptGroups.map(group => { const rows = lines.filter(l => l.group === group); return { group, rows, total: linesTotal(rows) }; });
}
// Customers' money that accounts recorded on these days. It never passes through the cashier.
export const takenByAccounts = (snapshot: Snapshot, from: string, to = from) => collectionLines(snapshot).filter(l => l.day >= from && l.day <= to && !l.insurer && l.payment.taken_by === "accounts");
// Insurers' money recorded on these days. It goes to the bank, so it is never in the cashier's receipts.
export const fromInsurers = (snapshot: Snapshot, from: string, to = from) => collectionLines(snapshot).filter(l => l.day >= from && l.day <= to && l.insurer);
// One line for each day that has receipts, so a range can still be matched with Tally day by day.
export function receiptsByDay(groups: ReturnType<typeof dayReceipts>) {
  const days = new Map<string, Record<ReceiptGroup, number>>();
  for (const { group, rows } of groups) for (const r of rows) { const totals = days.get(r.day) ?? { Cash: 0, FT: 0, Card: 0, "Cheque / DD": 0, Other: 0 }; totals[group] += r.payment.amount_paise; days.set(r.day, totals); }
  return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, totals]) => ({ day, totals, total: Object.values(totals).reduce((sum, n) => sum + n, 0) }));
}
export const linesTotal = (lines: CollectionLine[]) => lines.reduce((sum, l) => sum + l.payment.amount_paise, 0);

const plain = (value?: string | null) => (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
// Finds a payment by reference, invoice, vehicle, customer or amount. "1,750" also finds 1,750.50, and
// a combined amount from the bank finds every payment inside it.
export function findPayments(lines: CollectionLine[], query: string): CollectionLine[] {
  const text = query.trim().toLowerCase(), code = plain(query), amount = query.replace(/[₹,\s]/g, "");
  if (!text) return lines;
  const exact = /^\d+(\.\d{1,2})?$/.test(amount) ? Math.round(Number(amount) * 100) : null, wholeRupees = exact !== null && !amount.includes(".");
  const isAmount = (paise: number) => exact !== null && (wholeRupees ? Math.trunc(Math.abs(paise) / 100) * 100 === exact : Math.abs(paise) === exact);
  return lines.filter(({ payment: p, bill: b, together }) => isAmount(p.amount_paise) || (together !== null && isAmount(together.amount))
    || b.customer_name.toLowerCase().includes(text)
    // A decimal point means an amount: 750.50 is not a search for reference 75050.
    || (Boolean(code) && !(exact !== null && !wholeRupees) && [p.transaction_id, b.invoice_reference, b.vehicle_no_display].some(v => plain(v).includes(code))));
}

export type BillView = "unpaid" | "paid" | "all";
export type BillKind = "cash" | "credit" | "insurance";
export const billKind = (b: DeskBill): BillKind => b.settlement && !b.settlement.revoked ? b.settlement.kind : "cash";
export const billKindNames: Record<BillKind, string> = { cash: "Cash", credit: "Credit", insurance: "Insurance" };
// Submitted bills, newest first. Cancelled bills and notes with no amount show under All only and
// never count in a total.
export function accountsBills(snapshot: Snapshot, filter: { kind?: BillKind | ""; advisor?: string; query?: string; from?: string; to?: string } = {}) {
  const text = filter.query?.trim().toLowerCase() ?? "", at = (b: DeskBill) => Date.parse(b.uploads!.confirmed_at!);
  const all = snapshot.bills.filter(b => b.uploads?.confirmed_at && (!filter.kind || billKind(b) === filter.kind) && (!filter.advisor || b.uploaded_by === filter.advisor) && (!filter.from || submittedDay(b) >= filter.from) && (!filter.to || submittedDay(b) <= filter.to)
    && (!text || [b.token_number, b.customer_name, b.customer_reference, b.vehicle_no_display, b.vin, b.invoice_reference, b.job_card_reference, billType(b), b.field_confidence?.document?.billedTo].some(v => v?.toLowerCase().includes(text))))
    .sort((x, y) => at(y) - at(x) || x.id.localeCompare(y.id));
  const counted = all.filter(b => !isCancelled(b) && !isSupportingNote(b)), received = new Map<string, Payment[]>();
  for (const p of snapshot.payments) received.set(p.bill_id, [...(received.get(p.bill_id) ?? []), p]);
  const paid = new Set(counted.filter(b => isPaid(b, received.get(b.id) ?? [])).map(b => b.id));
  const left = (b: DeskBill) => balance(b, received.get(b.id) ?? []) ?? 0, billed = (rows: DeskBill[]) => rows.reduce((sum, b) => sum + (b.amount_paise ?? 0), 0);
  const views: Record<BillView, DeskBill[]> = { unpaid: counted.filter(b => !paid.has(b.id)), paid: counted.filter(b => paid.has(b.id)), all };
  return { views, left, totals: { unpaid: views.unpaid.reduce((sum, b) => sum + left(b), 0), paid: billed(views.paid), all: billed(counted) },
    unreadAmounts: views.unpaid.filter(b => b.amount_paise === null).length };
}
// What one bill is worth, who should pay it, and what is left.
export function billMoney(bill: DeskBill, payments: Payment[]) {
  const left = balance(bill, payments);
  const share = (payer: "customer" | "insurer") => { const owed = payerBalance(bill, payments, payer) ?? 0, got = payments.filter(p => p.bill_id === bill.id && !p.is_archived && (p.payer || "customer") === payer).reduce((sum, p) => sum + p.amount_paise, 0); return { total: owed + got, left: owed }; };
  return { billed: bill.amount_paise, received: bill.amount_paise === null || left === null ? 0 : bill.amount_paise - left, left: isCancelled(bill) ? 0 : left,
    shares: billKind(bill) === "insurance" && bill.amount_paise !== null ? { customer: share("customer"), insurer: share("insurer") } : null };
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

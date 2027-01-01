import type { Role, Staff } from "./desk";

// The accounts head who belongs to no branch: sees all of them and changes nothing.
export const isHeadOffice = (staff: Pick<Staff, "role" | "branch_id">) => staff.role === "accounts_head" && staff.branch_id === null;

export type InvoiceStatus = "unpaid" | "credit" | "insurance" | "approval" | "paid" | "no_payment" | "cancelled";
export const invoiceStatuses: Record<InvoiceStatus, { label: string; className: string }> = {
  unpaid: { label: "Unpaid", className: "" }, credit: { label: "Credit unpaid", className: "is-credit" }, insurance: { label: "Insurance unpaid", className: "is-insurance" },
  approval: { label: "Waiting for approval", className: "is-waiting" }, paid: { label: "Paid", className: "is-paid" }, no_payment: { label: "No payment needed", className: "is-note" }, cancelled: { label: "Cancelled", className: "is-cancelled" },
};
export type HeadBranch = { id: string; code: string; name: string; staff: number; bills: number; first_on: string | null; last_at: string | null; billed: number; received: number;
  unpaid: number; unpaid_bills: number; unpaid_old: number; credit: number; credit_bills: number; insurance: number; insurance_bills: number; approval: number; approval_bills: number;
  unread: number; customers: number; insurers: number; payments: number; missing: number };
export type Overview = { as_of: string; branches: HeadBranch[] };
export type HeadInvoice = { id: string; branch_id: string; invoice: string | null; customer: string; vehicle: string; token: string | null; advisor: string; invoice_date: string | null; at: string; day: string; amount: number | null; received: number; owed: number; status: InvoiceStatus; type: string | null };
export type InvoicePage = { counts: Partial<Record<InvoiceStatus, { bills: number; billed: number; owed: number }>>; rows: HeadInvoice[] };
// More than one branch when they number their invoices from the same series.
export type MissingInvoice = { branch_ids: string[]; series: string; type: string | null; invoice: string; from: string; to: string; after: string; before: string; draft_by: string | null };
export type MissingPage = { total: number; groups: { branch_ids: string[]; series: string; type: string | null; missing: number }[]; rows: MissingInvoice[] };
export type HeadPayment = { id: string; bill_id: string; branch_id: string; invoice: string | null; customer: string; vehicle: string; amount: number; method: string; typed: string; reference: string | null; at: string; recorded_by: string | null; reversal: boolean };
export type PaymentPage = { methods: Record<string, { payments: number; amount: number }>; rows: HeadPayment[] };
export type HeadPerson = { id: string; name: string; role: Role; manager: boolean; general_manager?: boolean; bills: number; last_at: string | null };

export const shiftDay = (day: string, by: number) => new Date(Date.parse(day) + by * 86400000).toISOString().slice(0, 10);
export type Period = "today" | "yesterday" | "week" | "month" | "custom";
export const periodNames: Record<Period, string> = { today: "Today", yesterday: "Yesterday", week: "This week", month: "This month", custom: "Choose dates" };
// Weeks start on Monday.
export function periodDays(period: Exclude<Period, "custom">, today: string): { from: string; to: string } {
  if (period === "yesterday") return { from: shiftDay(today, -1), to: shiftDay(today, -1) };
  if (period === "week") return { from: shiftDay(today, -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7)), to: today };
  return { from: period === "month" ? today.slice(0, 8) + "01" : today, to: today };
}

export type BranchStatus = "active" | "new" | "quiet" | "waiting" | "none";
export const branchStatuses: Record<BranchStatus, { label: string; meaning: string }> = {
  active: { label: "In use", meaning: "a bill in the last 3 days" }, new: { label: "Just started", meaning: "first bill within the last week" }, quiet: { label: "Gone quiet", meaning: "no bill for more than 3 days" },
  waiting: { label: "No bills yet", meaning: "accounts made, nothing uploaded" }, none: { label: "No accounts", meaning: "nobody can sign in yet" },
};
export function branchStatus(b: Pick<HeadBranch, "staff" | "bills" | "first_on">, lastDay: string | null, today: string): BranchStatus {
  if (!b.bills || !lastDay) return b.staff ? "waiting" : "none";
  if (lastDay < shiftDay(today, -3)) return "quiet";
  return b.first_on && b.first_on > shiftDay(today, -7) ? "new" : "active";
}
export const branchOwed = (b: HeadBranch) => b.unpaid + b.credit + b.insurance + b.approval;
// Null when nothing has been billed, so an unused branch is not shown as 0% collected.
export const collectedShare = (b: Pick<HeadBranch, "billed" | "received">) => b.billed > 0 ? Math.floor(b.received / b.billed * 100) : null;
export function addUp(branches: HeadBranch[]) {
  const sum = (pick: (b: HeadBranch) => number) => branches.reduce((total, b) => total + pick(b), 0);
  return { customers: sum(b => b.customers), insurers: sum(b => b.insurers), payments: sum(b => b.payments), unpaid: sum(b => b.unpaid), unpaidBills: sum(b => b.unpaid_bills), unpaidOld: sum(b => b.unpaid_old),
    credit: sum(b => b.credit), creditBills: sum(b => b.credit_bills), insurance: sum(b => b.insurance), insuranceBills: sum(b => b.insurance_bills), approval: sum(b => b.approval), approvalBills: sum(b => b.approval_bills), unread: sum(b => b.unread) };
}
export type BranchSort = "name" | "collected" | "owed" | "share" | "missing" | "last";
// Branches with nothing to compare always come last, whichever way the column is sorted.
export function sortBranches(branches: HeadBranch[], by: BranchSort, down: boolean) {
  const value = (b: HeadBranch): number | string | null => by === "name" ? b.name : !b.bills && !b.payments ? null : by === "collected" ? b.customers + b.insurers : by === "owed" ? branchOwed(b) : by === "share" ? collectedShare(b) : by === "missing" ? b.missing : b.last_at;
  return [...branches].sort((x, y) => { const a = value(x), b = value(y);
    if (a === null || b === null) return Number(a === null) - Number(b === null) || Number(!x.staff) - Number(!y.staff) || x.name.localeCompare(y.name);
    const order = typeof a === "string" ? a.localeCompare(String(b)) : a - Number(b); return (down ? -order : order) || x.name.localeCompare(y.name); });
}
// Neighbouring missing numbers share one row: "after 100, before 104" covers 101, 102 and 103.
export function gapRows(rows: MissingInvoice[]) {
  const gaps = new Map<string, MissingInvoice[]>();
  for (const r of rows) gaps.set(r.after, [...(gaps.get(r.after) ?? []), r]);
  return [...gaps.values()].map(g => [...g].sort((a, b) => a.invoice.localeCompare(b.invoice)));
}

const text = (value: unknown, limit = 100) => { if (value === undefined || value === null || value === "") return null; if (typeof value !== "string" || value.length > limit) throw new Error("Invalid search"); return value; };
const uuid = (value: unknown) => { const v = text(value); if (v && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)) throw new Error("Invalid selection"); return v; };
const date = (value: unknown) => { const v = text(value); if (v && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v)) throw new Error("Choose valid dates"); return v; };
const needed = (value: string | null, what: string) => { if (!value) throw new Error(what); return value; };
// Turns a page's request into the one database call that answers it.
export function headOfficeCall(body: Record<string, unknown>): { fn: string; args: Record<string, unknown> } {
  const from = date(body.from), to = date(body.to), branch = uuid(body.branch);
  if (from && to && from > to) throw new Error("The first date must be before the last date");
  const size = body.size === undefined ? 50 : body.size;
  if (!Number.isInteger(size) || Number(size) < 1 || Number(size) > 1000) throw new Error("Invalid page size");
  const last = body.after as { at?: unknown; id?: unknown } | null | undefined;
  const after = last ? { at: needed(text(last.at), "Invalid page"), id: needed(uuid(last.id), "Invalid page") } : null;
  if (after && Number.isNaN(Date.parse(after.at))) throw new Error("Invalid page");
  const filter = { branch, from, to, query: text(body.query) };
  switch (body.view) {
    case "overview": return { fn: "app_head_overview", args: { from_day: needed(from, "Choose valid dates"), to_day: needed(to, "Choose valid dates") } };
    case "invoices": { const status = text(body.status); if (status && !Object.hasOwn(invoiceStatuses, status)) throw new Error("Invalid status"); return { fn: "app_head_invoices", args: { filter: { ...filter, status }, after, page_size: size } }; }
    case "payments": return { fn: "app_head_payments", args: { filter: { ...filter, method: text(body.method, 20) }, after, page_size: size } };
    case "missing": return { fn: "app_head_missing", args: { branch, since: from } };
    case "credit": return { fn: "app_head_credit", args: {} };
    case "bill": return { fn: "app_head_bill", args: { target: needed(uuid(body.bill), "Choose a bill") } };
    case "people": return { fn: "app_head_people", args: { branch: needed(branch, "Choose a branch") } };
    default: throw new Error("Unknown page");
  }
}

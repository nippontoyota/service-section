import { arrangementApproved } from "./approval";
import { canApprove, collected, customerKey, paymentMethod, transactionId, type Snapshot, type Staff } from "./desk";
export const DEMO_KEY = "service-desk-finance-demo-v1";
export const demoAccounts = [
  { id: "demo-tl", staff_id: "tl01", full_name: "Meera Menon", role: "team_leader", password: "LeaderDemo!2026" },
  { id: "demo-cashier", staff_id: "cashier01", full_name: "Riya Nair", role: "cashier", password: "CashierDemo!2026" },
  { id: "demo-advisor", staff_id: "advisor01", full_name: "Amal Joseph", role: "service_advisor", password: "AdvisorDemo!2026" },
  { id: "demo-accessories", staff_id: "accessories01", full_name: "Nithya Pillai", role: "accessories", password: "AccessoriesDemo!2026" },
  { id: "demo-counter-sale", staff_id: "countersale01", full_name: "Rahul Varma", role: "counter_sale", password: "CounterSaleDemo!2026" },
  { id: "demo-bp-advisor", staff_id: "bpadvisor01", full_name: "Sana Thomas", role: "service_advisor_bp", password: "BPAdvisorDemo!2026" },
  { id: "demo-bp-manager", staff_id: "bpmanager01", full_name: "Vineet Rao", role: "bp_team_leader", password: "BPManagerDemo!2026" },
  { id: "demo-admin", staff_id: "admin01", full_name: "Centre Administrator", role: "super_admin", password: "AdminDemo!2026" },
] as const;
export function freshDemo(): Snapshot {
  const staff: Staff[] = demoAccounts.map(p => ({ id:p.id,staff_id:p.staff_id,full_name:p.full_name,role:p.role,active:true,must_change_password:false,branch_id:null }));
  return { bills:[],payments:[],staff,audit:[],as_of:new Date().toISOString(),schema_version:2 };
}
export function upgradeDemo(snapshot: Snapshot): Snapshot {
  if (snapshot.schema_version === 2) {
    const missing = demoAccounts.filter(a => !snapshot.staff.some(p => p.id === a.id));
    if (!missing.length) return snapshot;
    return { ...snapshot, staff: [...snapshot.staff, ...missing.map(a => ({ id: a.id, staff_id: a.staff_id, full_name: a.full_name, role: a.role, active: true, must_change_password: false, branch_id: null }))] };
  }
  const next = structuredClone(snapshot);
  for (const b of next.bills) {
    b.customer_id = b.customer_id || "demo-customer:" + customerKey(b);
    if (next.payments.some(p => p.bill_id === b.id && !p.is_archived && Math.abs(p.amount_paise) !== b.amount_paise)) {
      const net = collected(b,next.payments);
      const last = next.payments.filter(p => p.bill_id === b.id && p.amount_paise > 0 && !p.is_archived).at(-1);
      for (const p of next.payments) if (p.bill_id === b.id) p.is_archived = true;
      if (last && net === b.amount_paise && net > 0) next.payments.push({ ...last, id:crypto.randomUUID(),amount_paise:net,source:"cashier",method:"not stated",is_archived:false });
      next.audit.unshift({ id: crypto.randomUUID(), bill_id: b.id, actor_id: b.uploaded_by, action: "legacy_payment_history_preserved", created_at: new Date().toISOString(), detail: { reason: "Previous payment history preserved; the current workflow records full invoices only." } });
    }
    b.payment_evidence = [];
  }
  next.schema_version = 2;
  return next;
}
export function demoCancelBill(snapshot: Snapshot, user: Staff, target: string, reason: string): Snapshot {
  const next = structuredClone(snapshot);
  if (!user.active || user.role !== "team_leader" || !canApprove(user)) throw new Error("An approval-authorized Team Leader is required");
  if (!reason.trim()) throw new Error("Say why this bill is being cancelled");
  const bill = next.bills.find(b => b.id === target);
  if (!bill || bill.cancelled_at || bill.approval_status !== "pending" || bill.settlement || !bill.uploads?.confirmed_at
    || next.payments.some(p => p.bill_id === target)) throw new Error("Only a submitted, not-yet-approved bill with no payments or approval request can be cancelled");
  const now = new Date().toISOString();
  bill.cancelled_at = now; bill.cancelled_by = user.id; bill.cancellation_reason = reason.trim();
  next.audit.unshift({ id: crypto.randomUUID(), bill_id: target, actor_id: user.id, action: "bill_cancelled", created_at: now, detail: { reason: bill.cancellation_reason } });
  return next;
}
export function demoAction(snapshot: Snapshot, user: Staff, action: string, target: string, reason = "", method?: string, otherMethod?: string, reference?: unknown): Snapshot {
  const next = structuredClone(snapshot);
  if (!user.active) throw new Error("Account disabled");
  let bill = next.bills.find(b => b.id === target);
  const now = new Date().toISOString();
  const selectedMethod = action === "collect" ? paymentMethod(method, otherMethod) : undefined;
  const selectedTransactionId = selectedMethod ? transactionId(reference, selectedMethod) : null;
  if (action === "reverse") {
    if (user.role !== "super_admin" || reason.trim().length < 3) throw new Error("Admin and reversal reason required");
    const payment = next.payments.find(p => p.id === target && p.source !== "reversal" && !p.is_archived);
    if (!payment) throw new Error("Payment not found");
    if (next.payments.some(p => p.reversal_of === target)) return next;
    bill = next.bills.find(b => b.id === payment.bill_id);
    next.payments.push({ ...payment, id: crypto.randomUUID(), amount_paise: -payment.amount_paise, occurred_at: now, recorded_at: now, source: "reversal", reversal_of: target, recorded_by: user.id, reason });
  } else {
    if (user.role !== "cashier" || !bill?.uploads?.confirmed_at) throw new Error("Cashier and submitted bill required");
    if (!arrangementApproved(bill.settlement)) throw new Error("TL approval required");
    if (bill.group && bill.group.status !== "complete") throw new Error("Other departments still need to upload this customer's linked bills before payment can be collected");
    if (!["approve", "collect"].includes(action)) throw new Error("Unknown operation");
    if (action === "approve" && bill.approval_status === "approved") return next;
    if (bill.amount_paise === null || !bill.invoice_date || !bill.invoice_reference?.trim()) throw new Error("Upload a PDF with a readable total, date and invoice number");
    const alreadyApproved = bill.approval_status === "approved";
    if (!alreadyApproved) {
      const approving = bill;
      if (next.bills.some(b => b.id !== approving.id && b.approval_status === "approved" && b.invoice_reference?.trim().toUpperCase() === approving.invoice_reference?.trim().toUpperCase())) throw new Error("This invoice has already been approved");
      bill.approval_status = "approved"; bill.approved_at = now; bill.approved_by = user.id;
    }
    if (action === "collect") {
      if (bill.settlement) throw new Error("Use the settlement collection form");
      const received = collected(bill, next.payments);
      if (received === bill.amount_paise && alreadyApproved) return next;
      if (received !== 0) throw new Error("Only full-bill collection is supported");
      if (bill.amount_paise > 0) next.payments.push({ id: crypto.randomUUID(), bill_id: bill.id, amount_paise: bill.amount_paise, method: selectedMethod!, transaction_id: selectedTransactionId, occurred_at: now, recorded_at: now, recorded_by: user.id, source: "cashier", reversal_of: null, reason: null });
    }
  }
  if (bill) bill.status = bill.amount_paise !== null && collected(bill, next.payments) === bill.amount_paise ? "paid" : "ready";
  if (bill) next.audit.unshift({ id: crypto.randomUUID(), bill_id: bill.id, actor_id: user.id, action, created_at: now, detail: { target, reason, ...(selectedMethod ? { payment_method: selectedMethod, transaction_id: selectedTransactionId } : {}) } });
  next.as_of = now;
  return next;
}
export function demoDeleteStaff(snapshot: Snapshot, user: Staff, target: string): Snapshot {
  const actor = snapshot.staff.find(p => p.id === user.id);
  if (!actor?.active || actor.must_change_password || actor.role !== "super_admin") throw new Error("Super admin role required");
  const account = snapshot.staff.find(p => p.id === target);
  if (!account) throw new Error("Staff account not found");
  if (account.id === actor.id || account.staff_id === "admin01") throw new Error("This account cannot be deleted");
  const next = structuredClone(snapshot);
  next.staff = next.staff.filter(p => p.id !== target);
  for (const bill of next.bills) {
    if (bill.uploaded_by === target) bill.uploaded_by = null;
    if (bill.approved_by === target) bill.approved_by = null;
  }
  for (const payment of next.payments) if (payment.recorded_by === target) payment.recorded_by = null;
  for (const event of next.audit) if (event.actor_id === target) event.actor_id = null;
  next.as_of = new Date().toISOString();
  next.audit.unshift({ id: crypto.randomUUID(), bill_id: null, actor_id: actor.id, action: "delete_staff", created_at: next.as_of, detail: { target, staff_id: account.staff_id } });
  return next;
}
export async function demoPdf(id: string, file?: File): Promise<Blob | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("service-desk-demo-pdfs", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("pdfs");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("pdfs", file ? "readwrite" : "readonly");
      const request = file ? tx.objectStore("pdfs").put(file, id) : tx.objectStore("pdfs").get(id);
      tx.oncomplete = () => { db.close(); resolve(file ?? request.result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}

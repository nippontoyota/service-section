import type { DeskBill, Payment } from "./desk";
import { payerBalance, payerCollected } from "./settlement";

export const gateCodePattern = /^[A-Za-z0-9_-]{43}$/;
export type GatePassDocument = { billId: string; invoiceNumber: string | null; invoiceDate: string | null; jobNumber: string | null; jobDate: string | null; amount: number | null };
export type GatePass = {
 number?: number; issuedAt?: string; issuedBy?: string; documents?: GatePassDocument[];
 status: "Valid" | "Expired" | "Already used" | "Revoked" | "Payment not cleared" | "Invalid";
 id?: string; customerName?: string; vehicle?: string; vin?: string; customerReference?: string; issuer?: string; exitAt?: string; confirmed?: boolean;
};
function rupees(paise: number) {
 return (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
// A car with no number plate yet is identified by its chassis number.
export const isChassis = (pass: GatePass) => Boolean(pass.vehicle) && pass.vehicle === pass.vin;
export const gatePrivateHeaders = {
 "Cache-Control": "private, no-store, max-age=0",
 "X-Robots-Tag": "noindex, nofollow, noarchive",
 "Referrer-Policy": "no-referrer",
 "X-Content-Type-Options": "nosniff",
};
export function gateCodeFromLink(value: string, origin: string) {
 try {
  const url = new URL(value);
  const code = url.pathname.slice(3);
  if (url.origin !== origin || url.username || url.password || url.search || url.hash
    || !url.pathname.startsWith("/g/") || !gateCodePattern.test(code)) return null;
  return code;
 } catch { return null; }
}
const longDate = (value: string) => new Date(value).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" });
export type GateBill = Pick<DeskBill, "id" | "amount_paise" | "customer_share_paise" | "settlement">;
// What the customer has paid and still owes on one bill, in the words sent to them.
function paymentText(bill: GateBill, payments: Payment[]): { text: string; due: number } {
 // A pass is only issued for an amountless bill when it is a warranty or AMC note.
 if (!bill.amount_paise) return { text: "No payment needed", due: 0 };
 const due = payerBalance(bill, payments)!, insurerDue = payerBalance(bill, payments, "insurer")!;
 if (due + insurerDue === 0) return { text: "Payment: Paid in full", due: 0 };
 const paid = payerCollected(bill, payments, "customer");
 if (bill.settlement?.kind === "insurance") {
  const insurer = bill.settlement.details.insurer?.trim();
  return { due, text: ["Payment: Insurance claim" + (insurer ? ` (${insurer})` : ""), paid > 0 ? `Your share paid: ₹${rupees(paid)}` : "",
   due > 0 ? `Your balance due: ₹${rupees(due)}` : "", insurerDue > 0 ? `Insurer to pay: ₹${rupees(insurerDue)}` : ""].filter(Boolean).join(" · ") };
 }
 const by = bill.settlement?.details.dueDate;
 return { due, text: [bill.settlement?.kind === "credit" ? "Payment: On credit" : "Payment: Part paid", paid > 0 ? `Paid: ₹${rupees(paid)}` : "",
  `Balance due: ₹${rupees(due)}${by ? " by " + longDate(by) : ""}`].filter(Boolean).join(" · ") };
}
export function gateMessage(pass: GatePass, bills: GateBill[] = [], payments: Payment[] = []) {
 const chassis = isChassis(pass);
 const identifiers = [pass.vin && !chassis ? "VIN: " + pass.vin : "", pass.customerReference ? "Customer ID: " + pass.customerReference : ""].filter(Boolean).join(" · ");
 let owing = 0, totalDue = 0;
 const jobLines = (pass.documents || []).map(d => {
  const bill = bills.find(b => b.id === d.billId), payment = bill && paymentText(bill, payments);
  if (payment && payment.due > 0) { owing++; totalDue += payment.due; }
  const amount = d.amount !== null ? "Amount: ₹" + rupees(d.amount) : payment ? "" : "Amount: Not provided";
  return [[`R.O./W.O. No.: ${d.jobNumber || "Not provided"}`, `Date: ${d.jobDate ? longDate(d.jobDate) : "Not provided"}`, amount].filter(Boolean).join(" · "), payment?.text].filter(Boolean).join("\n");
 });
 return [
  pass.vehicle ? `Hello ${pass.customerName}, your Nippon Bill gate pass for ${chassis ? "chassis no." : "vehicle"} ${pass.vehicle} is ready.` : `Hello ${pass.customerName}, your Nippon Bill gate pass is ready.`,
  identifiers,
  ...jobLines,
  owing > 1 ? `Total balance due: ₹${rupees(totalDue)}` : "",
  pass.vehicle ? `Show the QR code to security before leaving. This pass allows one exit and stays valid until used. Security will verify your vehicle and confirm exit.`
   : `Show the QR code to security before leaving. This pass allows one exit and stays valid until used. Security will confirm your exit.`,
 ].filter(Boolean).join("\n\n");
}

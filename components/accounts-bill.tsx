"use client";
import type { ReactNode } from "react";
import { ChevronRight, FileText } from "lucide-react";
import { billMoney, moneyMethod } from "@/lib/accounts";
import { isBillGroupWaiting } from "@/lib/bill-group";
import { billAmount, billType, isCancelled, isSupportingNote, money, paymentReferenceLabel, type DeskBill, type Snapshot } from "@/lib/desk";
import { typedMethod } from "./accounts-pages";
import { handoverNote } from "./handovers";

const dateTime = (value: string) => new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
// The accounts head's bill window: the money first, everything about how the bill was read under
// "More details". The approval form must stay a direct child of the window, or it does not print.
export function AccountsBill({ bill, snapshot, state, others, pdfLoading, approval, paymentForm, replacement, timeline, person, onViewPdf, onOpenBill }: {
  bill: DeskBill; snapshot: Snapshot; state: { label: string; className: string }; others: DeskBill[]; pdfLoading: boolean;
  approval: ReactNode; paymentForm: ReactNode; replacement: ReactNode; timeline: ReactNode;
  person: (id: string | null) => string; onViewPdf: () => void; onOpenBill: (id: string) => void;
}) {
  const note = isSupportingNote(bill), figures = billMoney(bill, snapshot.payments), payments = snapshot.payments.filter(p => p.bill_id === bill.id && !p.is_archived);
  const share = (label: string, s: { total: number; left: number }) => <div><dt>{label}</dt><dd>{money(s.total)}<small>{s.left > 0 ? money(s.left) + " still owed" : "Paid"}</small></dd></div>;
  return <>
    <div className="sd-bill-state"><span className={"sd-status " + state.className}>{state.label}</span><button className="sd-secondary" disabled={pdfLoading} onClick={onViewPdf}><FileText size={16}/>View bill PDF</button></div>
    {isCancelled(bill) && <p className="sd-warning">Cancelled by {person(bill.cancelled_by ?? null)} on {dateTime(bill.cancelled_at!)}: {bill.cancellation_reason}</p>}
    {replacement}
    {note ? <p className="sd-muted">{billType(bill)}. This note states no amount, so there is nothing to collect.</p> : <>
      <dl className="sd-bill-money"><div><dt>Bill amount</dt><dd>{billAmount(bill)}</dd></div><div><dt>Received</dt><dd>{money(figures.received)}</dd></div><div className={figures.left ? "is-owed" : ""}><dt>Still owed</dt><dd>{figures.left === null ? "Amount not read" : money(figures.left)}</dd></div></dl>
      {figures.shares && <dl className="sd-bill-shares">{share("Customer’s share", figures.shares.customer)}{share("Insurer’s share", figures.shares.insurer)}</dl>}
      <h3>Payments</h3>
      {payments.length ? payments.map(p => { const method = moneyMethod(p.method), label = paymentReferenceLabel(p.method) || "Reference"; return <div className="sd-payment" key={p.id}><div><strong>{method}{p.method !== method && <span className="sd-muted"> typed as “{typedMethod(p.method)}”</span>}{p.payer === "insurer" && " · Insurer"}{p.reversal_of && " · Reversal"}</strong>{p.transaction_id && <small>{label}: {p.transaction_id}</small>}<small>{dateTime(p.recorded_at)} · {person(p.recorded_by)}</small>{handoverNote(p, snapshot.payments, person) && <small>{handoverNote(p, snapshot.payments, person)}</small>}{p.reason && <small>{p.reason}</small>}</div><span className="sd-money">{money(p.amount_paise)}</span></div>; }) : <p className="sd-muted">No payment recorded yet.</p>}
    </>}
    {paymentForm}
    {approval}
    {others.length > 1 && <section className="sd-related"><h3>This customer’s bills</h3>{others.map(b => <button key={b.id} aria-current={b.id === bill.id ? "true" : undefined} onClick={() => onOpenBill(b.id)}><span>{b.invoice_reference || "Invoice not read"}<small>{[b.invoice_date, b.vehicle_no_display, isCancelled(b) ? "Cancelled" : ""].filter(Boolean).join(" · ")}</small></span><strong>{billAmount(b)}</strong><ChevronRight size={15}/></button>)}</section>}
    <details className="sd-disclosure" key={"details:" + bill.id}><summary>More details</summary>
      <dl className="sd-details">{([["Token number", bill.token_number || "Not assigned"], ["Invoice date", bill.invoice_date || "Not read"], ["Document type", billType(bill)], ["Job / repair reference", bill.job_card_reference || "Not read"], ["VIN", bill.vin || "Not read"], ["Customer ID from PDF", bill.customer_reference || "Not stated / not read"], ["Billed to", bill.field_confidence?.document?.billedTo || bill.customer_name || "Not read"], ["Uploaded by", person(bill.uploaded_by)], ["Cleared by", bill.approval_status === "approved" ? person(bill.approved_by) : "Not cleared yet"], ["Original file", bill.uploads?.original_filename || "—"], ["PDF pages", bill.page_from + "–" + bill.page_to], ["Vehicle exit", bill.gate_completed ? "Recorded" : "Not recorded"]] as [string, string][]).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {isBillGroupWaiting(bill) && !isCancelled(bill) && <p className="sd-muted">The advisor said this customer has {bill.group!.declared_total} invoices, and the cashier is waiting for the rest.</p>}
      <div className="sd-extraction"><strong>Read directly from PDF</strong><p>{bill.amount_evidence || "No readable total found"}</p>{bill.field_confidence?.document?.typeEvidence && <p>{bill.field_confidence.document.typeEvidence}</p>}</div>
      {bill.extraction_issues.map(issue => <p className="sd-warning" key={issue}>{issue}</p>)}
      <h3>Bill timeline</h3>{timeline}
    </details>
  </>;
}

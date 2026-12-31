"use client";
import { indiaDate, isCancelled, money, paymentReferenceLabel, type DeskBill, type Snapshot } from "@/lib/desk";
import { handovers, handoverWaiting } from "@/lib/handover";
import { longDate, plural, time, typedMethod } from "./accounts-pages";

const when = (at: string) => longDate(indiaDate(at)) + ", " + time(at);
// Money a leader took that has not reached the cashier. The cashier confirms it here; the leader and
// accounts see the same list without the buttons.
export function Handovers({ snapshot, by, busy = false, onSelect, onConfirm }: { snapshot: Snapshot; by?: string; busy?: boolean; onSelect: (id: string) => void; onConfirm?: (ids: string[]) => void }) {
  const groups = handovers(snapshot, by), person = (id: string | null) => snapshot.staff.find(p => p.id === id)?.full_name ?? "Staff member";
  if (!groups.length) return null;
  const total = groups.reduce((sum, g) => sum + g.total, 0);
  const confirm = (ids: string[], amount: number, from: string | null) => { if (window.confirm(`Have you received ${money(amount)} from ${person(from)}? It will be added to today's receipts.`)) onConfirm!(ids); };
  return <section className="sd-panel sd-handovers" aria-label="Money to hand over"><div className="sd-section-heading"><div><h2>{onConfirm ? "To receive from leaders" : by ? "To hand over to the cashier" : "Not handed to the cashier yet"}</h2>
    <p className="sd-muted">{onConfirm ? "Confirm only when you have the money. It joins your receipts on the day you confirm." : by ? "The customer’s bill is already marked as paid. This clears when the cashier confirms having the money." : "Taken by a Team Leader or manager. The cashier confirms it when it arrives."}</p></div><strong>{money(total)}</strong></div>
    {groups.map(g => <div className="sd-handover" key={g.by ?? "unknown"}>
      {(!by || (onConfirm && g.rows.length > 1)) && <div className="sd-handover-by"><strong>{person(g.by)}</strong><span>{plural(g.rows.length, "payment")} · {money(g.total)}</span>{onConfirm && g.rows.length > 1 && <button className="sd-primary" disabled={busy} onClick={() => confirm(g.rows.map(r => r.payment.id), g.total, g.by)}>Received all</button>}</div>}
      <ul>{g.rows.map(({ payment: p, bill: b }) => <li key={p.id}><div><button className="sd-invoice" onClick={() => onSelect(b.id)}>{b.invoice_reference || "Open bill"}</button><small>{[b.customer_name, b.vehicle_no_display].filter(Boolean).join(" · ")}</small></div>
        <div><strong>{money(p.amount_paise)}</strong><small>{typedMethod(p.method)}{p.transaction_id ? " " + p.transaction_id : ""} · {when(p.recorded_at)}</small></div>
        {onConfirm && <button className={g.rows.length > 1 ? "sd-secondary" : "sd-primary"} disabled={busy} onClick={() => confirm([p.id], p.amount_paise, g.by)}>Received</button>}</li>)}</ul>
    </div>)}
  </section>;
}

// Where a leader's cash is now, in a few words. Nothing for money that needed no handing over.
export function handoverNote(p: Snapshot["payments"][number], payments: Snapshot["payments"], person: (id: string | null) => string) {
  if (!p.handover_due || p.source === "reversal") return null;
  if (p.handed_over_at) return `Handed to ${person(p.handed_over_to ?? null)}, ${when(p.handed_over_at)}`;
  return handoverWaiting(p, payments) ? "Not handed to the cashier yet" : null;
}

// Who took each payment, for the short bill window that leaves out the rest of the bill's details.
export function PaymentsTaken({ bill, snapshot, person }: { bill: DeskBill; snapshot: Snapshot; person: (id: string | null) => string }) {
  const rows = snapshot.payments.filter(p => p.bill_id === bill.id && !p.is_archived);
  if (!rows.length || isCancelled(bill)) return null;
  return <section className="sd-no-print"><h3>Payments</h3>{rows.map(p => { const note = handoverNote(p, snapshot.payments, person); return <div className="sd-payment" key={p.id}><div><strong>{typedMethod(p.method)}{p.payer === "insurer" && " · Insurer"}{p.reversal_of && " · Reversal"}</strong>{p.transaction_id && <small>{paymentReferenceLabel(p.method) || "Reference"}: {p.transaction_id}</small>}<small>{when(p.recorded_at)} · {person(p.recorded_by)}</small>{note && <small>{note}</small>}{p.reason && <small>{p.reason}</small>}</div><span className="sd-money">{money(p.amount_paise)}</span></div>; })}</section>;
}

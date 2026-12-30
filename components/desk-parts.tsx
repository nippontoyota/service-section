"use client";
import { useEffect, useRef } from "react";
import { Check, X } from "lucide-react";
import { isBillGroupWaiting } from "@/lib/bill-group";
import { replacedBy } from "@/lib/cancellation";
import { isCancelled, isSupportingNote, type DeskBill, type Snapshot } from "@/lib/desk";
import { settlementStatus } from "@/lib/settlement";

// Shared by the branch workspace and head office.
export const dateTime = (date: string) => new Date(date).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

export function settlementAudit(detail: Record<string, unknown>) {
  const request = detail.request as { kind?: string; details?: { approvedBy?: string; insurer?: string } } | undefined;
  const arrangement = detail.arrangement as { kind?: string; details?: { approvedBy?: string; insurer?: string } } | undefined;
  const record = arrangement || request;
  if (record?.kind === "credit") return "Outside approval: " + (record.details?.approvedBy || "—");
  if (record?.kind === "insurance") return "Insurer: " + (record.details?.insurer || "—");
  const changes = detail.changes as { remarks?: string; followup1?: string; followup2?: string } | undefined;
  return changes ? [changes.remarks, changes.followup1, changes.followup2].filter(Boolean).join(" · ") : "";
}

export function DeskDialog({ title, label, closeLabel, onClose, children, footer, upload = false }: { title: string; label: string; closeLabel: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; upload?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current; const previous = document.activeElement as HTMLElement | null; dialog?.showModal(); return () => { dialog?.close(); if (previous?.isConnected) previous.focus(); }; }, []);
  return <dialog ref={ref} className={"sd-dialog" + (upload ? " sd-upload-dialog" : "")} aria-label={label} onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="sd-dialog-header"><h2>{title}</h2><button autoFocus className="sd-dialog-close" aria-label={closeLabel} onClick={onClose}><X size={20}/></button></header>
    <div className="sd-dialog-body">{children}</div>{footer}
  </dialog>;
}

export const statusClass = (b: DeskBill, state: string) => isSupportingNote(b) ? "is-note" : isBillGroupWaiting(b) ? "is-waiting" : state === "Paid in full" ? "is-paid" : b.settlement?.kind === "credit" ? "is-credit" : b.settlement?.kind === "insurance" ? "is-insurance" : "";
export const billStateIn = (b: DeskBill, snapshot: Snapshot) => !b.uploads?.confirmed_at ? "Draft" : isCancelled(b) ? "Cancelled" : replacedBy(b, snapshot.bills) ? "Cancellation requested" : isBillGroupWaiting(b) ? "Waiting on other bills" : settlementStatus(b, snapshot.payments);
// The words an accounts head sees for a bill.
export function accountsStateIn(b: DeskBill, snapshot: Snapshot) {
  const label = billStateIn(b, snapshot);
  return { label: label === "In progress" ? "Waiting for payment" : label, className: isCancelled(b) ? "is-cancelled" : statusClass(b, label) };
}
export function BillTimeline({ bill, snapshot, person }: { bill: DeskBill; snapshot: Snapshot; person: (id: string | null) => string }) {
  return <>{snapshot.audit.filter(a => a.bill_id === bill.id).map(a => <div className="sd-audit-row" key={a.id}><Check size={16}/><div><strong>{a.action.replaceAll("_"," ")} · {person(a.actor_id)}</strong><small>{dateTime(a.created_at)}{a.detail.reason ? " · " + String(a.detail.reason) : ""}{settlementAudit(a.detail) ? " · " + settlementAudit(a.detail) : ""}</small></div></div>)}</>;
}

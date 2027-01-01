"use client";
import { isCancelled, money, type DeskBill, type Snapshot, type Staff } from "@/lib/desk";
import { cancelBlock, cancelOwner, cancelsDepartment, mayCancel, replacedBy, replacementMatches, replaces, type ReplacementChoice } from "@/lib/cancellation";

type Submit = (body: { action: string; [key: string]: unknown }) => Promise<boolean | undefined>;
const reference = (value: string | null | undefined) => value || "an unread invoice";

function askToCancel(bill: DeskBill, bills: DeskBill[], onSubmit: Submit) {
  const next = replacedBy(bill, bills);
  const reminder = next || (bill.settlement && !bill.settlement.revoked) ? "" : "If only the payment type is wrong, do not cancel. The person who uploaded it can open the bill and change Payment type to credit or insurance.\n\n";
  const reason = window.prompt(`${reminder}Why is ${reference(bill.invoice_reference)} being cancelled? This cannot be undone.`, next ? "Replaced by " + reference(next.reference) : "");
  if (reason?.trim()) void onSubmit({ action: "cancel_bill", target: bill.id, reason });
}

// Bills an advisor has said are replaced, waiting on the person who can cancel them.
export function CancellationRequests({ snapshot, actor, busy, onSubmit, onSelect }: { snapshot: Snapshot; actor: Staff; busy: boolean; onSubmit: Submit; onSelect: (id: string) => void }) {
  const waiting = snapshot.bills.filter(b => !isCancelled(b) && replacedBy(b, snapshot.bills) && mayCancel(actor, b, snapshot));
  if (!waiting.length) return null;
  return <section className="sd-panel sd-cancel-requests" aria-label="Cancellation requests"><h2>Cancellation requests</h2><p>The uploader says these bills were replaced by a new invoice. The vehicle cannot get a gate pass until each one is settled here.</p>
    {waiting.map(b => { const next = replacedBy(b, snapshot.bills)!, block = cancelBlock(b, snapshot); return <article className="sd-cancel-request" key={b.id}>
      <div><strong>{reference(b.invoice_reference)} → {reference(next.reference)}</strong><small>{b.customer_name} · {b.vehicle_no_display || "No vehicle"} · {money(b.amount_paise)}</small>{block && <small className="sd-warning">{block}.</small>}</div>
      <div className="sd-actions"><button onClick={() => onSelect(b.id)}>Open old bill</button>{snapshot.bills.some(x => x.id === next.id) && <button onClick={() => onSelect(next.id)}>Open new bill</button>}<button disabled={busy} onClick={() => { if (window.confirm(`Keep both ${reference(b.invoice_reference)} and ${reference(next.reference)}? The customer will owe both.`)) void onSubmit({ action: "keep_bill", target: b.id }); }}>Keep both</button><button className="sd-danger" disabled={busy || Boolean(block)} onClick={() => askToCancel(b, snapshot.bills, onSubmit)}>Cancel old bill</button></div>
    </article>; })}
  </section>;
}

export function CancelBillButton({ bill, snapshot, actor, busy, onSubmit }: { bill: DeskBill; snapshot: Snapshot; actor: Staff; busy: boolean; onSubmit: Submit }) {
  if (isCancelled(bill) || !bill.uploads?.confirmed_at) return null;
  if (!actor.general_manager && cancelOwner(bill, snapshot) === "general_manager") return actor.role === "bp_team_leader" || actor.role === "team_leader" || cancelsDepartment(actor) ? <small className="sd-muted">The General Manager cancels bills in this branch.</small> : null;
  if (actor.role === "bp_team_leader" && cancelOwner(bill, snapshot) === "team_leader") return <small className="sd-muted">This customer also has bills from other departments, so the Team Leader cancels this one.</small>;
  if (!mayCancel(actor, bill, snapshot)) return null;
  const block = cancelBlock(bill, snapshot);
  return block ? <small className="sd-muted">Cannot be cancelled: {block}.</small> : <button className="sd-danger" disabled={busy} onClick={() => askToCancel(bill, snapshot.bills, onSubmit)}>Cancel bill</button>;
}

export function ReplacementNotice({ bill, snapshot, onSelect }: { bill: DeskBill; snapshot: Snapshot; onSelect: (id: string) => void }) {
  const next = replacedBy(bill, snapshot.bills), old = replaces(bill, snapshot.bills);
  const open = (id: string) => snapshot.bills.some(b => b.id === id) && <button onClick={() => onSelect(id)}>Open it</button>;
  return <>
    {next && <p className={isCancelled(bill) ? "sd-muted" : "sd-warning"}>Replaced by {reference(next.reference)}{isCancelled(bill) ? "." : " — waiting to be cancelled. Do not collect on this bill."} {open(next.id)}</p>}
    {old && <p className="sd-muted">Replaces {reference(old.reference)}{old.cancelled ? ", which is cancelled." : ", which is still waiting to be cancelled."} {open(old.id)}</p>}
  </>;
}

export function ReplacementQuestion({ draft, snapshot, value, disabled, onChange }: { draft: DeskBill; snapshot: Snapshot; value: ReplacementChoice | undefined; disabled: boolean; onChange: (value: ReplacementChoice) => void }) {
  const matches = replacementMatches(draft, snapshot);
  if (!matches.length) return null;
  return <fieldset className="sd-bill-group-declare" disabled={disabled}>
    <legend>This customer already has a bill for the same vehicle and amount. Does this one replace it?</legend>
    <div className="sd-actions">
      {matches.map(b => <button type="button" key={b.id} aria-pressed={value === b.id} onClick={() => onChange(b.id)}>Yes, it replaces {reference(b.invoice_reference)}{b.invoice_date ? ` (${b.invoice_date})` : ""}</button>)}
      <button type="button" aria-pressed={value === false} onClick={() => onChange(false)}>No, it is a separate bill</button>
    </div>
    {typeof value === "string" && <small>A cancellation request goes to the person who can cancel the old bill.</small>}
  </fieldset>;
}

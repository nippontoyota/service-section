"use client";
import { useRef, useState } from 'react';
import { balance, billAmount, isPaid, isSupportingNote, insurerPaymentMethods, money, paymentMethods, paymentReferenceLabel, transactionId, type DeskBill, type Snapshot, type Staff } from '@/lib/desk';
import { cashierAccessible } from '@/lib/approval';
import { payerBalance, rupees, sameCustomerBills } from '@/lib/settlement';
type Submit = (body: { action: string; [key: string]: unknown }) => Promise<boolean | undefined>;
type Line = { amount: string; method: string; otherMethod: string; reference: string };
const emptyLine: Line = { amount: '', method: '', otherMethod: '', reference: '' };
export function SettlementPanel({ bill, snapshot, actor, busy, onSubmit, onOpenBill, compact = false }: { bill: DeskBill; snapshot: Snapshot; actor: Staff; busy: boolean; onSubmit: Submit; onOpenBill: (id: string) => void; compact?: boolean }) {
  // Who can record a payment here, and for which payer, is fixed by role: the cashier
  // only ever collects what the customer hands over in person, while the insurer's
  // share lands directly in the office bank account and is reconciled by the accounts
  // head instead -- so there is no payer choice to make, just a role-driven one.
  const payer = actor.role === 'accounts_head' ? 'insurer' as const : 'customer' as const;
  const [excluded, setExcluded] = useState<string[]>([]), [lines, setLines] = useState<Line[]>([{ ...emptyLine }]), [error, setError] = useState('');
  const request = useRef({ fingerprint: '', id: '' });
  if (!['cashier', 'accounts_head'].includes(actor.role) || !cashierAccessible(bill)) return null;
  const related = sameCustomerBills(bill, snapshot.bills);
  const candidates = related.filter(b => b.uploads?.confirmed_at && cashierAccessible(b) && b.amount_paise !== null && b.invoice_date && b.invoice_reference?.trim() && !isSupportingNote(b) && !isPaid(b, snapshot.payments) && (payerBalance(b, snapshot.payments, payer) || 0) > 0);
  const selected = candidates.filter(b => !excluded.includes(b.id));
  const amountFor = (b: DeskBill) => payerBalance(b, snapshot.payments, payer) || 0;
  const total = selected.reduce((sum, b) => sum + amountFor(b), 0);
  // One line defaults to "pay everything selected" (today's quick path); with more
  // than one line every amount must be entered explicitly, since they're splitting
  // the total across methods rather than each independently meaning "the rest."
  function resolveLines() {
    return lines.map(l => {
      const amountPaise = l.amount === '' && lines.length === 1 ? total : rupees(l.amount);
      if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw new Error('Enter a valid amount for each payment line');
      if (!l.method) throw new Error('Choose a payment method for each line');
      if (l.method === 'Other' && !l.otherMethod.trim()) throw new Error('Specify the other payment method');
      const refLabel = paymentReferenceLabel(l.method);
      if (refLabel && !l.reference.trim()) throw new Error(refLabel + ' is required for every line that needs it');
      transactionId(l.reference, l.method);
      return { amountPaise, method: l.method, otherMethod: l.otherMethod, reference: l.reference };
    });
  }
  let resolved: ReturnType<typeof resolveLines> | null = null, resolveError = '';
  try { resolved = resolveLines(); } catch (e) { resolveError = (e as Error).message; }
  const linesTotal = resolved ? resolved.reduce((sum, l) => sum + l.amountPaise, 0) : 0;
  const paysInFull = selected.length > 0 && Boolean(resolved) && linesTotal === total && selected.every(b => amountFor(b) === balance(b, snapshot.payments));
  const canSubmit = selected.length > 0 && Boolean(resolved) && linesTotal > 0 && linesTotal <= total;
  function updateLine(index: number, patch: Partial<Line>) { setLines(v => v.map((l, i) => i === index ? { ...l, ...patch } : l)); }
  async function submit() {
    setError('');
    try {
      if (!selected.length) throw new Error('Select at least one bill');
      const resolved = resolveLines();
      const sum = resolved.reduce((s, l) => s + l.amountPaise, 0);
      if (sum <= 0 || sum > total) throw new Error('Enter an amount within the selected balance');
      // Chunk payment lines across the selected bills, in display order, splitting a
      // line across a bill boundary when it doesn't divide evenly -- this is how one
      // bill ends up paid via several methods, or several bills share one method.
      const queue = resolved.map(l => ({ ...l }));
      const entries: { billId: string; amountPaise: number; method: string; otherMethod?: string; transactionId: string }[] = [];
      for (const b of selected) {
        let remaining = amountFor(b);
        while (remaining > 0 && queue.length) {
          const line = queue[0];
          const chunk = Math.min(remaining, line.amountPaise);
          entries.push({ billId: b.id, amountPaise: chunk, method: line.method, otherMethod: line.otherMethod, transactionId: line.reference });
          remaining -= chunk; line.amountPaise -= chunk;
          if (line.amountPaise <= 0) queue.shift();
        }
      }
      const body = { action: 'collect_batch', entries, payer, details: {} };
      const fingerprint = JSON.stringify(body);
      if (request.current.fingerprint !== fingerprint) request.current = { fingerprint, id: crypto.randomUUID() };
      if (await onSubmit({ ...body, requestId: request.current.id })) { request.current = { fingerprint: '', id: '' }; setLines([{ ...emptyLine }]); setExcluded([]); }
    } catch (e) { setError((e as Error).message); }
  }
  const content = <section className="sd-settlement sd-no-print"><form onSubmit={e => { e.preventDefault(); void submit(); }}><h3>{payer === 'customer' ? 'Customer collection' : 'Insurer collection'}</h3>{!compact && <p>{bill.customer_name} · Select invoices to collect together.</p>}
    {(!compact || related.length > 1) && <><div className="sd-actions"><strong>{selected.length} bills selected · {money(total)}</strong><button type="button" disabled={busy || !candidates.length} onClick={() => { setExcluded(selected.length === candidates.length ? candidates.map(b => b.id) : []); setLines([{ ...emptyLine }]); }}>{selected.length === candidates.length ? 'Clear selection' : 'Select all outstanding bills'}</button></div>
    <section className="sd-allocations sd-collection-bills" aria-label="Customer bill selection">{related.map(b => <div className="sd-approval-invoice" key={b.id}><label><input aria-label={`Select bill ${b.invoice_reference}`} type="checkbox" disabled={busy || !candidates.includes(b)} checked={candidates.includes(b) && !excluded.includes(b.id)} onChange={e => { setExcluded(v => e.target.checked ? v.filter(id => id !== b.id) : [...v, b.id]); setLines([{ ...emptyLine }]); }}/>{b.invoice_reference}<small>{b.vehicle_no_display} · {b.invoice_date} · {candidates.includes(b) ? 'Outstanding' : !cashierAccessible(b) ? 'Awaiting TL approval' : 'Not eligible for collection'}</small></label><strong>{candidates.includes(b) ? money(amountFor(b)) : billAmount(b)}</strong><button type="button" onClick={() => onOpenBill(b.id)}>Open bill</button></div>)}</section></>}
    <div className="sd-settlement-lines">{lines.map((line, index) => { const referenceLabel = paymentReferenceLabel(line.method); return <div className="sd-settlement-fields sd-settlement-line" key={index}>
      <label>{lines.length > 1 ? `Payment ${index + 1} amount (₹)` : 'Amount received now (₹)'}<input type="number" min="0.01" max={total / 100} step="0.01" value={line.amount === '' && lines.length === 1 ? String(total / 100) : line.amount} disabled={busy} onChange={e => updateLine(index, { amount: e.target.value })}/></label>
      <label>Mode of payment<select required disabled={busy} value={line.method} onChange={e => updateLine(index, { method: e.target.value, reference: '' })}><option value="">Select payment method</option>{(payer === 'insurer' ? insurerPaymentMethods : paymentMethods).map(m => <option key={m}>{m}</option>)}</select></label>
      {line.method === 'Other' && <label>Specify other payment method<input required maxLength={100} value={line.otherMethod} disabled={busy} onChange={e => updateLine(index, { otherMethod: e.target.value })}/></label>}
      {referenceLabel && <label>{referenceLabel} (required)<input required maxLength={100} disabled={busy} value={line.reference} onChange={e => updateLine(index, { reference: e.target.value })}/>{line.method === 'Card' && <small>The approval or transaction number printed on the slip. Never enter the customer&rsquo;s card number.</small>}</label>}
      {lines.length > 1 && <button type="button" disabled={busy} onClick={() => setLines(v => v.filter((_, i) => i !== index))}>Remove this payment</button>}
    </div>; })}</div>
    <button type="button" disabled={busy} onClick={() => setLines(v => [...v, { ...emptyLine }])}>Split across another payment method</button>
    <p>Receipts update the outstanding balance. Approved release limits remain unchanged.</p>{(error || resolveError) && <p role="alert" className="sd-warning">{error || (lines.some(l => l.method) ? resolveError : '')}</p>}<button className="sd-primary" disabled={busy || !canSubmit}>{paysInFull ? 'Mark selected bills as paid' : 'Record payment'} · {money(linesTotal)}</button>
  </form></section>;
  return compact ? <details className="sd-disclosure" key={bill.id}><summary>Record payment</summary>{content}</details> : content;
}

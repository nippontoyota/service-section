"use client";
import { useRef, useState } from 'react';
import { balance, canApprove, collected, customerKey, indiaDate, isCancelled, isUploaderRole, money, reviewsRequests, type DeskBill, type Snapshot, type Staff } from '@/lib/desk';
import { approvalState, arrangementApproved, byReceipt, creditByPerson, type CreditPerson, groupCreditCases, responsibleId, settlementFullyPaid, type ApprovalEntry } from '@/lib/approval';
import { employeeKey, employeeProblem, findDemoEmployee, looksLikeLogin, type Employee } from '@/lib/employees';
import { payerBalance, recordablePayers, rupees, vehicleKey, type SettlementDetails } from '@/lib/settlement';

type Submit = (body: { action: string; [key: string]: unknown }) => Promise<boolean | undefined>;
const dateTime = (value: string) => new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
export function ApprovalPanel({ bill, snapshot, actor, busy, onSubmit, demo = false, initialKind, formOnly = false, onSaved, onViewBill }: { bill: DeskBill; snapshot: Snapshot; actor: Staff; busy: boolean; onSubmit: Submit; demo?: boolean; initialKind?: 'insurance' | 'credit'; formOnly?: boolean; onSaved?: () => void; onViewBill?: (bill: DeskBill) => void }) {
  const s = bill.settlement, state = s ? approvalState(s) : undefined;
  const reviewer = reviewsRequests(actor);
  const kind = initialKind || s?.kind || bill.payment_route || 'ordinary';
  // Extended warranty claims are billed to the manufacturer (Toyota/Assurant),
  // not the customer, so they need the insurance route with no customer share
  // by default — unlike a genuine insurer claim, which usually has an excess.
  const isWarrantyClaim = Boolean(bill.field_confidence?.document?.billType?.startsWith('Extended warranty'));
  const [details, setDetails] = useState<SettlementDetails>({
    responsibleStaffId: actor.id, responsibleStaff: actor.full_name,
    contactPerson: kind === 'insurance' ? '' : bill.customer_name, contactNumber: kind === 'insurance' ? '' : bill.customer_phone || bill.field_confidence?.document?.customerPhone || '',
    insurer: isWarrantyClaim || /insur|assurance/i.test(bill.field_confidence?.document?.billedTo || '') ? bill.field_confidence?.document?.billedTo : '',
    dueDate: indiaDate(),
    ...s?.details,
  });
  const related = snapshot.bills.filter(b => s && !s.revoked ? b.settlement?.id === s.id : b.uploaded_by === actor.id && !isCancelled(b) && b.amount_paise !== null && !b.gate_completed && (!b.settlement || b.settlement.revoked) && (!collected(b, snapshot.payments) || b.settlement?.revoked) && customerKey(b) === customerKey(bill) && (b.id === bill.id || (vehicleKey(bill.vehicle_no_display) && vehicleKey(b.vehicle_no_display) === vehicleKey(bill.vehicle_no_display))));
  // Default to every related bill for the same customer/vehicle, not just the one clicked --
  // advisors forgetting to repeat the credit/insurance choice across sibling bills caused a
  // real production mistake; the checkbox list below is the override for a bill that really
  // should be handled separately (e.g. paid in cash).
  const [selected, setSelected] = useState<string[]>(related.map(b => b.id));
  const savedAmounts = Object.fromEntries((s?.proposal || []).map(e => [e.billId, String((s?.kind === 'insurance' ? (related.find(b => b.id === e.billId)?.amount_paise || 0) - (e.insurerPaise || 0) : e.creditPaise || 0) / 100)]));
  const [amounts, setAmounts] = useState<Record<string, string>>(savedAmounts);
  const [editingTerms, setEditingTerms] = useState(false), [rejecting, setRejecting] = useState(false);
  const amountFor = (b: DeskBill) => amounts[b.id] ?? String((kind === 'insurance' ? (isWarrantyClaim ? 0 : Math.min(200000, b.amount_paise || 0)) : balance(b, snapshot.payments) || 0) / 100);
  // Liability Letter mode is a pure data-entry calculator: it only ever writes into the
  // existing `amounts`/"Customer pays" state above, never a separate field — the underlying
  // insurerPaise = total - customerPays math and defaults are unchanged, confirmed with the branch.
  // Whether the ID is on the company list is only a preview here; the server decides again on saving.
  const [employeeCheck, setEmployeeCheck] = useState<'' | 'checking' | 'failed'>('');
  const lookup = useRef<{ timer?: ReturnType<typeof setTimeout>; id: string }>({ id: '' });
  const typedEmployee = employeeKey(details.employeeId);
  const askEmployeeName = Boolean(typedEmployee) && !details.employeeListed && employeeCheck !== 'checking' && !looksLikeLogin(typedEmployee);
  function changeEmployee(value: string) {
    const id = employeeKey(value);
    if (id === typedEmployee) return change('employeeId', value);
    clearTimeout(lookup.current.timer); lookup.current.id = id;
    setDetails(d => ({ ...d, employeeId: value, employeeName: '', employeeDepartment: '', employeeBranch: '', employeeListed: false }));
    setEmployeeCheck(id ? 'checking' : '');
    if (id) lookup.current.timer = setTimeout(async () => {
      let found: Employee | null = null, failed = false;
      try {
        if (demo) found = findDemoEmployee(id);
        else {
          const response = await fetch('/api/desk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'find_employee', employeeId: id }) });
          if (!response.ok) throw new Error();
          found = (await response.json()).employee;
        }
      } catch { failed = true; }
      if (lookup.current.id !== id) return;
      setEmployeeCheck(failed ? 'failed' : '');
      if (found) setDetails(d => ({ ...d, employeeName: found.name, employeeDepartment: found.department, employeeBranch: found.branch, employeeListed: true }));
    }, 400);
  }
  const [liabilityMode, setLiabilityMode] = useState<Record<string, boolean>>({});
  const [approvedAmount, setApprovedAmount] = useState<Record<string, string>>({});
  const liabilityNote = (b: DeskBill, approvedPaise: number) => `insurer approved ${money(approvedPaise)} of ${money(b.amount_paise)} (difference ${money(Math.max(0, (b.amount_paise || 0) - approvedPaise))}).`;
  const withLiabilityNote = (remarks: string, b: DeskBill, note: string | null) => {
    const marker = `Liability Letter (${b.invoice_reference || b.id}):`;
    const lines = remarks.split('\n').filter(line => !line.trim().startsWith(marker));
    if (note) lines.push(`${marker} ${note}`);
    return lines.join('\n').trim();
  };
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [followup, setFollowup] = useState({ contact: s?.details.contactPerson || '', note: '', promisedDate: '', nextDate: '' });
  const request = useRef({ fingerprint: '', id: '' });
  const editable = isUploaderRole(actor.role) ? !s || ['draft', 'returned', 'revoked'].includes(state!) : reviewer && canApprove(actor) && state === 'pending' && editingTerms;
  const change = (key: keyof SettlementDetails, value: string) => setDetails(d => ({ ...d, [key]: value }));
  async function send(action: string) {
    setError('');
    try {
      const editing = ['save_request', 'approve_request'].includes(action);
      if (editing && kind === 'credit') {
        if (employeeCheck === 'checking') throw new Error('Checking the employee ID. Try again in a moment.');
        const problem = employeeProblem(details);
        if (problem) throw new Error(problem + (reviewer && !editingTerms ? '. Choose Edit to add it, or reject the request.' : '.'));
      }
      const entries: ApprovalEntry[] = editing ? related.filter(b => selected.includes(b.id)).map(b => {
        const amount = rupees(amountFor(b));
        if (amount > (b.amount_paise || 0)) throw new Error('Requested amount must fit invoice total');
        return { billId: b.id, [kind === 'insurance' ? 'insurerPaise' : 'creditPaise']: kind === 'insurance' ? (b.amount_paise || 0) - amount : amount };
      }) : [];
      const body = { action, target: bill.id, settlementId: s && !s.revoked ? s.id : undefined, revision: s && !s.revoked ? s.revision : undefined, kind, entries, details, reason, followup };
      const fingerprint = JSON.stringify(body);
      if (request.current.fingerprint !== fingerprint) request.current = { fingerprint, id: crypto.randomUUID() };
      if (await onSubmit({ ...body, requestId: request.current.id })) { request.current = { fingerprint: '', id: '' }; setFollowup(f => ({ ...f, note: '' })); if (action === 'save_request' || action === 'submit_request') onSaved?.(); }
    } catch (e) { setError((e as Error).message); }
  }
  if (kind === 'ordinary' || (!s && !isUploaderRole(actor.role))) return null;
  return <section className={"sd-approval-sheet" + (formOnly ? " sd-approval-form-only" : "")}>
    <header className="sd-section-heading"><div><span className="sd-eyebrow">{s ? `REQUEST ${String(s.number).padStart(5, '0')}` : 'PAYMENT ROUTE'}</span><h3>{kind === 'insurance' ? 'Insurance approval' : 'Credit form – service'}</h3></div>{s && <span className="sd-status">{state?.replaceAll('_', ' ')}</span>}</header>
    {s?.approved_name && <div className={'sd-verified-stamp' + (s.revoked ? ' is-revoked' : '')}><strong>{s.revoked ? 'APPROVAL REVOKED' : 'VERIFIED'}</strong><span>Signed by {s.approved_name}</span><small>{s.approved_title || 'Team Leader'} · {dateTime(s.approved_at!)} · Request {String(s.number).padStart(5, '0')}</small></div>}
    {state === 'legacy_approved' && <p className="sd-muted">Legacy approval retained. No Team Leader signature was recorded.</p>}
    {state === 'pending' && !reviewer && <p className="sd-alert">Waiting for approval. Cashier collection and release are blocked.</p>}
    {state === 'returned' && <p className="sd-warning">Returned: {s?.return_reason}</p>}
    {!snapshot.staff.some(p => p.role === 'team_leader' && p.active && !p.must_change_password) && isUploaderRole(actor.role) && <p className="sd-warning">The administrator must set up an active Team Leader. Requests will remain pending until then.</p>}
    <dl className={"sd-form-details" + (reviewer ? ' sd-print-only' : '')}><div><dt>Customer / ID</dt><dd>{bill.customer_name} · {bill.customer_reference || '—'}</dd></div><div><dt>Customer contact</dt><dd>{bill.customer_phone || bill.field_confidence?.document?.customerPhone || "Not recorded"}</dd></div><div><dt>Vehicle / VIN</dt><dd>{bill.vehicle_no_display} · {bill.vin || '—'}</dd></div><div><dt>Submitted by</dt><dd>{s?.advisor_name || snapshot.staff.find(p => p.id === bill.uploaded_by)?.full_name || actor.full_name}</dd></div><div><dt>Prepared</dt><dd>{s ? dateTime(s.created_at) : indiaDate()}</dd></div></dl>
    {editable ? <form onSubmit={e => { e.preventDefault(); void send(reviewer ? 'approve_request' : 'save_request'); }}>
      <>
        <p>{reviewer ? 'Review and correct the terms below. Your approval records the final version.' : 'Save this form before submitting the upload. Amounts shown here are requests, not money received.'}</p>
        <div className="sd-settlement-fields">
          {kind === 'insurance' && <label>Insurer<input maxLength={200} value={details.insurer || ''} disabled={busy} onChange={e => change('insurer', e.target.value)}/></label>}
          <label>{kind === 'insurance' ? 'Insurer contact person' : 'Customer contact person'}<input maxLength={200} value={details.contactPerson || ''} disabled={busy} onChange={e => change('contactPerson', e.target.value)}/></label>
          <label>Contact number<input type="tel" maxLength={40} value={details.contactNumber || ''} disabled={busy} onChange={e => change('contactNumber', e.target.value)} placeholder="Required before submission"/></label>
          {kind === 'credit' && <div className="sd-employee">
            <label>Nippon employee ID of the person responsible for the money<input required maxLength={20} autoComplete="off" autoCapitalize="characters" spellCheck={false} value={details.employeeId || ''} disabled={busy} onChange={e => changeEmployee(e.target.value)} placeholder="Short ID, for example 1234 or IMR12"/></label>
            <div aria-live="polite">
              {employeeCheck === 'checking' && <small>Checking the employee list…</small>}
              {details.employeeListed && <p className="sd-employee-found"><strong>{details.employeeName}</strong><small>{[details.employeeDepartment, details.employeeBranch].filter(Boolean).join(' · ')}</small></p>}
              {employeeCheck !== 'checking' && !details.employeeListed && looksLikeLogin(typedEmployee) && <small className="sd-warning">That looks like a BillDesk login number. Enter the short Nippon employee ID instead.</small>}
              {askEmployeeName && <small className="sd-warning">{employeeCheck === 'failed' ? 'The employee list could not be checked. Enter the name as well.' : 'Not in employee list. Check the ID, or enter the name and the Team Leader will verify it.'}</small>}
            </div>
            {askEmployeeName && <label>Full name of this employee<input required maxLength={100} value={details.employeeName || ''} disabled={busy} onChange={e => change('employeeName', e.target.value)}/></label>}
          </div>}
          <label>Advisor following up<select value={details.responsibleStaffId || ''} disabled={busy} onChange={e => change('responsibleStaffId', e.target.value)}><option value="">Select staff</option>{snapshot.staff.filter(p => p.active && isUploaderRole(p.role)).map(p => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></label>
          <label>{kind === 'insurance' ? 'Expected insurer payment date' : 'Credit due date'}<input type="date" min={indiaDate()} value={details.dueDate || ''} disabled={busy} onChange={e => change('dueDate', e.target.value)}/></label>
        </div>
        <div className="sd-allocations">{related.map(b => <div className="sd-approval-invoice" key={b.id}><label><input type="checkbox" checked={selected.includes(b.id)} disabled={busy || Boolean(s && !s.revoked && !isUploaderRole(actor.role))} onChange={e => setSelected(v => e.target.checked ? [...v, b.id] : v.filter(id => id !== b.id))}/>{b.invoice_reference} · {money(b.amount_paise)}<small>{b.invoice_date} · Job {b.job_card_reference || '—'} · {b.vehicle_no_display}</small></label>
          <label>{kind === 'insurance' ? 'Customer pays (₹)' : 'Requested credit (₹)'}<input type="number" min="0" step="0.01" max={(b.amount_paise || 0) / 100} disabled={busy || !selected.includes(b.id)} value={amountFor(b)} onChange={e => setAmounts(v => ({ ...v, [b.id]: e.target.value }))}/></label>
          <small>{kind === 'insurance' ? 'Insurer pays' : 'Required at cashier'}: {money(Math.max(0, (kind === 'insurance' ? b.amount_paise || 0 : balance(b, snapshot.payments) || 0) - Math.round(Number(amountFor(b)) * 100)))}</small>
          {kind === 'insurance' && <label className="sd-liability-toggle"><input type="checkbox" disabled={busy || !selected.includes(b.id)} checked={Boolean(liabilityMode[b.id])} onChange={e => {
            const checked = e.target.checked;
            setLiabilityMode(v => ({ ...v, [b.id]: checked }));
            if (!checked) { setApprovedAmount(v => ({ ...v, [b.id]: '' })); setDetails(d => ({ ...d, remarks: withLiabilityNote(d.remarks || '', b, null) })); }
          }}/> Liability letter received?</label>}
          {kind === 'insurance' && liabilityMode[b.id] && <div className="sd-liability-fields">
            <label>Total bill amount (₹)<input type="number" value={(b.amount_paise || 0) / 100} disabled readOnly/></label>
            <label>Insurance approved amount (₹)<input type="number" min="0" step="0.01" max={(b.amount_paise || 0) / 100} disabled={busy} value={approvedAmount[b.id] ?? ''} onChange={e => {
              const value = e.target.value;
              setApprovedAmount(v => ({ ...v, [b.id]: value }));
              const approved = rupees(value || '0');
              setAmounts(v => ({ ...v, [b.id]: String(Math.max(0, (b.amount_paise || 0) - approved) / 100) }));
              setDetails(d => ({ ...d, remarks: withLiabilityNote(d.remarks || '', b, value ? liabilityNote(b, approved) : null) }));
            }}/></label>
            <small>Difference amount: {money(Math.max(0, (b.amount_paise || 0) - rupees(approvedAmount[b.id] || '0')))}</small>
          </div>}
        </div>)}</div>
        {isUploaderRole(actor.role) && s && !s.revoked && selected.length < related.length && <p className="sd-warning">Saving takes the unticked bill{related.length - selected.length === 1 ? '' : 's'} off this request. A bill you already submitted then becomes an ordinary cash bill.</p>}
        <label>Reason / remarks<textarea maxLength={1000} value={details.remarks || ''} disabled={busy} onChange={e => change('remarks', e.target.value)}/></label>
      </>
      <button className="sd-primary sd-no-print" disabled={busy || !selected.length}>{reviewer ? 'Approve final terms' : 'Save request draft'}</button>
    </form> : s && <>
      {s.details.employeeId && <div className="sd-employee-summary"><span>Responsible for the money</span><strong>{s.details.employeeName}</strong><small>Employee ID {s.details.employeeId}{[s.details.employeeDepartment, s.details.employeeBranch].filter(Boolean).map(v => ' · ' + v).join('')}</small>{!s.details.employeeListed && <p className="sd-warning">Not in employee list, please check</p>}</div>}
      <dl className="sd-form-details">{[['Insurer', s.details.insurer], ['Contact person', s.details.contactPerson], ['Contact number', s.details.contactNumber], ['Advisor following up', s.details.responsibleStaff], ['Due date', s.details.dueDate], ['Remarks', s.details.remarks]].filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      <div className="sd-request-amounts">{related.map(b => <article key={b.id}><div><strong>{b.invoice_reference}</strong><small>{b.job_card_reference || '—'} · {b.invoice_date}</small></div><div><small>Bill total</small><strong>{money(b.amount_paise)}</strong></div><div><small>{s.kind === 'insurance' ? 'Customer pays' : 'Credit allowed'}</small><strong>{money(s.kind === 'insurance' ? (b.amount_paise || 0) - (s.proposal?.find(e => e.billId === b.id)?.insurerPaise ?? (b.amount_paise || 0) - (b.customer_share_paise || 0)) : s.proposal?.find(e => e.billId === b.id)?.creditPaise ?? b.credit_limit_paise ?? 0)}</strong></div>{related.length > 1 && onViewBill && <button aria-label={`View bill ${b.invoice_reference}`} onClick={() => onViewBill(b)}>View bill</button>}</article>)}</div>
    </>}
    {isUploaderRole(actor.role) && s && ['draft', 'returned'].includes(state!) && related.every(b => b.uploads?.confirmed_at) && <button disabled={busy} className="sd-primary sd-no-print" onClick={() => void send('submit_request')}>Submit saved draft to TL</button>}
    {reviewer && !canApprove(actor) && state === 'pending' && <p className="sd-muted sd-no-print">You have oversight access only -- this branch&apos;s other Team Leader account approves requests.</p>}
    {reviewer && canApprove(actor) && state === 'pending' && <div className="sd-no-print">
      <div className="sd-actions">{editingTerms ? <button disabled={busy} onClick={() => { setDetails({ ...s?.details }); setAmounts(savedAmounts); setLiabilityMode({}); setApprovedAmount({}); setEditingTerms(false); }}>Cancel edit</button> : <><button className="sd-primary" disabled={busy || rejecting} onClick={() => void send('approve_request')}>Approve</button><button disabled={busy} onClick={() => { setEditingTerms(true); setRejecting(false); }}>Edit</button></>}<button disabled={busy} onClick={() => setRejecting(v => !v)}>{rejecting ? 'Cancel rejection' : 'Reject'}</button></div>
      {rejecting && <div className="sd-rejection"><label>Rejection reason<textarea maxLength={1000} disabled={busy} value={reason} onChange={e => setReason(e.target.value)}/></label><small>This sends the request back to the advisor for correction.</small><button disabled={busy || !reason.trim()} onClick={() => void send('return_request')}>Reject and return</button></div>}
    </div>}
    {actor.role === 'cashier' && state === 'approved' && !s?.acknowledged_at && <button className="sd-primary sd-no-print" disabled={busy} onClick={() => void send('acknowledge_request')}>Accept TL-approved terms</button>}
    {s && !formOnly && arrangementApproved(s) && !s.revoked && (s.receipt_number
      ? <p className="sd-verified-stamp"><strong>RECEIPT ISSUED</strong><span>No. {String(s.receipt_number).padStart(5, '0')}</span><small>{dateTime(s.receipt_issued_at!)}</small></p>
      : reviewer && canApprove(actor) && settlementFullyPaid(related, snapshot.payments) && <button className="sd-primary sd-no-print" disabled={busy} onClick={() => void send('issue_receipt')}>Confirm paid &amp; issue receipt</button>)}
    {s && !formOnly && <div className="sd-actions sd-no-print"><button onClick={() => window.print()}>Print form</button>{s.kind === 'insurance' && s.approved_name && !demo && <a className="sd-secondary" target="_blank" rel="noreferrer" href={`/api/bills/${bill.id}/approved-pdf`}>View stamped insurer bill PDF</a>}{actor.role === 'super_admin' && !s.revoked && <button className="sd-danger" disabled={busy} onClick={() => { const reason = window.prompt('Reason for revoking this approval'); if (reason?.trim()) void onSubmit({ action: 'revoke_settlement', requestId: crypto.randomUUID(), settlementId: s.id, entries: [], payer: 'customer', details: { remarks: reason } }); }}>Revoke approval</button>}</div>}
    {s && !formOnly && arrangementApproved(s) && <section className="sd-followups"><h4>Payment follow-up</h4><p>{s.kind === 'insurance' ? 'Insurer' : 'Customer'} outstanding: <strong>{money(related.reduce((sum, b) => sum + (payerBalance(b, snapshot.payments, s.kind === 'insurance' ? 'insurer' : 'customer') || 0), 0))}</strong></p>
      {(s.followups || []).map(f => <article className="sd-audit-row" key={f.id}><div><strong>{f.contact} · {f.actorName}</strong><p>{f.note}</p><small>{dateTime(f.createdAt)}{f.promisedDate && ` · Promised ${f.promisedDate}`}{f.nextDate && ` · Next follow-up ${f.nextDate}`}</small></div></article>)}
      {reviewer && canApprove(actor) && arrangementApproved(s) && <form className="sd-no-print" onSubmit={e => { e.preventDefault(); void send('add_followup'); }}><div className="sd-settlement-fields"><label>Person contacted<input required maxLength={200} disabled={busy} value={followup.contact} onChange={e => setFollowup(f => ({ ...f, contact: e.target.value }))}/></label><label>Promised payment date<input type="date" disabled={busy} value={followup.promisedDate} onChange={e => setFollowup(f => ({ ...f, promisedDate: e.target.value }))}/></label><label>Next follow-up<input type="date" disabled={busy} value={followup.nextDate} onChange={e => setFollowup(f => ({ ...f, nextDate: e.target.value }))}/></label></div><label>Follow-up note<textarea required maxLength={1000} disabled={busy} value={followup.note} onChange={e => setFollowup(f => ({ ...f, note: e.target.value }))}/></label><button disabled={busy}>Add follow-up</button></form>}
    </section>}
    {error && <p role="alert" className="sd-warning">{error}</p>}
  </section>;
}

export function PaymentRoutePicker({ bill, busy, onChoose }: { bill: DeskBill; busy: boolean; onChoose: (route: 'ordinary' | 'insurance' | 'credit') => void }) {
  const activeRequest = bill.settlement && !bill.settlement.revoked;
  const route = activeRequest ? bill.settlement!.kind : bill.payment_route || '';
  const isWarrantyClaim = Boolean(bill.field_confidence?.document?.billType?.startsWith('Extended warranty'));
  return <div className="sd-payment-route-picker">
    <label><span>Payment type</span><select aria-label={`Payment type for ${bill.invoice_reference || 'bill'}`} disabled={busy} value={route} onChange={e => { if (e.target.value) onChoose(e.target.value as 'ordinary' | 'insurance' | 'credit'); }}>
      <option value="" disabled>Choose payment route</option>
      <option value="ordinary" disabled={Boolean(activeRequest || bill.uploads?.confirmed_at)}>Cash / full payment</option>
      <option value="insurance" disabled={Boolean(activeRequest && route !== 'insurance')}>Insurer</option>
      <option value="credit" disabled={Boolean(activeRequest && route !== 'credit')}>Credit form – service</option>
    </select></label>
    {isWarrantyClaim && !route && <small className="sd-warning">Billed to {bill.field_confidence?.document?.billedTo} — this reads as an extended warranty claim. Choose <strong>Insurer</strong>, not Cash, unless the customer genuinely owes this.</small>}
    {activeRequest && <button className="sd-secondary" type="button" disabled={busy} onClick={() => onChoose(bill.settlement!.kind)}>Open {route === 'insurance' ? 'insurer' : 'credit'} form</button>}
    {route === 'ordinary' && <small>Saved · cashier collects payment</small>}
  </div>;
}

// Who answers for unpaid credit, largest first, with a choice to look at one person.
export function CreditPeople({ people, chosen, note, onChoose }: { people: CreditPerson[]; chosen?: CreditPerson; note: string; onChoose: (id: string | null) => void }) {
  const [all, setAll] = useState(false);
  // Credit with no employee ID always shows, however long the list is.
  const named = people.filter(p => p.id), shown = chosen ? [chosen] : all ? people : people.filter(p => !p.id || named.indexOf(p) < 5);
  return <section className="sd-credit-people" aria-label="Credit by person"><header><h3>Credit by person</h3>{chosen ? <button onClick={() => onChoose(null)}>Show everyone</button> : <small>{note}</small>}</header>
    <ul>{shown.map(p => <li key={p.id}><button aria-pressed={Boolean(chosen)} onClick={() => onChoose(chosen ? null : p.id)}>
      <span><strong>{p.name}</strong><small>{[p.id && 'ID ' + p.id, p.place, !p.listed && 'not in employee list'].filter(Boolean).join(' · ')}</small></span>
      <span><strong>{money(p.outstanding)}</strong><small>{p.requests} request{p.requests === 1 ? '' : 's'}{p.overdue > 0 && <span className="sd-overdue">{money(p.overdue)} overdue</span>}</small></span>
    </button></li>)}</ul>
    {!chosen && named.length > 5 && <button className="sd-plain" aria-expanded={all} onClick={() => setAll(v => !v)}>{all ? 'Show fewer' : `Show all ${named.length} people`}</button>}
  </section>;
}

export function TeamLeaderWorkspace({ snapshot, actor, onSelect, onPay, onViewBill }: { snapshot: Snapshot; actor: Staff; onSelect: (id: string) => void; onPay: (id: string) => void; onViewBill: (bill: DeskBill) => void }) {
  const [tab, setTab] = useState('pending'), [kind, setKind] = useState(''), [advisor, setAdvisor] = useState(''), [query, setQuery] = useState(''), [due, setDue] = useState('');
  // The employee ID being filtered on; '' is credit with no ID recorded, null is everyone.
  const [person, setPerson] = useState<string | null>(null);
  const cases = [...new Map(snapshot.bills.filter(b => b.settlement).map(b => [b.settlement!.id, b])).values()];
  const billsFor = (b: DeskBill) => snapshot.bills.filter(x => x.settlement?.id === b.settlement!.id);
  const outstanding = (b: DeskBill) => billsFor(b).reduce((sum, x) => sum + (balance(x, snapshot.payments) || 0), 0);
  const isIn = (b: DeskBill, view: string) => view === 'pending' || view === 'returned' ? approvalState(b.settlement!) === view : view === 'settled' ? arrangementApproved(b.settlement) && outstanding(b) === 0 : view === 'overdue' ? arrangementApproved(b.settlement) && outstanding(b) > 0 && Boolean(b.settlement!.details.dueDate && b.settlement!.details.dueDate < indiaDate()) : arrangementApproved(b.settlement) && outstanding(b) > 0;
  const matching = cases.filter(b => isIn(b, tab) && (!kind || b.settlement!.kind === kind) && (!advisor || b.settlement!.details.responsibleStaffId === advisor || (!b.settlement!.details.responsibleStaffId && b.uploaded_by === advisor)) && (!due || (b.settlement!.details.dueDate || '9999') <= due) && billsFor(b).some(x => [x.customer_name, x.vehicle_no_display, x.invoice_reference, x.customer_reference, b.settlement!.details.insurer].some(v => v?.toLowerCase().includes(query.toLowerCase()))));
  const byPerson = tab === 'outstanding' || tab === 'overdue', totals = (from: DeskBill[]) => creditByPerson(from, outstanding, b => isIn(b, 'overdue'));
  const people = byPerson ? totals(matching) : [];
  // A chosen person with nothing in this view stays chosen and shows zero, rather than everyone's credit.
  const known = byPerson && person !== null ? totals(cases).find(p => p.id === person) : undefined;
  const chosen = known && (people.find(p => p.id === person) ?? { ...known, requests: 0, outstanding: 0, overdue: 0 });
  const rows = chosen ? matching.filter(b => b.settlement!.kind === 'credit' && responsibleId(b) === chosen.id) : matching;
  const responsible = (b: DeskBill) => { const d = b.settlement!.details; return b.settlement!.kind === 'credit' && responsibleId(b) && <small>Responsible: {d.employeeName || 'name not recorded'} · ID {d.employeeId}</small>; };
  // Grouping keeps this order, so a customer's card sits where its first request does.
  if (tab === 'settled') rows.sort(byReceipt);
  const noReceipt = tab === 'settled' ? rows.filter(b => !b.settlement!.receipt_number).length : 0;
  const number = (value: number) => String(value).padStart(5, '0');
  const dueDate = (b: DeskBill, label = 'Due') => { const date = b.settlement!.details.dueDate; return <small>{label} {date || 'not set'}{isIn(b, 'overdue') && <span className="sd-overdue">Overdue</span>}</small>; };
  const followUp = (b: DeskBill) => { const next = b.settlement!.followups?.at(-1)?.nextDate; return next && <small>Follow-up {next}</small>; };
  const payable = (b: DeskBill) => billsFor(b).find(x => recordablePayers(x, snapshot.payments, actor).length);
  const buttons = (b: DeskBill) => <div className="sd-actions">{payable(b) && <button className="sd-secondary" onClick={() => onPay(payable(b)!.id)}>Mark as paid</button>}<button onClick={() => onViewBill(b)}>View bill</button><button className="sd-secondary" onClick={() => onSelect(b.id)}>Open</button></div>;
  const heading = (b: DeskBill) => { const s = b.settlement!; return <><button className="sd-invoice" onClick={() => onSelect(b.id)}>{s.kind === 'credit' ? 'Credit' : 'Insurance'} · {number(s.number)}</button>{s.receipt_number ? <small>Receipt {number(s.receipt_number)}</small> : isIn(b, 'settled') && <small><span className="sd-overdue sd-no-receipt">No receipt yet</span></small>}</>; };
  // What else this customer has open, so a card never looks like the whole amount when it is not.
  const notShown = (shown: DeskBill[]) => {
    if (shown[0].settlement!.kind !== 'credit') return null;
    const ids = new Set(shown.map(b => b.settlement!.id)), all = groupCreditCases(cases.filter(b => b.settlement!.kind === 'credit')).find(g => g.some(b => ids.has(b.settlement!.id)))!;
    const others = all.filter(b => !ids.has(b.settlement!.id) && ['pending', 'returned', 'outstanding'].some(view => isIn(b, view)));
    if (!others.length) return null;
    const count = (label: string, match: (b: DeskBill) => boolean) => { const n = others.filter(match).length; return n ? n + ' ' + label : ''; };
    const parts = [count('waiting for approval', b => isIn(b, 'pending')), count('returned to the advisor', b => isIn(b, 'returned')), count('overdue', b => isIn(b, 'overdue')), count('approved, not overdue yet', b => isIn(b, 'outstanding') && !isIn(b, 'overdue'))].filter(Boolean);
    return <p className="sd-muted sd-tl-more">This customer&apos;s other credit requests: {parts.join(', ')}.</p>;
  };
  return <section className="sd-panel sd-tl-workspace"><h2>Approvals and payment follow-up</h2><div className="sd-tl-tabs" role="group" aria-label="Request views">{[['pending', 'Pending approval'], ['returned', 'Returned'], ['outstanding', 'Outstanding'], ['overdue', 'Overdue'], ['settled', 'Settled']].map(([value, label]) => <button key={value} aria-pressed={tab === value} onClick={() => setTab(value)}>{label}<strong>{cases.filter(b => isIn(b, value)).length}</strong></button>)}</div>
    <label className="sd-tl-search">Search<input value={query} onChange={e => setQuery(e.target.value)} placeholder="Customer, vehicle, invoice or insurer"/></label><details className="sd-disclosure"><summary>Filters</summary><div className="sd-filters"><label>Type<select value={kind} onChange={e => setKind(e.target.value)}><option value="">All types</option><option value="insurance">Insurance</option><option value="credit">Credit</option></select></label><label>Advisor following up<select value={advisor} onChange={e => setAdvisor(e.target.value)}><option value="">All staff</option>{snapshot.staff.filter(p => isUploaderRole(p.role)).map(p => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></label><label>Due by<input type="date" value={due} onChange={e => setDue(e.target.value)}/></label></div></details>
    {noReceipt > 0 && <p className="sd-tl-receipts" role="status">{noReceipt === 1 ? '1 paid request needs a receipt' : noReceipt + ' paid requests need a receipt'}</p>}
    {(chosen || people.length > 0) && <CreditPeople people={people} chosen={chosen} note="Unpaid credit in this view. Choose a person to see their requests." onChoose={setPerson}/>}
    <div className="sd-tl-cases">{groupCreditCases(rows).map(group => { const b = group[0], s = b.settlement!;
      if (group.length === 1) return <article className="sd-tl-case" key={s.id}>
        <div className="sd-tl-case-main">{heading(b)}<h3>{b.customer_name}</h3><p>{b.vehicle_no_display} · {s.details.responsibleStaff || s.advisor_name}</p><small>{billsFor(b).map(x => x.invoice_reference).join(', ')}</small>{responsible(b)}</div>
        <div className="sd-tl-case-status"><strong>{money(outstanding(b))} outstanding</strong>{dueDate(b)}{followUp(b)}</div>
        {buttons(b)}{notShown(group)}
      </article>;
      const vehicles = [...new Set(group.flatMap(billsFor).map(x => x.vehicle_no_display).filter(Boolean))];
      const earliest = [...group].sort((x, y) => (x.settlement!.details.dueDate || '9999').localeCompare(y.settlement!.details.dueDate || '9999'))[0];
      return <article className="sd-tl-case sd-tl-customer" key={s.id} aria-label={`${b.customer_name}, ${group.length} credit requests`}>
        <div className="sd-tl-case-main"><h3>{b.customer_name}</h3><p>{vehicles.join(', ')}{vehicles.length ? ' · ' : ''}{group.length} credit requests</p></div>
        <div className="sd-tl-case-status"><strong>{money(group.reduce((sum, x) => sum + outstanding(x), 0))} outstanding</strong>{dueDate(earliest, 'Earliest due')}</div>
        <ul>{group.map(x => <li key={x.settlement!.id}>
          <div className="sd-tl-case-main">{heading(x)}<p>{x.settlement!.details.responsibleStaff || x.settlement!.advisor_name}{vehicles.length > 1 && x.vehicle_no_display ? ' · ' + x.vehicle_no_display : ''}</p><small>{billsFor(x).map(y => y.invoice_reference).join(', ')}</small>{responsible(x)}</div>
          <div className="sd-tl-case-status"><strong>{money(outstanding(x))}</strong>{dueDate(x)}{followUp(x)}</div>
          {buttons(x)}
        </li>)}</ul>{notShown(group)}
      </article>; })}</div>{!rows.length && <p className="sd-muted">No requests in this view.</p>}
  </section>;
}

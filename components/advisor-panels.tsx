"use client";
import { useState } from "react";
import { Search, X } from "lucide-react";
import { accountTypeLabels, billAmount, indiaDate, money, type Snapshot, type Staff } from "@/lib/desk";
import { myDay, plural } from "@/lib/cars";
import { creditOwed, fullPlate, historyState, type HistoryLine, type VehicleHistory } from "@/lib/vehicle-history";
import { billStateIn } from "./desk-parts";
import { longDate } from "./accounts-pages";

export function MyDay({ snapshot, me, onOpen }: { snapshot: Snapshot; me: Staff; onOpen: (id: string) => void }) {
  const today = indiaDate(snapshot.as_of), day = myDay(snapshot.bills, snapshot.payments, me, today);
  return <section className="sd-panel sd-day" aria-label="My day">
    <h2>My day<small>{longDate(today)}</small></h2>
    <dl><div><dt>Bills submitted</dt><dd>{day.bills.length}</dd></div><div><dt>Amount billed</dt><dd>{money(day.billed)}</dd></div><div><dt>Still unpaid</dt><dd>{money(day.unpaid)}</dd></div></dl>
    {day.onCredit > 0 && <p>{money(day.onCredit)} more is on approved credit or with the insurer.</p>}
    {day.earlier.count > 0 && <p>From earlier days: {plural(day.earlier.count, "bill")} unpaid, {money(day.earlier.unpaid)}.</p>}
    {day.bills.length > 0 && <details><summary>Today&apos;s bills</summary><ul className="sd-lines">{day.bills.map(b => <li key={b.id}><button onClick={() => onOpen(b.id)}><span><strong>{b.invoice_reference || "Invoice not read"}</strong><small>{b.vehicle_no_display || b.customer_name || "Customer not read"}</small></span><span><strong>{billAmount(b)}</strong><small>{billStateIn(b, snapshot)}</small></span></button></li>)}</ul></details>}
  </section>;
}

export function CustomerHistory({ onLookup, canOpen, onOpen }: { onLookup: (plate: string) => Promise<VehicleHistory>; canOpen: (id: string) => boolean; onOpen: (id: string) => void }) {
  const [plate, setPlate] = useState(""), [found, setFound] = useState<VehicleHistory | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(false);
  const clear = () => { setPlate(""); setFound(null); setError(""); };
  async function look() {
    setFound(null); setError("");
    const wanted = fullPlate(plate);
    if (!wanted) return setError("Type the full number plate, for example KL07AB1234.");
    setLoading(true);
    try { setFound(await onLookup(wanted)); } catch (e) { setError(e instanceof Error ? e.message : "Could not look this up. Please retry."); } finally { setLoading(false); }
  }
  // A credit on one of the customer's other vehicles is not among this car's bills, so it is listed by itself.
  const elsewhere = found?.credit.filter(c => !found.bills.some(b => b.id === c.id)) ?? [];
  const line = (l: HistoryLine) => {
    const body = <><span><strong>{l.reference || "Invoice not read"}</strong><small>{longDate(indiaDate(l.at))} · {accountTypeLabels[l.role]}{l.mine ? " · yours" : ""}</small></span><span><strong>{l.amount_paise === null ? "No amount" : money(l.amount_paise)}</strong><small>{historyState(l)}{l.left_paise ? ` · ${money(l.left_paise)} left` : ""}</small></span></>;
    return <li key={l.id}>{canOpen(l.id) ? <button onClick={() => onOpen(l.id)}>{body}</button> : <div>{body}</div>}</li>;
  };
  return <section className="sd-panel sd-history" aria-label="Customer history">
    <h2>Customer history</h2>
    <form onSubmit={e => { e.preventDefault(); void look(); }}>
      <label className="sd-search"><Search size={18} aria-hidden="true"/><input aria-label="Number plate" placeholder="Full number plate" autoComplete="off" autoCapitalize="characters" maxLength={20} value={plate} disabled={loading} onChange={e => setPlate(e.target.value)}/>{(plate || found) && !loading && <button type="button" className="sd-plain" aria-label="Clear number plate" onClick={clear}><X size={16}/></button>}</label>
      <button className="sd-secondary" disabled={loading}>{loading ? "Looking…" : "Look up"}</button>
    </form>
    <div role="status">{error ? <p className="sd-history-error">{error}</p> : !found ? <p>See a vehicle&apos;s past bills in your branch and any unpaid credit.</p> : !found.total ? <p>No past bills for {found.plate} in your branch.</p> : <>
      <h3>{found.plate}<small>{found.bills.find(b => b.name)?.name || "Customer not read"}</small></h3>
      {creditOwed(found) > 0 ? <p className="sd-history-owed"><strong>{money(creditOwed(found))} unpaid credit</strong> on {plural(found.credit.length, "bill")}</p> : <p>No unpaid credit.</p>}
    </>}</div>
    {elsewhere.length > 0 && <><h4>Credit on this customer&apos;s other bills</h4><ul className="sd-lines">{elsewhere.map(l => line({ ...l, reference: [l.reference, l.vehicle].filter(Boolean).join(" · ") }))}</ul></>}
    {found !== null && found.total > 0 && <><h4>{plural(found.total, "past bill")}{found.total > found.bills.length ? `, newest ${found.bills.length} shown` : ""}</h4><ul className="sd-lines">{found.bills.map(line)}</ul></>}
  </section>;
}

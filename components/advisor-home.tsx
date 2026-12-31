"use client";
import { useState } from "react";
import { Check, Search, Upload, X } from "lucide-react";
import { accountTypeLabels, billAmount, isCancelled, isUploaderRole, money, type DeskBill, type Role, type Snapshot, type Staff } from "@/lib/desk";
import { advisorCars, advisorNeeds, carFilterLabels, carMatches, groupCars, plural, type CarCard, type CarFilter, type CarStep, type Need } from "@/lib/cars";
import { payerBalance } from "@/lib/settlement";
import type { VehicleHistory } from "@/lib/vehicle-history";
import { CustomerHistory, MyDay } from "./advisor-panels";
import { billStateIn, dateTime } from "./desk-parts";

type Props = {
  snapshot: Snapshot; me: Staff; busy: boolean; loadingOlder: boolean; drafts: number; query: string; setQuery: (value: string) => void;
  onFiles: (files: File[]) => void; onUpload: () => void; onOpen: (id: string) => void; onFix: (bill: DeskBill) => void;
  onRemind: (group: string) => void; onRelease: (group: string) => void;
  onLookup?: (plate: string) => Promise<VehicleHistory>;
};
const departments: Record<string, string> = accountTypeLabels;
const page = 20, fewNeeds = 5;
const stepNote = (s: CarStep) => s.note ?? (s.state === "done" ? "Done" : s.state === "now" ? "Next" : "Later");

export function AdvisorHome(props: Props) {
  const { snapshot, me, query, setQuery, busy } = props;
  const [filter, setFilter] = useState<CarFilter>("open"), [shown, setShown] = useState(page), [allNeeds, setAllNeeds] = useState(false), [over, setOver] = useState(false);
  const roles = new Map(snapshot.staff.map(p => [p.id, p.role])), roleOf = (b: DeskBill) => roles.get(b.uploaded_by ?? "");
  const now = Date.parse(snapshot.as_of), cars = groupCars(snapshot.bills.filter(b => !b.uploaded_by || isUploaderRole(roleOf(b) ?? "service_advisor")));
  const cards = advisorCars(cars, snapshot.payments, me, now), needs = advisorNeeds(cars, snapshot, me, roleOf, departments, now), asked = snapshot.asked ?? [];
  // A search looks through every car, whichever button is pressed.
  const searching = Boolean(query.trim()), list = cards.filter(c => searching ? carMatches(c, query) : filter === "all" || c.stage === filter);
  const count = (key: CarFilter) => key === "all" ? cards.length : cards.filter(c => c.stage === key).length;
  return <div className="sd-home">
    <label className={"sd-home-upload" + (over ? " is-over" : "")} onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={e => { e.preventDefault(); setOver(false); if (!busy) props.onFiles([...e.dataTransfer.files]); }}>
      <Upload size={24} aria-hidden="true"/><span><strong>Upload {me.role === "service_advisor_bp" ? "body and paint" : me.role === "service_advisor" ? "service" : me.role === "accessories" ? "accessories" : "counter sale"} bills</strong><small>Choose PDFs or drop them here. Up to 10 at a time.</small></span>
      <input aria-label="Choose bill PDFs" type="file" accept=".pdf,application/pdf" multiple disabled={busy} onChange={e => { props.onFiles([...(e.target.files ?? [])]); e.target.value = ""; }}/>
    </label>
    {props.drafts > 0 && <button className="sd-secondary sd-home-drafts" onClick={props.onUpload}>Continue with {plural(props.drafts, "PDF")} not read yet</button>}

    <section className="sd-panel sd-needs" aria-label="Needs you">
      <h2>Needs you{needs.length + asked.length > 0 && <b>{needs.length + asked.length}</b>}</h2>
      {!needs.length && !asked.length && <p className="sd-needs-none"><Check size={18} aria-hidden="true"/>Nothing needs you</p>}
      <ul>{asked.map(a => <li key={a.id}><div><strong>{a.vehicle}: your bill is needed</strong><small>{a.by} ({departments[a.by_role] || "Another department"}) asked at {dateTime(a.at)}</small></div><div className="sd-actions"><button disabled={busy} onClick={props.onUpload}>Upload</button></div></li>)}
        {(allNeeds ? needs : needs.slice(0, fewNeeds)).map(n => <NeedRow key={n.kind + n.id} need={n} now={now} {...props}/>)}</ul>
      {needs.length > fewNeeds && <button className="sd-plain" onClick={() => setAllNeeds(v => !v)}>{allNeeds ? "Show fewer" : `Show all ${needs.length}`}</button>}
    </section>

    <div className="sd-home-pair">
      <MyDay snapshot={snapshot} me={me} onOpen={props.onOpen}/>
      {props.onLookup && <CustomerHistory onLookup={props.onLookup} canOpen={id => snapshot.bills.some(b => b.id === id)} onOpen={props.onOpen}/>}
    </div>

    <section aria-label="Your cars" className="sd-cars">
      <div className="sd-cars-head"><h2>Your {me.role === "counter_sale" ? "sales" : "cars"}</h2><label className="sd-search"><Search size={18}/><input aria-label="Search your cars" placeholder="Token, name, vehicle, VIN or invoice" value={query} onChange={e => { setQuery(e.target.value); setShown(page); }}/>{query && <button className="sd-plain" aria-label="Clear search" onClick={() => setQuery("")}><X size={16}/></button>}</label></div>
      {searching ? <p className="sd-muted" role="status">{plural(list.length, "match").replace("matchs", "matches")} in all your bills{props.loadingOlder ? ". Still loading older bills…" : ""}</p>
        : <div className="sd-tl-tabs" role="group" aria-label="Show">{(Object.keys(carFilterLabels) as CarFilter[]).map(key => <button key={key} aria-pressed={filter === key} onClick={() => { setFilter(key); setShown(page); }}>{carFilterLabels[key]}<strong>{count(key)}</strong></button>)}</div>}
      <div className="sd-car-grid">{list.slice(0, shown).map(car => <CarTile key={car.id} car={car} snapshot={snapshot} me={me} roleOf={roleOf} onOpen={props.onOpen}/>)}</div>
      {!list.length && <p className="sd-empty">{searching ? "No match. Try a different search." : filter === "open" ? "No unfinished bills." : "Nothing here yet."}</p>}
      {list.length > shown && <button className="sd-secondary" onClick={() => setShown(n => n + page)}>Show more ({list.length - shown} left)</button>}
    </section>
  </div>;
}

function NeedRow({ need, now, busy, onUpload, onFix, onOpen, onRemind, onRelease }: { need: Need; now: number } & Props) {
  // The server refuses a second reminder within 30 minutes.
  const reminded = need.group?.reminded_at, recent = Boolean(reminded) && now - Date.parse(reminded!) < 1800000;
  return <li className={need.kind === "returned" || need.kind === "blocked" ? "is-urgent" : undefined}>
    <div><strong>{need.title}</strong><small>{need.detail}{reminded ? ` Reminded at ${dateTime(reminded)}.` : ""}</small></div>
    <div className="sd-actions">
      {need.kind === "submit" && <button className="sd-primary" disabled={busy} onClick={onUpload}>Submit</button>}
      {(need.kind === "returned" || need.kind === "unsent") && <button className="sd-primary" disabled={busy} onClick={() => onFix(need.bill)}>{need.kind === "returned" ? "Fix" : "Send"}</button>}
      {need.kind === "waiting" && <><button className="sd-primary" disabled={busy || recent} onClick={() => onRemind(need.group!.id)}>{recent ? "Reminded" : "Remind"}</button><button disabled={busy} onClick={() => onRelease(need.group!.id)}>No more bills</button></>}
      {(need.kind === "unpaid" || need.kind === "blocked") && <button onClick={() => onOpen(need.bill.id)}>Open</button>}
    </div>
  </li>;
}

function CarTile({ car, snapshot, me, roleOf, onOpen }: { car: CarCard; snapshot: Snapshot; me: Staff; roleOf: (b: DeskBill) => Role | undefined; onOpen: (id: string) => void }) {
  const nameFirst = me.role === "counter_sale" || !car.plate, name = car.name || "Customer not read";
  const insured = me.role === "service_advisor_bp" ? car.bills.filter(b => !isCancelled(b) && b.settlement?.kind === "insurance" && !b.settlement.revoked && b.customer_share_paise != null && b.amount_paise !== null) : [];
  const share = insured.reduce((sum, b) => sum + b.customer_share_paise!, 0), claim = insured.reduce((sum, b) => sum + b.amount_paise!, 0) - share;
  const letter = insured.some(b => b.settlement!.details.remarks?.includes("Liability Letter ("));
  return <article className={"sd-car is-" + car.stage}>
    <header><div><h3>{nameFirst ? name : car.plate}</h3><small>{nameFirst ? car.plate || (me.role === "counter_sale" ? "No vehicle" : "Number plate not read") : name}</small></div><div className="sd-car-due">{car.due > 0 ? <><small>To collect</small><strong>{money(car.due)}</strong></> : <small>{dateTime(new Date(car.at).toISOString())}</small>}</div></header>
    {car.steps.length > 0 && <ol className="sd-car-steps">{car.steps.map(s => <li key={s.name} className={"is-" + s.state}><i aria-hidden="true">{s.state === "done" ? <Check size={13}/> : s.state === "stopped" ? <X size={13}/> : null}</i><span>{s.name}</span><small>{stepNote(s)}</small></li>)}</ol>}
    {insured.length > 0 && <dl className="sd-car-shares"><div><dt>Insurer pays</dt><dd>{money(claim)}</dd></div><div><dt>Customer pays</dt><dd>{money(share)}</dd></div>{letter && <div><dt>Liability letter</dt><dd>Received</dd></div>}</dl>}
    <ul>{car.bills.map(b => { const role = roleOf(b), left = isCancelled(b) ? 0 : Math.max(0, payerBalance(b, snapshot.payments) ?? 0); return <li key={b.id}><button onClick={() => onOpen(b.id)}><span><strong>{b.invoice_reference || "Invoice not read"}</strong><small>{role ? departments[role] : "Imported"}{b.uploaded_by === me.id ? " · yours" : ""}{b.token_number ? " · Token " + b.token_number : ""}</small></span><span><strong>{billAmount(b)}</strong><small>{!b.uploads?.confirmed_at ? "Not submitted" : billStateIn(b, snapshot)}{left > 0 && left < (b.amount_paise ?? 0) ? " · " + money(left) + " due" : ""}</small></span></button></li>; })}</ul>
  </article>;
}

"use client";
import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Download, Search } from "lucide-react";
import { accountsBills, billKind, billKindNames, chosenDays, collectionLines, dayReceipts, findPayments, linesInView, linesTotal, fromInsurers, receiptsByDay, takenByAccounts, unpaidCredit, type BillKind, type BillView, type CollectionLine, type CollectionView, type DayChoice, type ReceiptGroup } from "@/lib/accounts";
import { creditByPerson, responsibleId } from "@/lib/approval";
import { handoverNote } from "./handovers";
import { billAmount, billType, indiaDate, isCancelled, isSupportingNote, isUploaderRole, money, paymentMethods, type DeskBill, type Snapshot, type Staff } from "@/lib/desk";
import { periodNames, shiftDay } from "@/lib/head-office";
import { submittedDay } from "@/lib/settlement";
import { spreadsheet, type Sheet } from "@/lib/spreadsheet";
import { CreditPeople } from "./approval-panel";

const pageSize = 50;
type PageProps = { snapshot: Snapshot; actor: Staff; onSelect: (id: string) => void };
// True while bills finished more than a week ago are still on their way after signing in.
type MoneyProps = PageProps & { loadingOlder?: boolean };
const viewNames: Record<string, string> = { customer: "Collected from customers", insurer: "Received from insurers" };
export const time = (at: string) => new Date(at).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
export const longDate = (day: string) => new Date(day + "T00:00:00Z").toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
export const typedMethod = (method: string) => method.replace(/^Other:\s*/i, "");
export const plural = (count: number, word: string) => `${count.toLocaleString("en-IN")} ${word}${count === 1 ? "" : "s"}`;
const branchCode = (snapshot: Snapshot, actor: Staff) => snapshot.branches?.find(b => b.id === actor.branch_id)?.code ?? "";

export function download(fileName: string, sheet: Sheet) {
  const url = URL.createObjectURL(new Blob([spreadsheet(sheet)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const link = document.createElement("a");
  link.href = url; link.download = fileName.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim() + ".xlsx";
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const daysTitle = ({ from, to }: { from: string; to: string }) => from === to ? longDate(from) : longDate(from) + " – " + longDate(to);
const daysFile = ({ from, to }: { from: string; to: string }) => from === to ? from : from + " to " + to;
const quickDays = ["today", "yesterday", "week", "month"] as const;
// One day with arrows, as before, or a first and last day.
function DaysPicker({ choice, today, label, onChange }: { choice: DayChoice; today: string; label: string; onChange: (choice: DayChoice) => void }) {
  const { from, to } = chosenDays(choice, today), ranged = ["week", "month", "range"].includes(choice.kind);
  const day = (value: string) => onChange(value >= today ? { kind: "today" } : { kind: "day", from: value });
  const range = (first: string, last: string) => { if (first && last) onChange({ kind: "range", from: first > last ? last : first, to: last > today ? today : last < first ? first : last }); };
  return <div className="sd-day-picker">
    {ranged ? <><label>From<input aria-label={label + " from"} type="date" max={to} value={from} onChange={e => range(e.target.value, to)}/></label><label>To<input aria-label={label + " to"} type="date" min={from} max={today} value={to} onChange={e => range(from, e.target.value)}/></label></>
      : <><button aria-label="Previous day" onClick={() => day(shiftDay(from, -1))}><ChevronLeft size={18}/></button><input aria-label={label + " on"} type="date" max={today} value={from} onChange={e => day(e.target.value || today)}/><button aria-label="Next day" disabled={from >= today} onClick={() => day(shiftDay(from, 1))}><ChevronRight size={18}/></button></>}
    <div className="sd-quick-days" role="group" aria-label="Quick choice of days">{quickDays.map(kind => <button key={kind} aria-pressed={choice.kind === kind} onClick={() => onChange({ kind })}>{periodNames[kind]}</button>)}<button aria-pressed={choice.kind === "range"} onClick={() => onChange({ kind: "range", from, to })}>Date range</button></div>
  </div>;
}
// Payments from the last week always arrive first, so only a range that starts earlier can be short.
const incomplete = (loadingOlder: boolean | undefined, from: string, snapshot: Snapshot) => Boolean(loadingOlder) && from < (snapshot.cutoff ?? "");
const StillLoading = () => <p className="sd-found-elsewhere sd-still-loading" role="status">Older bills are still loading, so these totals are not complete yet. Excel can be downloaded once they have loaded.</p>;

export function DailyCollections({ snapshot, actor, onSelect, loadingOlder }: MoneyProps) {
  const today = indiaDate();
  const [choice, setChoice] = useState<DayChoice>({ kind: "today" }), [view, setView] = useState<CollectionView | null>(null), [query, setQuery] = useState(""), [shownRows, setShownRows] = useState(pageSize * 2);
  const all = useMemo(() => collectionLines(snapshot), [snapshot]);
  const days = chosenDays(choice, today), oneDay = days.from === days.to, short = incomplete(loadingOlder, days.from, snapshot), onDay = all.filter(l => l.day >= days.from && l.day <= days.to), searching = Boolean(query.trim());
  const here = findPayments(linesInView(onDay, view), query);
  // The bank can show money on another day, so a search with nothing here looks everywhere.
  const elsewhere = searching && !here.length ? findPayments(all, query) : [], lines = here.length ? here : elsewhere;
  const customers = linesInView(onDay, "customer"), insurers = linesInView(onDay, "insurer");
  const methods = paymentMethods.map(m => ({ key: m, rows: linesInView(onDay, m) })).filter(m => m.rows.length || view === m.key);
  const person = (id: string | null) => snapshot.staff.find(p => p.id === id)?.full_name ?? "Staff member";
  const go = (next: DayChoice) => { setChoice(next); setView(null); setShownRows(pageSize * 2); };
  const name = view ? viewNames[view] ?? view : "All payments";
  const pick = (key: CollectionView, label: string, rows: CollectionLine[], className: string) => <button key={key} className={className} aria-pressed={view === key} disabled={!rows.length && view !== key} onClick={() => setView(view === key ? null : key)}><span>{label}</span><strong>{money(linesTotal(rows))}</strong><small>{plural(rows.length, "payment")}</small></button>;
  const save = () => download(`Collections ${branchCode(snapshot, actor)} ${elsewhere.length ? "" : daysFile(days)} ${view && !elsewhere.length ? name : ""} ${searching ? "search " + query.trim().slice(0, 40) : ""}`, {
    name: elsewhere.length ? "Payments found" : oneDay ? "Collections " + days.from : "Collections",
    columns: [["Date", 12], ["Time", 11], ["Invoice", 18], ["Customer", 30], ["Vehicle", 16], ["Method", 14], ["Typed as", 18], ["Reference number", 26], ["Paid by", 12], ["Recorded by", 24], ["Amount (Rs)", 16], ["Total for this reference (Rs)", 27]].map(([title, width]) => ({ title: String(title), width: Number(width) })),
    rows: lines.map(({ payment: p, bill: b, method, insurer, together, day: on }) => [{ date: on }, time(p.recorded_at), b.invoice_reference, b.customer_name, b.vehicle_no_display, method, p.method === method ? null : typedMethod(p.method), p.transaction_id?.trim() || null, insurer ? "Insurer" : "Customer", person(p.recorded_by), { paise: p.amount_paise }, together && { paise: together.amount }]),
    total: ["Total", null, null, null, null, null, null, null, null, null, { paise: linesTotal(lines) }, null],
  });
  return <section className="sd-accounts" aria-label="Daily collections">
    <DaysPicker choice={choice} today={today} label="Payments recorded" onChange={go}/>{short && <StillLoading/>}
    <div className="sd-day-money" aria-live="polite">{pick("customer", viewNames.customer, customers, "sd-day-total")}
      {(methods.length > 0 || insurers.length > 0) && <div className="sd-day-methods" role="group" aria-label="Show one payment method">{methods.map(m => pick(m.key, m.key, m.rows, "sd-day-method"))}{insurers.length > 0 && pick("insurer", viewNames.insurer, insurers, "sd-day-method is-insurer")}</div>}
    </div>
    <section className="sd-panel sd-ledger"><div className="sd-section-heading"><div><span className="sd-eyebrow">{daysTitle(days)}</span><h2>{name}</h2></div><div className="sd-list-tools">
      <label className="sd-search"><Search size={18}/><input aria-label="Find a payment" placeholder="Reference, amount, invoice or vehicle" value={query} onChange={e => setQuery(e.target.value)}/></label>
      {view && <button onClick={() => setView(null)}>Show all</button>}<button className="sd-secondary" disabled={!lines.length || short} onClick={save}><Download size={16}/>Download Excel</button></div></div>
      {elsewhere.length > 0 && <p className="sd-found-elsewhere" role="status">Not found {view ? "under " + name + " " : ""}on {oneDay ? "this day" : "these days"}. Showing {elsewhere.length === 1 ? "1 match" : elsewhere.length + " matches"} from {view ? "all payments" : "other days"}.</p>}
      {lines.length > 0 ? <table className="sd-money-table"><thead><tr><th>Bill</th><th>Paid by</th><th>Recorded</th><th>Amount</th></tr></thead><tbody>{lines.slice(0, shownRows).map(({ payment: p, bill: b, method, insurer, together, day: on }) => <tr key={p.id}>
        <td><button className="sd-invoice" onClick={() => onSelect(b.id)}>{b.invoice_reference || "Open bill"}</button><small>{[b.customer_name, b.vehicle_no_display].filter(Boolean).join(" · ")}</small></td>
        <td><strong>{method}</strong>{p.method !== method && <> <span className="sd-muted">typed as “{typedMethod(p.method)}”</span></>}{insurer && <> · Insurer</>}{p.transaction_id?.trim() && <small>Ref {p.transaction_id.trim()}</small>}{together && <small>Same reference on {together.count} payments, {money(together.amount)} in all</small>}{p.reversal_of && <small>Reversal{p.reason ? ": " + p.reason : ""}</small>}{handoverNote(p, snapshot.payments, person) && <small>{handoverNote(p, snapshot.payments, person)}</small>}</td>
        <td>{(elsewhere.length > 0 || !oneDay) && <strong>{longDate(on)}, </strong>}{time(p.recorded_at)}<small>{person(p.recorded_by)}</small></td>
        <td className="sd-money">{money(p.amount_paise)}</td>
      </tr>)}</tbody></table> : <div className="sd-empty">{searching ? <><h3>No payment found.</h3><p>Nothing recorded on any day matches “{query.trim()}”.</p></> : <><h3>No payments recorded on {oneDay ? "this day" : "these days"}.</h3><p>{oneDay && days.from === today ? "Payments appear here as they are recorded. Use Refresh to check again." : "Choose other days above."}</p></>}</div>}
      {lines.length > shownRows && <div className="sd-show-more"><button className="sd-secondary" onClick={() => setShownRows(n => n + pageSize * 2)}>Show more</button></div>}
      <footer className="sd-ledger-footer"><span>{plural(lines.length, "payment")}{!view && !searching && insurers.length > 0 && " · " + money(linesTotal(customers)) + " from customers, " + money(linesTotal(insurers)) + " from insurers"}</span><strong>{money(linesTotal(lines))}</strong></footer>
    </section>
  </section>;
}

// The cashier's day in the heads Tally uses.
export function CashierReceipts({ snapshot, actor, onSelect, loadingOlder }: MoneyProps) {
  const today = indiaDate(), [choice, setChoice] = useState<DayChoice>({ kind: "today" }), [only, setOnly] = useState<ReceiptGroup | null>(null), [shownRows, setShownRows] = useState(pageSize * 2);
  const days = chosenDays(choice, today), { from, to } = days, oneDay = from === to, short = incomplete(loadingOlder, from, snapshot);
  const groups = dayReceipts(snapshot, from, to), everything = groups.flatMap(g => g.rows), total = linesTotal(everything);
  // A range reads day by day, each day under the same heads.
  const inOrder = (list: typeof everything) => oneDay ? list : [...list].sort((a, b) => a.day.localeCompare(b.day)), byDay = oneDay ? [] : receiptsByDay(groups);
  const rows = inOrder(groups.flatMap(g => !only || g.group === only ? g.rows : [])), shown = groups.filter(g => g.rows.length || ["Cash", "FT", "Card"].includes(g.group));
  const person = (id: string | null) => snapshot.staff.find(p => p.id === id)?.full_name ?? "Staff member", branch = snapshot.branches?.find(b => b.id === actor.branch_id);
  const go = (next: DayChoice) => { setChoice(next); setOnly(null); setShownRows(pageSize * 2); }, unplaced = groups.find(g => g.group === "Other")!, apart = takenByAccounts(snapshot, from, to), insurers = fromInsurers(snapshot, from, to);
  const save = () => download(`${oneDay ? "Daily receipts" : "Receipts"} ${branch?.code ?? ""} ${daysFile(days)}`, { name: oneDay ? "Receipts " + from : "Receipts",
    intro: [[oneDay ? "Daily receipt report" : "Receipt report"], [branch ? `${branch.name} (${branch.code})` : ""], [oneDay ? { date: from } : daysTitle(days)], [], ["Received by", "Receipts", "Amount (Rs)"], ...shown.map(g => [g.group, { number: g.rows.length }, { paise: g.total }]), ["Total", { number: everything.length }, { paise: total }], [],
      ...(oneDay ? [] : [["Day", ...shown.map(g => g.group), "Total"], ...byDay.map(d => [{ date: d.day }, ...shown.map(g => ({ paise: d.totals[g.group] })), { paise: d.total }]), []])],
    columns: [["Date", 16], ["Received by", 16], ["Amount (Rs)", 16], ["Time", 14], ["Invoice", 18], ["Customer", 30], ["Vehicle", 16], ["Token", 14], ["Method", 26], ["Reference number", 26], ["Recorded by", 24]].map(([title, width]) => ({ title: String(title), width: Number(width) })),
    rows: inOrder(everything).map(({ payment: p, bill: b, group, day, at }) => [{ date: day }, group, { paise: p.amount_paise }, time(at), b.invoice_reference, b.customer_name, b.vehicle_no_display, b.token_number ?? null, typedMethod(p.method) + (p.reversal_of ? " (reversal)" : ""), p.transaction_id?.trim() || null, person(p.recorded_by)]),
    total: ["Total", null, { paise: total }, null, null, null, null, null, null, null, null] });
  return <section className="sd-accounts" aria-label="Receipts">
    <DaysPicker choice={choice} today={today} label="Money received" onChange={go}/>{short && <StillLoading/>}
    <div className="sd-day-money" aria-live="polite"><button className="sd-day-total" aria-pressed={!only} onClick={() => setOnly(null)}><span>Total received</span><strong>{money(total)}</strong><small>{plural(everything.length, "receipt")}</small></button>
      <div className="sd-day-methods" role="group" aria-label="Show one kind of receipt">{shown.map(g => <button key={g.group} className="sd-day-method" aria-pressed={only === g.group} onClick={() => setOnly(only === g.group ? null : g.group)}><span>{g.group}</span><strong>{money(g.total)}</strong><small>{plural(g.rows.length, "receipt")}</small></button>)}</div></div>
    <p className="sd-muted sd-receipt-note">FT covers GPay, QR, UPI and bank transfers.{unplaced.rows.length > 0 && " Check the receipts under Other: what was typed does not say how the money came."}{apart.length > 0 && ` Accounts also recorded ${money(linesTotal(apart))} from customers, which is not counted here.`}{insurers.length > 0 && ` Insurers paid ${money(linesTotal(insurers))}, which is not counted here.`}</p>
    {byDay.length > 0 && <section className="sd-panel sd-ledger sd-by-day"><div className="sd-section-heading"><h2>Day by day</h2></div><div className="sd-table-wrap"><table><thead><tr><th>Day</th>{shown.map(g => <th key={g.group}>{g.group}</th>)}<th>Total</th></tr></thead><tbody>{byDay.map(d => <tr key={d.day}><td><button className="sd-invoice" onClick={() => go({ kind: "day", from: d.day })}>{longDate(d.day)}</button></td>{shown.map(g => <td key={g.group}>{d.totals[g.group] ? money(d.totals[g.group]) : "–"}</td>)}<td><strong>{money(d.total)}</strong></td></tr>)}</tbody></table></div></section>}
    <section className="sd-panel sd-ledger"><div className="sd-section-heading"><div><span className="sd-eyebrow">{daysTitle(days)}</span><h2>{only ?? "All receipts"}</h2></div><div className="sd-actions"><button className="sd-secondary" disabled={!everything.length || short} onClick={save}><Download size={16}/>Download Excel</button></div></div>
      {rows.length > 0 ? <table className="sd-money-table"><thead><tr><th>Bill</th><th>Received by</th><th>Recorded</th><th>Amount</th></tr></thead><tbody>{rows.slice(0, shownRows).map(({ payment: p, bill: b, group, day, at }) => <tr key={p.id}>
        <td><button className="sd-invoice" onClick={() => onSelect(b.id)}>{b.invoice_reference || "Open bill"}</button><small>{[b.customer_name, b.vehicle_no_display].filter(Boolean).join(" · ")}</small></td>
        <td><strong>{group}</strong>{typedMethod(p.method) !== group && <> <span className="sd-muted">{typedMethod(p.method)}</span></>}{p.transaction_id?.trim() && <small>Ref {p.transaction_id.trim()}</small>}{p.reversal_of && <small>Reversal{p.reason ? ": " + p.reason : ""}</small>}</td>
        <td>{!oneDay && <strong>{longDate(day)}, </strong>}{time(at)}<small>{p.handover_due && !p.reversal_of ? "From " : ""}{person(p.recorded_by)}</small></td><td className="sd-money">{money(p.amount_paise)}</td></tr>)}</tbody></table>
        : <div className="sd-empty"><h3>No receipts on {oneDay ? "this day" : "these days"}.</h3><p>{oneDay && from === today ? "They appear here as payments are recorded." : "Choose other days above."}</p></div>}
      {rows.length > shownRows && <div className="sd-show-more"><button className="sd-secondary" onClick={() => setShownRows(n => n + pageSize * 2)}>Show more</button></div>}
      <footer className="sd-ledger-footer"><span>{plural(rows.length, "receipt")}</span><strong>{money(linesTotal(rows))}</strong></footer>
    </section>
  </section>;
}

const billViews: [BillView, string][] = [["unpaid", "Unpaid"], ["paid", "Paid"], ["all", "All"]];
export function AllBills({ snapshot, stateOf, onSelect }: { snapshot: Snapshot; stateOf: (bill: DeskBill) => { label: string; className: string }; onSelect: (id: string) => void }) {
  const [view, setView] = useState<BillView>("unpaid"), [kind, setKind] = useState<BillKind | "">(""), [advisor, setAdvisor] = useState(""), [query, setQuery] = useState(""), [from, setFrom] = useState(""), [to, setTo] = useState(""), [shown, setShown] = useState(pageSize), today = indiaDate();
  const list = useMemo(() => accountsBills(snapshot, { kind, advisor, query, from, to }), [snapshot, kind, advisor, query, from, to]);
  const rows = list.views[view], names = new Map(snapshot.staff.map(p => [p.id, p.full_name]));
  // A new choice starts again from the newest bills.
  const choose = (change: () => void) => { change(); setShown(pageSize); };
  return <section className="sd-accounts" aria-label="All bills">
    <div className="sd-bill-views" role="group" aria-label="Which bills to show">{billViews.map(([key, label]) => <button key={key} aria-pressed={view === key} onClick={() => choose(() => setView(key))}><span>{label}</span><strong>{list.views[key].length}</strong><small>{money(list.totals[key])} {key === "unpaid" ? "still owed" : key === "paid" ? "paid" : "billed"}</small></button>)}</div>
    {view !== "paid" && list.unreadAmounts > 0 && <p className="sd-warning">{plural(list.unreadAmounts, "unpaid bill")} {list.unreadAmounts === 1 ? "has" : "have"} an amount that could not be read, so {list.unreadAmounts === 1 ? "it is" : "they are"} counted but not in the total.</p>}
    <section className="sd-panel sd-ledger"><div className="sd-section-heading sd-bill-tools">
      <label className="sd-search"><Search size={18}/><input aria-label="Search bills" placeholder="Token, name, vehicle, VIN or invoice" value={query} onChange={e => choose(() => setQuery(e.target.value))}/></label>
      <label>Payment type<select value={kind} onChange={e => choose(() => setKind(e.target.value as BillKind | ""))}><option value="">All types</option>{Object.entries(billKindNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <label>Advisor<select value={advisor} onChange={e => choose(() => setAdvisor(e.target.value))}><option value="">All advisors</option>{snapshot.staff.filter(p => isUploaderRole(p.role)).map(p => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></label>
      <label>Submitted from<input type="date" max={to || today} value={from} onChange={e => choose(() => setFrom(e.target.value))}/></label><label>Submitted to<input type="date" min={from || undefined} max={today} value={to} onChange={e => choose(() => setTo(e.target.value))}/></label>{(from || to) && <button className="sd-plain" onClick={() => choose(() => { setFrom(""); setTo(""); })}>All dates</button>}</div>
      {rows.length > 0 ? <table className="sd-money-table"><thead><tr><th>Bill</th><th>Payment type</th><th>Status</th><th>Amount</th></tr></thead><tbody>{rows.slice(0, shown).map(b => { const state = stateOf(b), left = isCancelled(b) || isSupportingNote(b) ? 0 : list.left(b); return <tr key={b.id} className={isCancelled(b) ? "is-cancelled" : undefined}>
        <td><button className="sd-invoice" onClick={() => onSelect(b.id)}>{b.invoice_reference || "Open bill"}</button><small>{[b.customer_name, b.vehicle_no_display].filter(Boolean).join(" · ")}</small>{isSupportingNote(b) && <small>{billType(b)}</small>}</td>
        <td>{isSupportingNote(b) ? "No payment needed" : billKindNames[billKind(b)]}<small>Advisor: {names.get(b.uploaded_by ?? "") ?? "Staff member"}</small></td>
        <td><span className={"sd-status " + state.className}>{state.label}</span><small>{longDate(submittedDay(b))}{b.token_number ? " · Token " + b.token_number : ""}</small></td>
        <td className="sd-money">{billAmount(b)}{left > 0 && left !== b.amount_paise && <small>{money(left)} still owed</small>}</td>
      </tr>; })}</tbody></table> : <div className="sd-empty"><h3>No {view === "all" ? "" : view + " "}bills found.</h3><p>{view !== "all" && list.views.all.length > 0 ? `${plural(list.views.all.length, "bill")} under All.` : query || kind || advisor || from || to ? "Try a different search or filter." : "Bills appear here once advisors submit them."}</p>{view !== "all" && list.views.all.length > 0 && <button onClick={() => choose(() => setView("all"))}>Show all</button>}</div>}
      {rows.length > shown && <div className="sd-show-more"><button className="sd-secondary" onClick={() => setShown(n => n + pageSize)}>Show {Math.min(pageSize, rows.length - shown)} more</button></div>}
      <footer className="sd-ledger-footer"><span>Showing {Math.min(shown, rows.length)} of {plural(rows.length, "bill")}, newest first</span><strong>{money(list.totals[view])}</strong></footer>
    </section>
  </section>;
}

export function UnpaidCredit({ snapshot, actor, onSelect }: PageProps) {
  // The employee ID being looked at; '' is credit with no ID recorded, null is everyone.
  const [person, setPerson] = useState<string | null>(null);
  const all = unpaidCredit(snapshot), left = (rows: typeof all) => rows.reduce((sum, r) => sum + r.left, 0);
  const requests = [...new Map(all.map(r => [r.bill.settlement!.id, r.bill])).values()];
  const inRequest = (id: string) => all.filter(r => r.bill.settlement!.id === id);
  const people = creditByPerson(requests, b => left(inRequest(b.settlement!.id)), b => inRequest(b.settlement!.id).some(r => r.overdue));
  const chosen = people.find(p => p.id === person), rows = chosen ? all.filter(r => responsibleId(r.bill) === chosen.id) : all;
  const responsible = (b: typeof all[number]["bill"]) => { const d = b.settlement!.details; return responsibleId(b) ? { name: d.employeeName || "Name not recorded", id: d.employeeId! } : null; };
  const advisor = (b: typeof all[number]["bill"]) => b.settlement!.details.responsibleStaff || b.settlement!.advisor_name || snapshot.staff.find(p => p.id === b.uploaded_by)?.full_name || "";
  const since = (days: number) => days ? plural(days, "day") : "Today";
  // Head office sees every branch at once, so each bill says which one it is from.
  const branchOf = (b: typeof all[number]["bill"]) => actor.branch_id ? null : snapshot.branches?.find(x => x.id === snapshot.staff.find(p => p.id === b.uploaded_by)?.branch_id)?.name ?? "Branch not known";
  const save = () => download(`Unpaid credit ${branchCode(snapshot, actor)} ${indiaDate()} ${chosen ? chosen.name : ""}`, {
    name: "Unpaid credit " + indiaDate(),
    columns: [["Days unpaid", 13], ["Approved on", 13], ["Due date", 13], ["Invoice", 18], ["Customer", 30], ["Vehicle", 16], ["Responsible employee", 28], ["Employee ID", 13], ["Advisor", 24], ...(actor.branch_id ? [] : [["Branch", 20]]), ["Bill amount (Rs)", 17], ["Received (Rs)", 15], ["Still owed (Rs)", 16]].map(([title, width]) => ({ title: String(title), width: Number(width) })),
    rows: rows.map(r => { const b = r.bill, s = b.settlement!, who = responsible(b); return [{ number: r.days }, { date: indiaDate(s.approved_at || s.created_at) }, r.dueDate ? { date: r.dueDate } : null, b.invoice_reference, b.customer_name, b.vehicle_no_display, who?.name ?? "Not recorded", who?.id ?? null, advisor(b), ...(actor.branch_id ? [] : [branchOf(b)]), { paise: b.amount_paise ?? 0 }, { paise: (b.amount_paise ?? 0) - r.left }, { paise: r.left }]; }),
    total: ["Total", null, null, null, null, null, null, null, null, ...(actor.branch_id ? [] : [null]), { paise: rows.reduce((sum, r) => sum + (r.bill.amount_paise ?? 0), 0) }, { paise: rows.reduce((sum, r) => sum + (r.bill.amount_paise ?? 0) - r.left, 0) }, { paise: left(rows) }],
  });
  return <section className="sd-accounts" aria-label="Unpaid credit">
    <div className="sd-metrics sd-money-tiles sd-credit-tiles"><div className="sd-metric"><span>Credit still owed</span><strong>{money(left(all))}</strong><small>Approved credit only</small></div><div className="sd-metric"><span>Unpaid bills</span><strong>{all.length}</strong><small>{all.length ? "Longest unpaid: " + since(all[0].days).toLowerCase() : "Nothing outstanding"}</small></div></div>
    {people.length > 0 && <CreditPeople people={people} chosen={chosen} note="Choose a person to see their bills." onChoose={setPerson}/>}
    <section className="sd-panel sd-ledger"><div className="sd-section-heading"><div><span className="sd-eyebrow">Longest unpaid first</span><h2>{chosen ? chosen.name : "All unpaid credit"}</h2></div><div className="sd-actions"><button className="sd-secondary" disabled={!rows.length} onClick={save}><Download size={16}/>Download Excel</button></div></div>
      {rows.length > 0 ? <table className="sd-money-table"><thead><tr><th>Bill</th><th>Responsible for the money</th><th>Unpaid since approval</th><th>Still owed</th></tr></thead><tbody>{rows.map(({ bill: b, left: owed, days, dueDate, overdue }) => { const who = responsible(b); return <tr key={b.id}>
        <td><button className="sd-invoice" onClick={() => onSelect(b.id)}>{b.invoice_reference || "Open bill"}</button><small>{[b.customer_name, b.vehicle_no_display].filter(Boolean).join(" · ")}</small>{!actor.branch_id && <small className="sd-branch-name">{branchOf(b)}</small>}</td>
        <td>{who ? <>{who.name}<small>ID {who.id}</small></> : <span className="sd-muted">No employee ID recorded</span>}<small>Advisor: {advisor(b) || "not recorded"}</small></td>
        <td><strong>{since(days)}</strong><small>Due {dueDate || "not set"}{overdue && <span className="sd-overdue">Overdue</span>}</small></td>
        <td className="sd-money">{money(owed)}{owed !== b.amount_paise && <small>of {money(b.amount_paise)}</small>}</td>
      </tr>; })}</tbody></table> : <div className="sd-empty"><h3>No unpaid credit.</h3><p>Every approved credit bill has been paid.</p></div>}
      <footer className="sd-ledger-footer"><span>{plural(rows.length, "bill")}</span><strong>{money(left(rows))}</strong></footer>
    </section>
  </section>;
}

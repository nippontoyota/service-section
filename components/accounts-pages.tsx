"use client";
import { useState } from "react";
import { Download } from "lucide-react";
import { dailyCollections, unpaidCredit, type CollectionView } from "@/lib/accounts";
import { creditByPerson, responsibleId } from "@/lib/approval";
import { indiaDate, money, paymentMethods, type Snapshot, type Staff } from "@/lib/desk";
import { spreadsheet, type Sheet } from "@/lib/spreadsheet";
import { CreditPeople } from "./approval-panel";

type PageProps = { snapshot: Snapshot; actor: Staff; onSelect: (id: string) => void };
const viewNames: Record<string, string> = { customer: "Collected from customers", insurer: "Received from insurers" };
const time = (at: string) => new Date(at).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
const longDate = (day: string) => new Date(day + "T00:00:00Z").toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const branchCode = (snapshot: Snapshot, actor: Staff) => snapshot.branches?.find(b => b.id === actor.branch_id)?.code ?? "";

function download(fileName: string, sheet: Sheet) {
  const url = URL.createObjectURL(new Blob([spreadsheet(sheet)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const link = document.createElement("a");
  link.href = url; link.download = fileName.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim() + ".xlsx";
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function DailyCollections({ snapshot, actor, onSelect }: PageProps) {
  const today = indiaDate();
  const [picked, setPicked] = useState(""), [view, setView] = useState<CollectionView | null>(null);
  const day = picked || today, report = dailyCollections(snapshot, day), lines = view ? report.inView(view) : report.lines;
  const person = (id: string | null) => snapshot.staff.find(p => p.id === id)?.full_name ?? "Staff member";
  const typed = (method: string) => method.replace(/^Other:\s*/i, "");
  const total = lines.reduce((sum, l) => sum + l.payment.amount_paise, 0);
  const name = view ? viewNames[view] ?? view : "All payments";
  const tile = (key: CollectionView, label: string) => {
    const { count, amount } = report.total(key);
    return <button key={key} className={"sd-metric" + (view === key ? " is-selected" : "")} aria-pressed={view === key} disabled={!count && view !== key} onClick={() => setView(view === key ? null : key)}><span>{label}</span><strong>{money(amount)}</strong><small>{plural(count, "payment")}</small></button>;
  };
  const save = () => download(`Collections ${branchCode(snapshot, actor)} ${day} ${view ? name : ""}`, {
    name: "Collections " + day,
    columns: [["Date", 12], ["Time", 11], ["Invoice", 18], ["Customer", 30], ["Vehicle", 16], ["Method", 14], ["Typed as", 18], ["Reference number", 26], ["Paid by", 12], ["Recorded by", 24], ["Amount (Rs)", 16], ["Total for this reference (Rs)", 27]].map(([title, width]) => ({ title: String(title), width: Number(width) })),
    rows: lines.map(({ payment: p, bill: b, method, insurer, together }) => [{ date: day }, time(p.recorded_at), b.invoice_reference, b.customer_name, b.vehicle_no_display, method, p.method === method ? null : typed(p.method), p.transaction_id?.trim() || null, insurer ? "Insurer" : "Customer", person(p.recorded_by), { paise: p.amount_paise }, together && { paise: together.amount }]),
    total: ["Total", null, null, null, null, null, null, null, null, null, { paise: total }, null],
  });
  return <section aria-label="Daily collections">
    <div className="sd-filters sd-day-picker"><label>Payments recorded on<input type="date" max={today} value={day} onChange={e => { setPicked(e.target.value); setView(null); }}/></label>{day !== today && <button className="sd-plain" onClick={() => { setPicked(""); setView(null); }}>Today</button>}<small>Tap a total to see only those payments</small></div>
    <div className="sd-metrics sd-money-tiles" aria-live="polite">{tile("customer", viewNames.customer)}{paymentMethods.map(m => tile(m, m))}{tile("insurer", viewNames.insurer)}</div>
    <section className="sd-panel sd-ledger"><div className="sd-section-heading"><div><span className="sd-eyebrow">{longDate(day)}</span><h2>{name}</h2></div><div className="sd-actions">{view && <button onClick={() => setView(null)}>Show all payments</button>}<button className="sd-secondary" disabled={!lines.length} onClick={save}><Download size={16}/>Download Excel</button></div></div>
      {lines.length > 0 ? <table className="sd-money-table"><thead><tr><th>Bill</th><th>Paid by</th><th>Recorded</th><th>Amount</th></tr></thead><tbody>{lines.map(({ payment: p, bill: b, method, insurer, together }) => <tr key={p.id}>
        <td><button className="sd-invoice" onClick={() => onSelect(b.id)}>{b.invoice_reference || "Open bill"}</button><small>{[b.customer_name, b.vehicle_no_display].filter(Boolean).join(" · ")}</small></td>
        <td><strong>{method}</strong>{p.method !== method && <> <span className="sd-muted">typed as “{typed(p.method)}”</span></>}{insurer && <> · Insurer</>}{p.transaction_id?.trim() && <small>Ref {p.transaction_id.trim()}</small>}{together && <small>Same reference on {together.count} payments, {money(together.amount)} in all</small>}{p.reversal_of && <small>Reversal{p.reason ? ": " + p.reason : ""}</small>}</td>
        <td>{time(p.recorded_at)}<small>{person(p.recorded_by)}</small></td>
        <td className="sd-money">{money(p.amount_paise)}</td>
      </tr>)}</tbody></table> : <div className="sd-empty"><h3>No payments recorded on this day.</h3><p>{day === today ? "Payments appear here as the cashier records them. Use Refresh to check again." : "Choose another date."}</p></div>}
      <footer className="sd-ledger-footer"><span>{plural(lines.length, "payment")}{!view && report.total("insurer").count > 0 && " · " + money(report.total("customer").amount) + " from customers, " + money(report.total("insurer").amount) + " from insurers"}</span><strong>{money(total)}</strong></footer>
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
  const save = () => download(`Unpaid credit ${branchCode(snapshot, actor)} ${indiaDate()} ${chosen ? chosen.name : ""}`, {
    name: "Unpaid credit " + indiaDate(),
    columns: [["Days unpaid", 13], ["Approved on", 13], ["Due date", 13], ["Invoice", 18], ["Customer", 30], ["Vehicle", 16], ["Responsible employee", 28], ["Employee ID", 13], ["Advisor", 24], ["Bill amount (Rs)", 17], ["Received (Rs)", 15], ["Still owed (Rs)", 16]].map(([title, width]) => ({ title: String(title), width: Number(width) })),
    rows: rows.map(r => { const b = r.bill, s = b.settlement!, who = responsible(b); return [{ number: r.days }, { date: indiaDate(s.approved_at || s.created_at) }, r.dueDate ? { date: r.dueDate } : null, b.invoice_reference, b.customer_name, b.vehicle_no_display, who?.name ?? "Not recorded", who?.id ?? null, advisor(b), { paise: b.amount_paise ?? 0 }, { paise: (b.amount_paise ?? 0) - r.left }, { paise: r.left }]; }),
    total: ["Total", null, null, null, null, null, null, null, null, { paise: rows.reduce((sum, r) => sum + (r.bill.amount_paise ?? 0), 0) }, { paise: rows.reduce((sum, r) => sum + (r.bill.amount_paise ?? 0) - r.left, 0) }, { paise: left(rows) }],
  });
  return <section aria-label="Unpaid credit">
    <div className="sd-metrics sd-money-tiles sd-credit-tiles"><div className="sd-metric"><span>Credit still owed</span><strong>{money(left(all))}</strong><small>Approved credit only</small></div><div className="sd-metric"><span>Unpaid bills</span><strong>{all.length}</strong><small>{all.length ? "Longest unpaid: " + since(all[0].days).toLowerCase() : "Nothing outstanding"}</small></div></div>
    {people.length > 0 && <CreditPeople people={people} chosen={chosen} note="Choose a person to see their bills." onChoose={setPerson}/>}
    <section className="sd-panel sd-ledger"><div className="sd-section-heading"><div><span className="sd-eyebrow">Longest unpaid first</span><h2>{chosen ? chosen.name : "All unpaid credit"}</h2></div><div className="sd-actions"><button className="sd-secondary" disabled={!rows.length} onClick={save}><Download size={16}/>Download Excel</button></div></div>
      {rows.length > 0 ? <table className="sd-money-table"><thead><tr><th>Bill</th><th>Responsible for the money</th><th>Unpaid since approval</th><th>Still owed</th></tr></thead><tbody>{rows.map(({ bill: b, left: owed, days, dueDate, overdue }) => { const who = responsible(b); return <tr key={b.id}>
        <td><button className="sd-invoice" onClick={() => onSelect(b.id)}>{b.invoice_reference || "Open bill"}</button><small>{[b.customer_name, b.vehicle_no_display].filter(Boolean).join(" · ")}</small></td>
        <td>{who ? <>{who.name}<small>ID {who.id}</small></> : <span className="sd-muted">No employee ID recorded</span>}<small>Advisor: {advisor(b) || "not recorded"}</small></td>
        <td><strong>{since(days)}</strong><small>Due {dueDate || "not set"}{overdue && <span className="sd-overdue">Overdue</span>}</small></td>
        <td className="sd-money">{money(owed)}{owed !== b.amount_paise && <small>of {money(b.amount_paise)}</small>}</td>
      </tr>; })}</tbody></table> : <div className="sd-empty"><h3>No unpaid credit.</h3><p>Every approved credit bill has been paid.</p></div>}
      <footer className="sd-ledger-footer"><span>{plural(rows.length, "bill")}</span><strong>{money(left(rows))}</strong></footer>
    </section>
  </section>;
}

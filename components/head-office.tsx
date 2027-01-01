"use client";
import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Banknote, ChevronLeft, ChevronRight, Download, FileSearch, FileText, LayoutDashboard, LogOut, Search, ShieldCheck, Users, X } from "lucide-react";
import { readApiResponse } from "@/lib/api-response";
import { accountTypeLabels, indiaDate, isSupportingNote, jobTitle, money, type Branch, type Snapshot, type Staff } from "@/lib/desk";
import { addUp, branchOwed, branchStatus, branchStatuses, collectedShare, gapRows, invoiceStatuses, periodDays, periodNames, shiftDay, sortBranches, type BranchSort, type BranchStatus, type HeadBranch, type HeadInvoice, type HeadPayment, type HeadPerson, type InvoicePage, type InvoiceStatus, type MissingInvoice, type MissingPage, type Overview, type PaymentPage, type Period } from "@/lib/head-office";
import { boundedRequest } from "@/lib/operation";
import { submittedDay } from "@/lib/settlement";
import type { Cell, Sheet } from "@/lib/spreadsheet";
import { AccountsBill } from "./accounts-bill";
import { download, longDate, plural, time, typedMethod, UnpaidCredit } from "./accounts-pages";
import { ApprovalPanel } from "./approval-panel";
import { ReplacementNotice } from "./cancellation";
import { Brand } from "./desk-brand";
import { accountsStateIn, BillTimeline, DeskDialog } from "./desk-parts";
import { DeskSidebar } from "./desk-sidebar";
import "./service-desk.css";
import "./head-office.css";

type Body = { view: string; [key: string]: unknown };
type AskServer = (body: Body, signal?: AbortSignal) => Promise<unknown>;
const Ask = createContext<AskServer>(() => Promise.reject(new Error("Not connected")));
const whole = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const rupees = (paise: number) => whole.format(paise / 100);
const shortDate = (day: string) => new Date(day + "T00:00:00Z").toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short" });
const ago = (at: string, today: string) => { const day = indiaDate(at); return day === today ? "Today, " + time(at) : day === shiftDay(today, -1) ? "Yesterday" : shortDate(day); };
const between = (from: string, to: string) => from === to ? shortDate(to) : shortDate(from) + " – " + shortDate(to);
const pageSize = 50;
// How chosen days read in a file name or column title.
const daysName = ({ from, to }: { from: string; to: string }, today: string) => !from && !to ? "" : from && from === (to || today) ? from : `${from || "start"} to ${to || today}`;

// Asks for one page of data. The last answer stays on screen, dimmed, until the next one arrives.
function useHead<T>(body: Body | null) {
  const ask = useContext(Ask), key = body ? JSON.stringify(body) : "";
  const [turn, setTurn] = useState(0), [answer, setAnswer] = useState<{ key: string; turn: number; data?: T; error?: string }>({ key: "", turn: 0 });
  useEffect(() => {
    if (!key) return;
    const stop = new AbortController();
    ask(JSON.parse(key), stop.signal).then(data => { if (!stop.signal.aborted) setAnswer({ key, turn, data: data as T }); })
      .catch(e => { if (!stop.signal.aborted) setAnswer(old => ({ key, turn, data: old.key === key ? old.data : undefined, error: e instanceof Error ? e.message : "Could not load this page" })); });
    return () => stop.abort();
  }, [ask, key, turn]);
  const reload = useCallback(() => setTurn(n => n + 1), []);
  return { data: answer.data, error: answer.key === key ? answer.error : undefined, current: answer.key === key, loading: Boolean(key) && (answer.key !== key || answer.turn !== turn), reload };
}
// The first page, plus those added with "Show more". A new search or a refresh starts again.
function usePages<Page extends { rows: Row[] }, Row extends { at: string; id: string }>(body: Body) {
  const ask = useContext(Ask), first = useHead<Page>(body);
  const [more, setMore] = useState<{ base?: Page; rows: Row[]; done: boolean }>({ rows: [], done: false }), [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const extra = more.base && more.base === first.data ? more : { rows: [], done: false }, rows = [...(first.data?.rows ?? []), ...extra.rows];
  const next = async (size: number, last: Row | undefined) => ((await ask({ ...body, size, after: last && { at: last.at, id: last.id } })) as Page).rows;
  return { ...first, rows, busy, problem,
    showMore: async () => {
      const base = first.data; setBusy(true); setProblem("");
      try { const added = await next(pageSize, rows.at(-1)); setMore({ base, rows: [...extra.rows, ...added], done: added.length < pageSize }); }
      catch (e) { setProblem(e instanceof Error ? e.message : "Could not load more"); } finally { setBusy(false); }
    },
    // Everything that matches, however many pages that is.
    saveAll: async (save: (all: Row[]) => void) => {
      setBusy(true); setProblem("");
      try { const all: Row[] = []; for (;;) { const got = await next(1000, all.at(-1)); all.push(...got); if (got.length < 1000) break; } save(all); }
      catch (e) { setProblem(e instanceof Error ? e.message : "The file could not be made"); } finally { setBusy(false); }
    } };
}

const columns = (list: [string, number][]): Sheet["columns"] => list.map(([title, width]) => ({ title, width }));
const Problem = ({ text, retry }: { text?: string; retry?: () => void }) => text ? <div className="sd-notice" role="alert">{text}{retry && <button onClick={retry}>Retry</button>}</div> : null;
const Waiting = ({ what }: { what: string }) => <div className="sd-empty" role="status"><p>Loading {what}…</p></div>;

function SearchBox({ label, placeholder, value, onSearch }: { label: string; placeholder: string; value: string; onSearch: (text: string) => void }) {
  const [typed, setTyped] = useState(value), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const change = (text: string, now = false) => { setTyped(text); clearTimeout(timer.current); if (now) onSearch(text.trim()); else timer.current = setTimeout(() => onSearch(text.trim()), 350); };
  return <label className="sd-search"><Search size={18}/><input aria-label={label} placeholder={placeholder} maxLength={100} value={typed} onChange={e => change(e.target.value)} onKeyDown={e => { if (e.key === "Enter") change(typed, true); }}/>{typed && <button className="ho-clear" type="button" aria-label="Clear search" onClick={() => change("", true)}><X size={16}/></button>}</label>;
}
const BranchPicker = ({ branches, value, onChange }: { branches: Branch[]; value: string; onChange: (id: string) => void }) => <label>Branch<select value={value} onChange={e => onChange(e.target.value)}><option value="">All branches</option>{branches.map(b => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}</select></label>;
type Days = { from: string; to: string };
const DayRange = ({ days, today, onChange }: { days: Days; today: string; onChange: (days: Days) => void }) => <><label>From<input type="date" max={days.to || today} value={days.from} onChange={e => onChange({ ...days, from: e.target.value })}/></label><label>To<input type="date" min={days.from || undefined} max={today} value={days.to} onChange={e => onChange({ ...days, to: e.target.value })}/></label>{(days.from || days.to) && <button className="sd-plain ho-all-days" onClick={() => onChange({ from: "", to: "" })}>All days</button>}</>;

function StatusPill({ status }: { status: BranchStatus }) { return <span className={"ho-pill is-" + status}>{branchStatuses[status].label}</span>; }
function Tile({ label, amount, note, main, onOpen }: { label: string; amount: number; note: ReactNode; main?: boolean; onOpen: () => void }) {
  return <button className={"ho-tile" + (main ? " is-main" : "")} onClick={onOpen}><span>{label}<ChevronRight size={16}/></span><strong>{rupees(amount)}</strong><small>{note}</small></button>;
}
type Go = (page: Page, to?: { branch?: string; status?: InvoiceStatus | ""; days?: Days }) => void;
function MoneyTiles({ rows, period, days, branch, go }: { rows: HeadBranch[]; period: string; days: Days; branch: string; go: Go }) {
  const t = addUp(rows);
  return <>
    <div className="ho-tiles">
      <Tile main label={"Collected · " + period} amount={t.customers + t.insurers} note={plural(t.payments, "payment") + (t.insurers ? ` · ${rupees(t.insurers)} from insurers` : "")} onOpen={() => go("payments", { branch, days })}/>
      <Tile label="Ordinary bills unpaid" amount={t.unpaid} note={plural(t.unpaidBills, "bill") + (t.unpaidOld ? ` · ${t.unpaidOld.toLocaleString("en-IN")} over 2 days old` : "")} onOpen={() => go("invoices", { branch, status: "unpaid" })}/>
      <Tile label="Credit unpaid" amount={t.credit} note={plural(t.creditBills, "approved bill")} onOpen={() => go("credit", { branch })}/>
      <Tile label="Insurance unpaid" amount={t.insurance} note={plural(t.insuranceBills, "bill")} onOpen={() => go("invoices", { branch, status: "insurance" })}/>
    </div>
    {(t.approvalBills > 0 || t.unread > 0) && <p className="ho-aside">{t.approvalBills > 0 && <>Another {rupees(t.approval)} on {plural(t.approvalBills, "bill")} is waiting for a Team Leader’s approval. <button onClick={() => go("invoices", { branch, status: "approval" })}>See {t.approvalBills === 1 ? "it" : "them"}</button></>} {t.unread > 0 && `${plural(t.unread, "bill")} ${t.unread === 1 ? "has an amount" : "have amounts"} that could not be read, so the totals leave ${t.unread === 1 ? "it" : "them"} out.`}</p>}
  </>;
}

const branchColumns: [BranchSort, string][] = [["name", "Branch"], ["collected", "Collected"], ["owed", "Unpaid"], ["share", "Collected so far"], ["missing", "Not uploaded"], ["last", "Last bill"]];
function Home({ rows, period, days, today, go }: { rows: HeadBranch[]; period: string; days: Days; today: string; go: Go }) {
  const [sort, setSort] = useState<{ by: BranchSort; down: boolean }>({ by: "owed", down: true });
  const statusOf = (b: HeadBranch) => branchStatus(b, b.last_at && indiaDate(b.last_at), today), list = sortBranches(rows, sort.by, sort.down), most = Math.max(1, ...rows.map(branchOwed));
  const counts = (Object.keys(branchStatuses) as BranchStatus[]).map(status => ({ status, count: rows.filter(b => statusOf(b) === status).length })).filter(c => c.count);
  const save = () => { const t = addUp(rows); download(`All branches ${daysName(days, today)}`, { name: "All branches",
    columns: columns([["Branch", 22], ["Code", 10], ["Status", 16], [`Collected ${daysName(days, today)} (Rs)`, 40], ["Ordinary bills unpaid (Rs)", 26], ["Bills", 8], ["Credit unpaid (Rs)", 20], ["Insurance unpaid (Rs)", 22], ["Waiting for approval (Rs)", 25], ["Billed so far (Rs)", 20], ["Collected so far (Rs)", 22], ["Not uploaded, last 7 days", 26], ["Last bill", 13]]),
    rows: list.map(b => [b.name, b.code, branchStatuses[statusOf(b)].label, { paise: b.customers + b.insurers }, { paise: b.unpaid }, { number: b.unpaid_bills }, { paise: b.credit }, { paise: b.insurance }, { paise: b.approval }, { paise: b.billed }, { paise: b.received }, { number: b.missing }, b.last_at ? { date: indiaDate(b.last_at) } : null]),
    total: ["Total", null, null, { paise: t.customers + t.insurers }, { paise: t.unpaid }, { number: t.unpaidBills }, { paise: t.credit }, { paise: t.insurance }, { paise: t.approval }, { paise: rows.reduce((n, b) => n + b.billed, 0) }, { paise: rows.reduce((n, b) => n + b.received, 0) }, null, null] }); };
  return <>
    <MoneyTiles rows={rows} period={period} days={days} branch="" go={go}/>
    <section className="sd-panel sd-ledger ho-branches"><div className="sd-section-heading"><div><h2>{`${rows.length} branch${rows.length === 1 ? "" : "es"}`}</h2><p className="ho-counts">{counts.map(c => <span key={c.status}><StatusPill status={c.status}/>{c.count}</span>)}</p></div><div className="sd-actions"><button className="sd-secondary" onClick={save}><Download size={16}/>Download Excel</button></div></div>
      <label className="ho-sort">Sort by<select value={sort.by} onChange={e => setSort({ by: e.target.value as BranchSort, down: e.target.value !== "name" })}>{branchColumns.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <table><thead><tr>{branchColumns.map(([key, label]) => <Fragment key={key}><th aria-sort={sort.by === key ? sort.down ? "descending" : "ascending" : undefined}><button onClick={() => setSort({ by: key, down: sort.by === key ? !sort.down : key !== "name" })}>{label}{sort.by === key && (sort.down ? <ArrowDown size={13}/> : <ArrowUp size={13}/>)}</button>{key === "missing" && <small>last 7 days</small>}{key === "collected" && <small>{period.toLowerCase()}</small>}</th>{key === "name" && <th>Status</th>}</Fragment>)}</tr></thead>
        <tbody>{list.map(b => { const status = statusOf(b), share = collectedShare(b), owed = branchOwed(b), idle = !b.bills; return <tr key={b.id} className={idle ? "is-idle" : undefined} onClick={() => go("home", { branch: b.id })}>
          <td><button className="sd-invoice" onClick={e => { e.stopPropagation(); go("home", { branch: b.id }); }}>{b.name}</button><small>{b.code}{b.bills ? " · " + plural(b.bills, "bill") : ""}</small></td>
          <td><StatusPill status={status}/></td>
          <td data-label="Collected">{idle ? "–" : rupees(b.customers + b.insurers)}</td>
          <td data-label="Unpaid">{idle ? "–" : <>{rupees(owed)}<i className="ho-bar is-owed" aria-hidden="true"><i style={{ width: owed / most * 100 + "%" }}/></i></>}</td>
          <td data-label="Collected so far">{share === null ? "–" : <>{share}%<i className="ho-bar" aria-hidden="true"><i style={{ width: Math.min(100, Math.max(0, share)) + "%" }}/></i></>}</td>
          <td data-label="Not uploaded">{idle ? "–" : b.missing ? <button className="ho-link" onClick={e => { e.stopPropagation(); go("missing", { branch: b.id }); }}>{b.missing}</button> : "0"}</td>
          <td data-label="Last bill">{b.last_at ? ago(b.last_at, today) : "–"}</td></tr>; })}</tbody></table>
      <p className="ho-meaning">{counts.map(c => <span key={c.status}><b>{branchStatuses[c.status].label}:</b> {branchStatuses[c.status].meaning}.</span>)}<span><b>Unpaid</b> covers ordinary, credit and insurance bills, and those waiting for approval.</span></p>
    </section></>;
}

function BranchPage({ branch, period, days, today, branches, go, onSelect }: { branch: HeadBranch; period: string; days: Days; today: string; branches: Branch[]; go: Go; onSelect: (id: string) => void }) {
  const people = useHead<{ rows: HeadPerson[] }>({ view: "people", branch: branch.id }), staff = people.current ? people.data?.rows : undefined;
  const absent = staff && (["cashier", "security"] as const).filter(role => !staff.some(p => p.role === role));
  return <>
    <MoneyTiles rows={[branch]} period={period} days={days} branch={branch.id} go={go}/>
    {branch.missing > 0 && <p className="ho-aside">{plural(branch.missing, "invoice number")} from the last 7 days {branch.missing === 1 ? "has" : "have"} not been uploaded. <button onClick={() => go("missing", { branch: branch.id })}>See {branch.missing === 1 ? "it" : "them"}</button></p>}
    <InvoiceList key={branch.id} branches={branches} branch={branch.id} today={today} onSelect={onSelect}/>
    <section className="sd-panel sd-ledger ho-people"><div className="sd-section-heading"><div><h2>People</h2>{absent && absent.length > 0 && <p className="ho-absent">No {absent.map(r => accountTypeLabels[r].toLowerCase()).join(" or ")} account yet.</p>}</div></div>
      <Problem text={people.error} retry={people.reload}/>
      {!staff ? !people.error && <Waiting what="people"/> : staff.length ? <ul>{staff.map(p => <li key={p.id}><span><strong>{p.name}</strong><small>{jobTitle({ role: p.role, manager: p.manager, general_manager: p.general_manager } as Staff)}</small></span><small>{p.bills ? `${plural(p.bills, "bill")} · last ${ago(p.last_at!, today).toLowerCase()}` : ""}</small></li>)}</ul> : <div className="sd-empty"><p>No accounts have been made for this branch.</p></div>}
    </section></>;
}

function InvoiceList({ branches, branch, today, start = "", onBranch, onSelect }: { branches: Branch[]; branch: string; today: string; start?: InvoiceStatus | ""; onBranch?: (id: string) => void; onSelect: (id: string) => void }) {
  const [status, setStatus] = useState<InvoiceStatus | "">(start), [query, setQuery] = useState(""), [days, setDays] = useState<Days>({ from: "", to: "" });
  const list = usePages<InvoicePage, HeadInvoice>({ view: "invoices", branch, status, query, ...days }), counts = list.data?.counts ?? {}, name = (id: string) => branches.find(b => b.id === id)?.name ?? "";
  const all = Object.values(counts).reduce((n, c) => n + c!.bills, 0), total = status ? counts[status]?.bills ?? 0 : all;
  const billed = (status ? [counts[status]] : (Object.keys(counts) as InvoiceStatus[]).filter(s => s !== "cancelled").map(s => counts[s])).reduce((n, c) => n + (c?.billed ?? 0), 0);
  const save = (rows: HeadInvoice[]) => download(`Invoices ${branch ? name(branch) : "all branches"} ${status ? invoiceStatuses[status].label : ""} ${daysName(days, today)} ${query ? "search " + query.slice(0, 40) : ""}`, { name: "Invoices",
    columns: columns([["Invoice", 18], ["Branch", 20], ["Status", 21], ["Customer", 30], ["Vehicle", 16], ["Invoice date", 13], ["Submitted on", 13], ["Advisor", 24], ["Type", 26], ["Token", 14], ["Amount (Rs)", 16], ["Received (Rs)", 16], ["Still owed (Rs)", 16]]),
    rows: rows.map(r => [r.invoice, name(r.branch_id), invoiceStatuses[r.status].label, r.customer, r.vehicle, r.invoice_date ? { date: r.invoice_date } : null, { date: r.day }, r.advisor, r.type, r.token, r.amount === null ? null : { paise: r.amount }, { paise: r.received }, { paise: r.owed }]),
    total: [rows.some(r => r.status === "cancelled") && status !== "cancelled" ? "Total without cancelled" : "Total", null, null, null, null, null, null, null, null, null, { paise: rows.filter(r => r.status !== "cancelled" || status === "cancelled").reduce((n, r) => n + (r.amount ?? 0), 0) }, { paise: rows.reduce((n, r) => n + r.received, 0) }, { paise: rows.reduce((n, r) => n + r.owed, 0) }] });
  return <section className="sd-panel sd-ledger ho-list" aria-label="Invoices"><div className="sd-section-heading"><h2>{onBranch ? "Every invoice" : "Invoices"}</h2><div className="sd-actions"><button className="sd-secondary" disabled={!list.rows.length || list.busy || list.loading} onClick={() => void list.saveAll(save)}><Download size={16}/>{list.busy ? "Please wait…" : "Download Excel"}</button></div></div>
    <div className="ho-filters"><SearchBox label="Search invoices" placeholder="Invoice, customer, vehicle or token" value={query} onSearch={setQuery}/>{onBranch && <BranchPicker branches={branches} value={branch} onChange={onBranch}/>}<DayRange days={days} today={today} onChange={setDays}/></div>
    <div className="ho-chips" role="group" aria-label="Show one status">{(["", ...Object.keys(invoiceStatuses)] as (InvoiceStatus | "")[]).map(s => { const c = s ? counts[s]?.bills ?? 0 : all; return s && !c && status !== s ? null : <button key={s} aria-pressed={status === s} onClick={() => setStatus(s)}>{s ? invoiceStatuses[s].label : "All"}<b>{c.toLocaleString("en-IN")}</b></button>; })}</div>
    <Problem text={list.error} retry={list.reload}/><Problem text={list.problem}/>
    <div className={list.loading ? "ho-loading" : undefined} aria-busy={list.loading}>{!list.data ? !list.error && <Waiting what="invoices"/> : list.rows.length ? <table className="sd-money-table"><thead><tr><th>Invoice</th><th>Branch</th><th>Status</th><th>Amount</th></tr></thead><tbody>{list.rows.map(r => <tr key={r.id} className={r.status === "cancelled" ? "is-cancelled" : undefined}>
      <td><button className="sd-invoice" onClick={() => onSelect(r.id)}>{r.invoice || "No invoice number"}</button><small>{[r.customer, r.vehicle].filter(Boolean).join(" · ")}</small></td>
      <td>{name(r.branch_id)}<small>{r.advisor}</small></td>
      <td><span className={"sd-status " + invoiceStatuses[r.status].className}>{invoiceStatuses[r.status].label}</span><small>{longDate(r.day)}</small></td>
      <td className="sd-money">{r.amount === null ? r.status === "no_payment" ? "–" : "Not read" : money(r.amount)}{r.owed > 0 && r.owed !== r.amount && <small>{money(r.owed)} still owed</small>}</td></tr>)}</tbody></table> : <div className="sd-empty"><h3>No invoices found.</h3><p>{query || status || days.from || days.to ? "Try a different search or filter." : "Invoices appear here once advisors submit them."}</p></div>}
      {list.rows.length > 0 && list.rows.length < total && <div className="sd-show-more"><button className="sd-secondary" disabled={list.busy || list.loading} onClick={() => void list.showMore()}>{list.busy ? "Loading…" : "Show more"}</button></div>}
      {list.rows.length > 0 && <footer className="sd-ledger-footer"><span>Showing {list.rows.length.toLocaleString("en-IN")} of {plural(total, "invoice")}, newest first{!status && counts.cancelled ? ". The total leaves out cancelled ones" : ""}</span><strong>{money(billed)}</strong></footer>}</div>
  </section>;
}

const spans: [string, string, (today: string) => string][] = [["7", "Last 7 days", t => shiftDay(t, -6)], ["30", "Last 30 days", t => shiftDay(t, -29)], ["all", "Since each branch started", () => ""]];
function Missing({ branches, branch, today, onBranch }: { branches: Branch[]; branch: string; today: string; onBranch: (id: string) => void }) {
  const [span, setSpan] = useState("7"), [series, setSeries] = useState(""), [open, setOpen] = useState<string[]>([]), [shown, setShown] = useState(pageSize);
  const since = spans.find(s => s[0] === span)![2](today), list = useHead<MissingPage>({ view: "missing", branch, from: since }), name = (id: string) => branches.find(b => b.id === id)?.name ?? "", names = (ids: string[]) => ids.map(name).join(" or ");
  const groups = list.data?.groups ?? [], chosen = groups.some(g => g.series === series) ? series : "", rows = (list.data?.rows ?? []).filter(r => !chosen || r.series === chosen), gaps = gapRows(rows);
  const total = list.data?.total ?? 0, numbers = chosen ? groups.find(g => g.series === chosen)!.missing : total;
  const choose = (change: () => void) => { change(); setShown(pageSize); };
  const save = () => download(`Invoices not uploaded ${branch ? name(branch) : "all branches"} ${chosen} ${today}`, { name: "Not uploaded", columns: columns([["Invoice number", 20], ["Branch", 32], ["Type", 28], ["Invoiced from", 14], ["Invoiced to", 14], ["In whose drafts", 26]]), rows: rows.map((r): Cell[] => [r.invoice, names(r.branch_ids), r.type, { date: r.from }, { date: r.to }, r.draft_by]) });
  return <section className="ho-missing" aria-label="Missing invoices">
    <div className="sd-panel ho-explain"><FileSearch size={22}/><p>Invoice numbers run in order, so a number is listed here when a later one was uploaded but it was not. It may have been cancelled before upload, or belong to someone who does not use BillDesk yet, so ask the branch. It leaves this list once it is submitted.</p></div>
    <section className="sd-panel sd-ledger ho-list"><div className="sd-section-heading"><h2>{list.data ? `${plural(numbers, "number")} not uploaded` : "Not uploaded"}</h2><div className="sd-actions"><button className="sd-secondary" disabled={!rows.length || list.loading} onClick={save}><Download size={16}/>Download Excel</button></div></div>
      <div className="ho-filters"><BranchPicker branches={branches} value={branch} onChange={id => choose(() => { setSeries(""); onBranch(id); })}/><label>Invoiced in<select value={span} onChange={e => choose(() => setSpan(e.target.value))}>{spans.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label>Branch and type<select value={chosen} onChange={e => choose(() => setSeries(e.target.value))}><option value="">All types</option>{groups.map(g => <option key={g.series} value={g.series}>{[branch ? "" : names(g.branch_ids), g.type || "Other", g.series].filter(Boolean).join(" · ")} ({g.missing})</option>)}</select></label></div>
      <Problem text={list.error} retry={list.reload}/>
      {total > (list.data?.rows.length ?? 0) && <p className="sd-found-elsewhere">Showing the latest {list.data!.rows.length.toLocaleString("en-IN")} numbers. Choose a branch or fewer days to see the rest.</p>}
      <div className={list.loading ? "ho-loading" : undefined} aria-busy={list.loading}>{!list.data ? !list.error && <Waiting what="invoice numbers"/> : gaps.length ? <table className="sd-money-table ho-gaps"><thead><tr><th>Numbers not uploaded</th><th>Branch</th><th>Invoiced</th><th>Count</th></tr></thead><tbody>{gaps.slice(0, shown).map(g => { const first = g[0], all = open.includes(first.invoice), drafts = g.filter(m => m.draft_by); return <tr key={first.invoice}>
        <td><div className="ho-numbers">{(all ? g : g.slice(0, 12)).map((m: MissingInvoice) => <code key={m.invoice} className={m.draft_by ? "is-draft" : undefined}>{m.invoice}</code>)}{!all && g.length > 12 && <button className="ho-link" onClick={() => setOpen(o => [...o, first.invoice])}>Show {g.length - 12} more</button>}</div>{drafts.length > 0 && <small>{drafts.map(m => `${m.invoice} is in ${m.draft_by}’s drafts, not submitted`).join(". ")}.</small>}</td>
        <td>{names(first.branch_ids)}{first.branch_ids.length > 1 && <small>They share these numbers</small>}<small>{first.type || "Other"}</small></td><td>{between(first.from, first.to)}<small>After {first.after}</small></td><td className="sd-money">{g.length}</td></tr>; })}</tbody></table> : <div className="sd-empty"><h3>Nothing missing.</h3><p>No gaps in the invoice numbers for this choice.</p></div>}
        {gaps.length > shown && <div className="sd-show-more"><button className="sd-secondary" onClick={() => setShown(n => n + pageSize)}>Show more</button></div>}
        <footer className="sd-ledger-footer"><span>The newest numbers are checked once a later invoice is uploaded.</span></footer></div>
    </section></section>;
}

const methodOrder = ["Cash", "GPay", "Card", "Bank Transfer", "Cheque", "Demand Draft", "Other", "Insurer"];
function Payments({ branches, branch, today, start, onBranch, onSelect }: { branches: Branch[]; branch: string; today: string; start: Days; onBranch: (id: string) => void; onSelect: (id: string) => void }) {
  const [method, setMethod] = useState(""), [query, setQuery] = useState(""), [days, setDays] = useState<Days>(start);
  const list = usePages<PaymentPage, HeadPayment>({ view: "payments", branch, method, query, ...days }), methods = list.data?.methods ?? {}, name = (id: string) => branches.find(b => b.id === id)?.name ?? "";
  const sum = Object.values(methods).reduce((t, m) => ({ payments: t.payments + m.payments, amount: t.amount + m.amount }), { payments: 0, amount: 0 }), here = method ? methods[method] ?? { payments: 0, amount: 0 } : sum;
  const save = (rows: HeadPayment[]) => download(`Payments ${branch ? name(branch) : "all branches"} ${method} ${daysName(days, today)} ${query ? "search " + query.slice(0, 40) : ""}`, { name: "Payments",
    columns: columns([["Date", 12], ["Time", 11], ["Branch", 20], ["Invoice", 18], ["Customer", 30], ["Vehicle", 16], ["Method", 14], ["Typed as", 18], ["Reference number", 26], ["Recorded by", 24], ["Amount (Rs)", 16]]),
    rows: rows.map(r => [{ date: indiaDate(r.at) }, time(r.at), name(r.branch_id), r.invoice, r.customer, r.vehicle, r.method, r.typed === r.method ? null : typedMethod(r.typed), r.reference?.trim() || null, r.recorded_by, { paise: r.amount }]),
    total: ["Total", null, null, null, null, null, null, null, null, null, { paise: rows.reduce((n, r) => n + r.amount, 0) }] });
  return <section className="sd-panel sd-ledger ho-list" aria-label="Payments"><div className="sd-section-heading"><h2>{days.from && days.from === days.to ? longDate(days.from) : days.from || days.to ? between(days.from || days.to, days.to || today) : "All days"}</h2><div className="sd-actions"><button className="sd-secondary" disabled={!list.rows.length || list.busy || list.loading} onClick={() => void list.saveAll(save)}><Download size={16}/>{list.busy ? "Please wait…" : "Download Excel"}</button></div></div>
    <div className="ho-filters"><SearchBox label="Find a payment" placeholder="Reference, amount, invoice or vehicle" value={query} onSearch={setQuery}/><BranchPicker branches={branches} value={branch} onChange={onBranch}/><DayRange days={days} today={today} onChange={setDays}/></div>
    <div className="ho-chips is-money" role="group" aria-label="Show one payment method"><button aria-pressed={!method} onClick={() => setMethod("")}>All<b>{rupees(sum.amount)}</b></button>{methodOrder.filter(m => methods[m] || method === m).map(m => <button key={m} aria-pressed={method === m} onClick={() => setMethod(m)}>{m === "Insurer" ? "From insurers" : m}<b>{rupees(methods[m]?.amount ?? 0)}</b></button>)}</div>
    <Problem text={list.error} retry={list.reload}/><Problem text={list.problem}/>
    <div className={list.loading ? "ho-loading" : undefined} aria-busy={list.loading}>{!list.data ? !list.error && <Waiting what="payments"/> : list.rows.length ? <table className="sd-money-table"><thead><tr><th>Bill</th><th>Paid by</th><th>Recorded</th><th>Amount</th></tr></thead><tbody>{list.rows.map(r => <tr key={r.id}>
      <td><button className="sd-invoice" onClick={() => onSelect(r.bill_id)}>{r.invoice || "Open bill"}</button><small>{[r.customer, r.vehicle].filter(Boolean).join(" · ")}</small></td>
      <td><strong>{r.method}</strong>{r.typed !== r.method && <> <span className="sd-muted">typed as “{typedMethod(r.typed)}”</span></>}{r.reference?.trim() && <small>Ref {r.reference.trim()}</small>}{r.reversal && <small>Reversal</small>}</td>
      <td>{name(r.branch_id)}<small>{shortDate(indiaDate(r.at))}, {time(r.at)}{r.recorded_by ? " · " + r.recorded_by : ""}</small></td><td className="sd-money">{money(r.amount)}</td></tr>)}</tbody></table>
      : <div className="sd-empty"><h3>No payments found.</h3><p>{query ? "Nothing matches this search on these days." : "Nothing was recorded for this choice."}</p>{(days.from || days.to) && <button onClick={() => setDays({ from: "", to: "" })}>Look at all days</button>}</div>}
      {list.rows.length > 0 && list.rows.length < here.payments && <div className="sd-show-more"><button className="sd-secondary" disabled={list.busy || list.loading} onClick={() => void list.showMore()}>{list.busy ? "Loading…" : "Show more"}</button></div>}
      {list.rows.length > 0 && <footer className="sd-ledger-footer"><span>Showing {list.rows.length.toLocaleString("en-IN")} of {plural(here.payments, "payment")}, newest first</span><strong>{money(here.amount)}</strong></footer>}</div>
  </section>;
}

function Credit({ profile, branches, branch, onBranch, onSelect }: { profile: Staff; branches: Branch[]; branch: string; onBranch: (id: string) => void; onSelect: (id: string) => void }) {
  const list = useHead<Snapshot>({ view: "credit" });
  const snapshot = useMemo(() => { if (!list.data || !branch) return list.data; const here = new Set(list.data.staff.filter(p => p.branch_id === branch).map(p => p.id)); return { ...list.data, bills: list.data.bills.filter(b => here.has(b.uploaded_by ?? "")) }; }, [list.data, branch]);
  return <><div className="ho-filters is-alone"><BranchPicker branches={branches} value={branch} onChange={onBranch}/></div><Problem text={list.error} retry={list.reload}/>{snapshot ? <UnpaidCredit key={branch} snapshot={snapshot} actor={profile} onSelect={onSelect}/> : !list.error && <Waiting what="credit"/>}</>;
}

const noChange = () => Promise.resolve(false);
function BillWindow({ id, profile, onOpen, onClose }: { id: string; profile: Staff; onOpen: (id: string) => void; onClose: () => void }) {
  const { data, error, current, reload } = useHead<Snapshot>({ view: "bill", bill: id }), bill = current ? data?.bills.find(b => b.id === id) : undefined;
  const [pdf, setPdf] = useState<{ id: string; url?: string; error?: string }>({ id: "" }), made = useRef("");
  useEffect(() => () => { if (made.current) URL.revokeObjectURL(made.current); }, []);
  const shown = pdf.id === id ? pdf : undefined;
  const person = (who: string | null) => data?.staff.find(p => p.id === who)?.full_name ?? (who ? "Staff member" : "Deleted staff account");
  async function openPdf() {
    setPdf({ id });
    try {
      const file = await boundedRequest(async signal => { const response = await fetch(`/api/bills/${id}/pdf`, { signal }); if (!response.ok) throw new Error("PDF could not be opened. Please retry."); return response.blob(); });
      if (made.current) URL.revokeObjectURL(made.current);
      made.current = URL.createObjectURL(file); const url = made.current;
      setPdf(now => now.id === id ? { id, url } : now);
    } catch (e) { setPdf(now => now.id === id ? { id, error: e instanceof Error ? e.message : "PDF could not be opened. Please retry." } : now); }
  }
  return <DeskDialog title={bill ? bill.invoice_reference || "Bill details" : "Bill"} label="Bill details" closeLabel="Close bill details" onClose={onClose}>
    <Problem text={error} retry={reload}/>{!bill && !error && <Waiting what="this bill"/>}
    {bill && data && <><div className="sd-detail-heading"><h2>{bill.customer_name || "Customer not read"}</h2><p>{[data.branches?.find(b => b.id === data.staff.find(p => p.id === bill.uploaded_by)?.branch_id)?.name, bill.vehicle_no_display, "Submitted " + longDate(submittedDay(bill))].filter(Boolean).join(" · ")}</p></div>
      {shown && !shown.url && !shown.error && <p role="status">Loading PDF…</p>}<Problem text={shown?.error} retry={() => void openPdf()}/>
      {shown?.url && <div className="sd-pdf"><a href={shown.url} target="_blank" rel="noreferrer">Open original PDF in a new tab to print ↗</a><iframe title="Original bill PDF" src={shown.url}/></div>}
      <AccountsBill bill={bill} snapshot={data} state={accountsStateIn(bill, data)} others={data.bills} pdfLoading={Boolean(shown && !shown.url && !shown.error)} person={person} onViewPdf={() => void openPdf()} onOpenBill={onOpen} paymentForm={null}
        timeline={<BillTimeline bill={bill} snapshot={data} person={person}/>} replacement={<ReplacementNotice bill={bill} snapshot={data} onSelect={onOpen}/>}
        approval={!isSupportingNote(bill) && bill.settlement ? <ApprovalPanel key={bill.id} bill={bill} snapshot={data} actor={profile} busy={false} onSubmit={noChange} onViewBill={b => onOpen(b.id)}/> : null}/></>}
  </DeskDialog>;
}

type Page = "home" | "invoices" | "missing" | "credit" | "payments";
const pages: [Page, string, typeof FileText][] = [["home", "All branches", LayoutDashboard], ["invoices", "All invoices", FileText], ["missing", "Missing invoices", FileSearch], ["credit", "Unpaid credit", Users], ["payments", "Payments", Banknote]];
const blurbs: Record<Page, string> = { home: "", invoices: "Every bill submitted by any branch.", missing: "Numbers that were invoiced but never uploaded.", credit: "Approved credit that has not been paid.", payments: "Money recorded in BillDesk, to match with the bank." };
export function HeadOffice(props: { profile: Staff; signingOut: boolean; notice: string; onExpired: () => Promise<unknown>; onSignOut: () => void; feedback: ReactNode }) {
  const { onExpired } = props;
  const ask = useCallback<AskServer>(async (body, signal) => boundedRequest(async limit => {
    const response = await fetch("/api/head-office", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, limit]) : limit });
    // Checking the session again returns to the sign-in page.
    if (response.status === 401) void onExpired().catch(() => {});
    return readApiResponse(response);
  }), [onExpired]);
  return <Ask.Provider value={ask}><Workspace {...props}/></Ask.Provider>;
}
function Workspace({ profile, signingOut, notice, onSignOut, feedback }: { profile: Staff; signingOut: boolean; notice: string; onSignOut: () => void; feedback: ReactNode }) {
  const [page, setPage] = useState<Page>("home"), [branch, setBranch] = useState(""), [status, setStatus] = useState<InvoiceStatus | "">(""), [visit, setVisit] = useState(0), [bill, setBill] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("today"), [custom, setCustom] = useState<Days>({ from: "", to: "" }), [payDays, setPayDays] = useState<Days | null>(null);
  const today = indiaDate(), days = period === "custom" && custom.from && custom.to ? custom : periodDays(period === "custom" ? "today" : period, today);
  const overview = useHead<Overview>({ view: "overview", ...days }), { reload } = overview, rows = overview.data?.branches, here = rows?.find(b => b.id === branch);
  const branches = useMemo(() => (rows ?? []).map(b => ({ id: b.id, code: b.code, name: b.name })), [rows]);
  // Totals keep themselves up to date while the page is open and visible.
  useEffect(() => { const timer = setInterval(() => { if (!document.hidden && !document.querySelector("dialog[open]")) reload(); }, 60000); return () => clearInterval(timer); }, [reload]);
  const go: Go = (to, { branch: at = "", status: only = "", days: on } = {}) => { setPage(to); setBranch(at); setStatus(only); setPayDays(on ?? null); setVisit(n => n + 1); window.scrollTo({ top: 0 }); };
  const periodName = period === "custom" ? days.from === days.to ? shortDate(days.from) : between(days.from, days.to) : periodNames[period], title = page === "home" ? here ? here.name : "All branches" : pages.find(p => p[0] === page)![1];
  return <div className="sd-app ho-app">{feedback}
    <DeskSidebar><Brand/><span className="sd-eyebrow">Head office</span>
      <nav>{pages.map(([key, label, Icon]) => <button key={key} aria-current={page === key ? "page" : undefined} onClick={() => go(key)}><Icon size={19}/>{label}</button>)}</nav>
      <div className="sd-sidebar-bottom"><span className="sd-retained"><ShieldCheck size={18}/>View only</span><strong>{profile.full_name}</strong><small>{profile.staff_id} · Head office accounts</small><button className="sd-plain" disabled={signingOut} onClick={onSignOut}><LogOut size={16}/>Sign out</button></div></DeskSidebar>
    <main className="sd-main">
      <header className="ho-header"><div>{page === "home" && here && <button className="sd-plain ho-back" onClick={() => go("home")}><ChevronLeft size={17}/>All branches</button>}<h1>{title}{page === "home" && here && <StatusPill status={branchStatus(here, here.last_at && indiaDate(here.last_at), today)}/>}</h1>
        <p>{page !== "home" ? blurbs[page] : overview.data ? <>{here ? here.code + " · " : ""}As of {time(overview.data.as_of)}, updates every minute</> : "Loading…"}</p></div>
        {page === "home" ? <div className="ho-period"><div role="group" aria-label="Collected in">{(Object.keys(periodNames) as Period[]).map(p => <button key={p} aria-pressed={period === p} onClick={() => { if (p === "custom" && !custom.from) setCustom(days); setPeriod(p); }}>{periodNames[p]}</button>)}</div>
          {period === "custom" && <div className="ho-dates"><label>From<input type="date" required max={custom.to || today} value={custom.from} onChange={e => { if (e.target.value) setCustom(c => ({ ...c, from: e.target.value })); }}/></label><label>To<input type="date" required min={custom.from} max={today} value={custom.to} onChange={e => { if (e.target.value) setCustom(c => ({ ...c, to: e.target.value })); }}/></label></div>}</div>
          : <button className="sd-secondary" onClick={() => { overview.reload(); setVisit(n => n + 1); }}>Refresh</button>}</header>
      {notice && <div className="sd-notice" role="status">{notice}</div>}<Problem text={overview.error} retry={overview.reload}/>
      {!rows ? !overview.error && <Waiting what="branches"/> : page === "home" ? <div className={overview.current ? undefined : "ho-loading"}>{here ? <BranchPage branch={here} period={periodName} days={days} today={today} branches={branches} go={go} onSelect={setBill}/> : <Home rows={rows} period={periodName} days={days} today={today} go={go}/>}</div>
        : page === "invoices" ? <InvoiceList key={visit} branches={branches} branch={branch} today={today} start={status} onBranch={setBranch} onSelect={setBill}/>
        : page === "missing" ? <Missing key={visit} branches={branches} branch={branch} today={today} onBranch={setBranch}/>
        : page === "credit" ? <Credit key={visit} profile={profile} branches={branches} branch={branch} onBranch={setBranch} onSelect={setBill}/>
        : <Payments key={visit} branches={branches} branch={branch} today={today} start={payDays ?? { from: today, to: today }} onBranch={setBranch} onSelect={setBill}/>}
    </main>
    {bill && <BillWindow id={bill} profile={profile} onOpen={setBill} onClose={() => setBill(null)}/>}
  </div>;
}

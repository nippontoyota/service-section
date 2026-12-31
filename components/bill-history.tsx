"use client";
import { useEffect, useState } from "react";
import { ChevronRight, ShieldCheck } from "lucide-react";
import type { Audit, DeskBill, Snapshot } from "@/lib/desk";
import { requestJson } from "@/lib/operation";
import { BillTimeline, dateTime, settlementAudit } from "./desk-parts";

const failed = (e: unknown) => e instanceof Error ? e.message : "Could not load this. Please retry.";
// Read when a bill is opened; the workspace itself no longer carries every bill's history.
export function BillHistory({ bill, snapshot, person }: { bill: DeskBill; snapshot: Snapshot; person: (id: string | null) => string }) {
  const [turn, setTurn] = useState(0), [answer, setAnswer] = useState<{ key: string; audit?: Audit[]; people?: Record<string, string>; error?: string }>({ key: "" }), key = bill.id + ":" + snapshot.as_of + ":" + turn;
  useEffect(() => {
    let left = false;
    requestJson("/api/desk?history=" + bill.id).then(r => { if (!left) setAnswer({ key, ...r }); }).catch(e => { if (!left) setAnswer({ key, error: failed(e) }); });
    return () => { left = true; };
  }, [bill.id, key]);
  if (answer.key === key && answer.error) return <p className="sd-warning" role="alert">{answer.error} <button onClick={() => setTurn(n => n + 1)}>Retry</button></p>;
  if (answer.audit && answer.key.startsWith(bill.id)) return <BillTimeline bill={bill} snapshot={{ ...snapshot, audit: answer.audit }} person={id => (id && answer.people?.[id]) || person(id)}/>;
  return <p className="sd-muted" role="status">Loading history…</p>;
}

export function ActivityLog({ person, onOpen }: { person: (id: string | null) => string; onOpen: (id: string) => void }) {
  const [rows, setRows] = useState<Audit[] | null>(null), [more, setMore] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(""), [turn, setTurn] = useState(0);
  const page = async (last?: Audit) => (await requestJson("/api/desk?activity=1" + (last ? `&at=${encodeURIComponent(last.created_at)}&id=${last.id}` : ""))).audit as Audit[];
  useEffect(() => {
    let left = false;
    page().then(found => { if (!left) { setRows(found); setMore(found.length === 100); setError(""); } }).catch(e => { if (!left) setError(failed(e)); });
    return () => { left = true; };
  }, [turn]);
  async function showMore() {
    setBusy(true); setError("");
    try { const found = await page(rows!.at(-1)); setRows([...rows!, ...found]); setMore(found.length === 100); } catch (e) { setError(failed(e)); } finally { setBusy(false); }
  }
  return <section className="sd-panel"><h2>Staff activity</h2>
    {error && <p className="sd-warning" role="alert">{error} <button onClick={() => rows ? void showMore() : setTurn(n => n + 1)}>Retry</button></p>}
    {!rows ? !error && <p role="status">Loading activity…</p> : rows.length ? rows.map(a => <div className="sd-audit-row" key={a.id}><ShieldCheck size={17}/><div><strong>{a.action.replaceAll("_"," ")} · {person(a.actor_id)}</strong><small>{dateTime(a.created_at)}{a.detail.reason ? " · " + String(a.detail.reason) : ""}{settlementAudit(a.detail) ? " · " + settlementAudit(a.detail) : ""}</small></div>{a.bill_id && <button onClick={() => onOpen(a.bill_id!)}>Open bill <ChevronRight size={14}/></button>}</div>) : <p>No activity recorded yet.</p>}
    {rows && rows.length > 0 && more && <div className="sd-show-more"><button className="sd-secondary" disabled={busy} onClick={() => void showMore()}>{busy ? "Loading…" : "Show more"}</button></div>}
  </section>;
}

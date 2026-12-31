"use client";
import { useEffect, useRef, useState } from "react";
import { Brand } from "./desk-brand";
import type QrScanner from "qr-scanner";
import { gateCodeFromLink, isChassis, type GatePass } from "@/lib/gate-pass";
import { normalizeVehicle, entryPurposes, purposeLabel, type EntryPurpose, type GateEntry } from "@/lib/gate-entries";
import { requestJson, RequestTimeoutError } from "@/lib/operation";
import { OperationDialog, OperationStatus, useOperation } from "./operation-feedback";
import "./service-desk.css";
import "./security-workspace.css";

export function SecurityWorkspace({ origin, code: opened }: { origin: string; code?: string }) {
 // Set by the page address, or by a scan here without loading another page.
 const [code, setCode] = useState(opened);
 const feedback = useOperation();
 const uncertain = useRef(false);
 const video = useRef<HTMLVideoElement>(null);
 const scanner = useRef<QrScanner | null>(null);
 const stopped = useRef(false);
 const inFlight = useRef(false);
 const [scanning, setScanning] = useState(false);
 const [error, setError] = useState("");
 const [pass, setPass] = useState<GatePass | null>(null);
 const [busy, setBusy] = useState(Boolean(opened));
 const [confirmed, setConfirmed] = useState(false);
 const [signingOut, setSigningOut] = useState(false);
 const [logoutUncertain, setLogoutUncertain] = useState(false);
 const logoutLock = useRef(false);
 // Entry/exit is a plain client-side toggle -- no navigation, no network call,
 // so flipping it is instant regardless of how busy the server is.
 const [mode, setMode] = useState<"exit" | "entry">("exit");
 const [vehicleInput, setVehicleInput] = useState("");
 const [entryBusy, setEntryBusy] = useState(false);
 const [entryNote, setEntryNote] = useState("");
 const vehicleField = useRef<HTMLInputElement>(null);
 const [openEntries, setOpenEntries] = useState<GateEntry[]>([]);
 const [entriesLoading, setEntriesLoading] = useState(false);
 const [search, setSearch] = useState("");
 const [exitingId, setExitingId] = useState("");
 async function loadOpenEntries(term = "") {
  setEntriesLoading(true);
  try { setOpenEntries(await requestJson("/api/gate-entries" + (term ? "?search=" + encodeURIComponent(term) : ""))); }
  catch { /* Leaves the previous list visible; the retry button covers a hard failure. */ }
  finally { setEntriesLoading(false); }
 }
 useEffect(() => { if (!code && mode === "exit") void loadOpenEntries(search); }, [code, mode]); // eslint-disable-line react-hooks/exhaustive-deps
 async function logEntry(purpose: EntryPurpose) {
  if (entryBusy) return;
  let vehicle: string;
  try { vehicle = normalizeVehicle(vehicleInput); } catch (e) { setEntryNote((e as Error).message); return; }
  setEntryBusy(true); setEntryNote("");
  try {
   await requestJson("/api/gate-entries", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vehicle, purpose }) }, true);
   setEntryNote(`${vehicle} logged · ${purposeLabel[purpose]} · ${new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}`);
   setVehicleInput(""); vehicleField.current?.focus();
  } catch (e) { setEntryNote(e instanceof Error ? e.message : "Could not log entry. Retry."); }
  finally { setEntryBusy(false); }
 }
 async function markExited(entry: GateEntry) {
  if (exitingId) return;
  setExitingId(entry.id);
  try {
   await requestJson("/api/gate-entries/" + entry.id + "/mark-exit", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, true);
   setOpenEntries(current => current.filter(e => e.id !== entry.id));
  } catch (e) { setEntryNote(e instanceof Error ? e.message : "Could not mark exited. Retry."); }
  finally { setExitingId(""); }
 }
 // The scanner is fetched ahead, so the camera opens as soon as it is asked for.
 useEffect(() => { void import("qr-scanner").catch(() => {}); return () => { stopped.current = true; scanner.current?.destroy(); }; }, []);
 async function check(confirm = false) {
  if (!code || inFlight.current || (confirm && uncertain.current)) return;
  if (!feedback.begin(confirm ? "Confirming vehicle exit…" : "Verifying gate pass…", undefined, "inline")) return;
  inFlight.current = true; setBusy(true); setError(""); setPass(null);
  try {
   const result = await requestJson("/api/gate-passes/" + (confirm ? "confirm-exit" : "verify"), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }), cache: "no-store",
   }, confirm);
   uncertain.current = false;
   setPass(result); setConfirmed(Boolean(result.confirmed));
   const success = confirm ? result.confirmed === true : result.status === "Valid";
   await feedback.finish(success ? "success" : "failure", success ? confirm ? "Vehicle exit confirmed" : "Gate pass verified" : result.status || "Unable to verify", success ? undefined : "This pass does not authorize a new vehicle exit.", "fullscreen");
  } catch (e) {
   if (e instanceof RequestTimeoutError && e.write) uncertain.current = true;
   const message = e instanceof RequestTimeoutError ? e.message : "Unable to verify—retry";
   setError(message); setConfirmed(false);
   await feedback.finish("failure", uncertain.current ? "Exit result uncertain" : "Unable to verify", message);
  } finally { inFlight.current = false; setBusy(false); }
 }
 useEffect(() => {
  if (!code) return;
  // Navigation verifies only; it can never confirm an exit.
  const timer = setTimeout(() => void check(), 0);
  return () => clearTimeout(timer);
  // Verification runs once for this route. Button retries use the same operation lock.
  // eslint-disable-next-line react-hooks/exhaustive-deps
 }, [code]);
 function accept(value: string) {
  scanner.current?.stop(); setScanning(false);
  const parsed = gateCodeFromLink(value, origin);
  if (!parsed) { setError("Invalid QR code. Try scanning again."); return; }
  // A refresh still opens this pass, and the check below starts at once.
  window.history.replaceState(null, "", "/security/verify/" + parsed);
  setBusy(true); setCode(parsed);
 }
 // Back to scanning with the camera already starting.
 function next() {
  if (inFlight.current) return;
  uncertain.current = false; setPass(null); setConfirmed(false); setError(""); setCode(undefined);
  window.history.replaceState(null, "", "/security");
  setTimeout(() => void start(), 0);
 }
 async function start() {
  setError(""); setScanning(true); stopped.current = false;
  try {
   const { default: Scanner } = await import("qr-scanner");
   if (stopped.current || !video.current) return;
   scanner.current?.destroy();
   let found = false;
   scanner.current = new Scanner(video.current, result => {
    if (found) return;
    found = true; accept(result.data);
   }, { preferredCamera: "environment", returnDetailedScanResult: true, highlightScanRegion: true });
   await scanner.current.start();
   if (stopped.current) scanner.current.destroy();
  } catch { scanner.current?.destroy(); scanner.current = null; setScanning(false); setError("Camera unavailable. Paste the customer's BillDesk gate-pass link below."); }
 }
 async function logout() {
  if (logoutLock.current || logoutUncertain) return;
  if (!feedback.begin("Signing out…")) return;
  logoutLock.current = true; setSigningOut(true); setError("");
  stopped.current = true; scanner.current?.stop(); setScanning(false);
  try {
   await requestJson("/api/auth/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
   await feedback.finish("success", "Signed out");
   window.location.assign("/");
  } catch (e) {
   const message = e instanceof Error ? e.message : "Could not sign out. Retry.";
   logoutLock.current = false; setSigningOut(false); setError(message);
   if (e instanceof RequestTimeoutError) setLogoutUncertain(true);
   await feedback.finish("failure", "Sign-out could not be confirmed", message);
  }
 }
 return <main className="sd-app gate-security"><OperationDialog operation={feedback.operation} onDismiss={feedback.dismiss}/><section className="gate-card"><OperationStatus operation={feedback.operation}/>
  <header><Brand/><button disabled={signingOut || logoutUncertain} onClick={() => void logout()}>Sign out</button></header>
  {!code && <div className="gate-mode-toggle" role="group" aria-label="Vehicle entry or exit">
   <button aria-pressed={mode === "exit"} className={mode === "exit" ? "sd-primary" : "sd-secondary"} onClick={() => { setMode("exit"); setEntryNote(""); }}>Vehicle exiting</button>
   <button aria-pressed={mode === "entry"} className={mode === "entry" ? "sd-primary" : "sd-secondary"} onClick={() => { setMode("entry"); setEntryNote(""); }}>Vehicle entering</button>
  </div>}
  <p className="sd-eyebrow">{code ? "SECURITY · VEHICLE EXIT" : mode === "entry" ? "SECURITY · VEHICLE ENTRY" : "SECURITY · VEHICLE EXIT"}</p>
  <h1>{code ? "Check vehicle" : mode === "entry" ? "Log vehicle entry" : "Scan gate pass"}</h1>
  {error && <p role="alert" className="sd-warning">{error}</p>}
  {logoutUncertain && <button onClick={() => window.location.reload()}>Refresh status</button>}
  {code ? <>
   {!pass && !error && <p role="status">Verifying…</p>}
   {pass && <div aria-live="polite">
    <p className={"gate-result " + (pass.status === "Valid" || confirmed ? "gate-valid" : "")}>{confirmed ? "Exit confirmed" : pass.status}</p>
    {pass.customerName && <>{isChassis(pass) && <p>No number plate · chassis number</p>}<h2 className="gate-registration">{pass.vehicle || pass.customerName}</h2>{pass.vehicle ? <p>{pass.customerName}</p> : <p>Counter sale · no vehicle recorded</p>}<dl><dt>Pass number</dt><dd>GP-{String(pass.number || "").padStart(6, "0")}</dd><dt>Issued by</dt><dd>{pass.issuedBy || pass.issuer}</dd>{pass.exitAt && <><dt>Exit recorded</dt><dd>{new Date(pass.exitAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</dd></>}</dl></>}
    {pass.status === "Valid" && !busy && <><p>{isChassis(pass) ? "This vehicle has no number plate yet. Compare this chassis number with the one on the vehicle before confirming." : pass.vehicle ? "Compare this registration with the physical vehicle before confirming." : "No vehicle registration recorded for this pass — confirm the customer before allowing exit."}</p><button className="sd-primary" onClick={() => void check(true)}>Confirm exit</button></>}
   </div>}
   {!confirmed && <button disabled={busy} className="sd-secondary" onClick={() => void check()}>{busy ? "Checking…" : "Retry verification"}</button>}
   <button className={"gate-next " + (confirmed ? "sd-primary" : "sd-secondary")} disabled={busy} onClick={next}>Scan next vehicle</button>
  </> : mode === "entry" ? <>
   <p>Enter the registration, then tap why the vehicle is here — this logs the entry immediately.</p>
   <input ref={vehicleField} autoFocus value={vehicleInput} onChange={e => setVehicleInput(e.target.value)} placeholder="e.g. KL07AB1234" disabled={entryBusy}
    onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}/>
   <div className="gate-purpose-buttons">
    {entryPurposes.map(purpose => <button key={purpose} className="sd-primary" disabled={entryBusy || !vehicleInput.trim()} onClick={() => void logEntry(purpose)}>{purposeLabel[purpose]}</button>)}
   </div>
   {entryNote && <p role="status" className="gate-note">{entryNote}</p>}
  </> : <>
   <p>Scan the customer’s QR code, then compare the vehicle before confirming exit.</p>
   <video ref={video} muted playsInline className={scanning ? "" : "gate-hidden"}/>
   <button className="sd-primary" disabled={scanning} onClick={() => void start()}>Scan QR</button>
   {scanning && <button onClick={() => { stopped.current = true; scanner.current?.stop(); setScanning(false); }}>Stop camera</button>}
   <section className="gate-entries-section">
    <h2>Sales &amp; Others — mark exited</h2>
    <form onSubmit={e => { e.preventDefault(); void loadOpenEntries(search); }}><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by registration"/><button className="sd-secondary">Search</button></form>
    {entryNote && <p role="status" className="gate-note">{entryNote}</p>}
    {entriesLoading && !openEntries.length && <p role="status">Loading…</p>}
    {!entriesLoading && !openEntries.length && <p className="gate-note">No sales or others vehicles currently inside.</p>}
    <ul className="gate-entries-list">{openEntries.map(entry => <li key={entry.id}>
     <span><strong>{entry.vehicle}</strong><small>{purposeLabel[entry.purpose]} · in {new Date(entry.entered_at).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}</small></span>
     <button disabled={Boolean(exitingId)} onClick={() => void markExited(entry)}>{exitingId === entry.id ? "Marking…" : "Mark exited"}</button>
    </li>)}</ul>
   </section>
  </>}
 </section></main>;
}

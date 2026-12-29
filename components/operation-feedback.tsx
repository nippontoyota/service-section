"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, CircleAlert } from "lucide-react";
import { uploadPercent, type OperationFile, type OperationState } from "@/lib/operation";
import { ToyotaEmblem } from "./desk-brand";

export function useOperation() {
  const [operation, setOperation] = useState<OperationState | null>(null);
  const lock = useRef(false);
  function begin(text: string, total?: number, display: "fullscreen" | "inline" = "fullscreen") {
    if (lock.current) return false;
    lock.current = true;
    setOperation({ outcome: "pending", text, display, ...(total === undefined ? {} : { completed: 0, total }) });
    return true;
  }
  function progress(text: string, completed?: number, total?: number, files?: OperationState["files"]) {
    setOperation(current => ({ outcome: "pending", text, completed, total, files, display: current?.display }));
  }
  // Success shows where the work was shown, unless a full screen is asked for. Failures always take the full screen.
  async function finish(outcome: "success" | "failure", text: string, detail?: string, display?: "fullscreen" | "inline") {
    setOperation(current => outcome === "failure" ? { outcome, text, detail, display: "fullscreen" }
      : { outcome, text, detail, display: display ?? current?.display, completed: current?.total, total: current?.total, files: current?.files });
    if (outcome === "success") {
      await new Promise(resolve => setTimeout(resolve, 800));
      setOperation(null);
    }
    lock.current = false;
  }
  return { operation, lock, begin, progress, finish, dismiss: () => setOperation(null) };
}

function useSlow(pending: boolean, after: number) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setSlow(true), after);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [pending, after]);
  return slow;
}

// Without a value the bar keeps sliding: the work is going on, but nothing says how far it is.
function OperationBar({ label, value }: { label: string; value?: number }) {
  return <div className="sd-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100}
    aria-valuenow={value === undefined ? undefined : Math.floor(value)} data-moving={value === undefined || undefined} data-done={value === 100 || undefined}>
    <span style={value === undefined ? undefined : { transform: `scaleX(${value / 100})` }}/>
  </div>;
}

// The bars move on their own between answers from the server, so they are kept out of the
// announced text: a screen reader hears each finished PDF, not every percent.
function UploadProgress({ files, done }: { files: OperationFile[]; done: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (done) return;
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, [done]);
  const percent = done ? 100 : uploadPercent(files, now);
  return <>
    <div className="sd-operation-progress">
      <strong aria-hidden="true">{Math.floor(percent)}%</strong>
      <OperationBar label="Uploading and reading PDFs" value={percent}/>
    </div>
    <ul className="sd-operation-files" tabIndex={0} aria-label="PDF processing status">{files.map(file => <li key={file.id}>
      <span>{file.name}</span>
      <small>{({ selected: "Waiting…", uploading: `Uploading · ${file.progress}%`, reading: "Reading bill details…", ready: "Ready for review", failed: "Failed · retry after processing", submitting: "Submitting…" })[file.state]}</small>
      {(file.state === "uploading" || file.state === "reading") && <OperationBar label={(file.state === "reading" ? "Reading " : "Uploading ") + file.name} value={uploadPercent([file], now)}/>}
    </li>)}</ul>
  </>;
}

export function OperationDialog({ operation, onDismiss }: { operation: OperationState | null; onDismiss?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const previous = useRef<HTMLElement | null>(null);
  const parentDialog = useRef<HTMLDialogElement | null>(null);
  const outcome = operation?.display === "inline" ? undefined : operation?.outcome;
  const slow = useSlow(outcome === "pending", 15_000);
  useEffect(() => {
    const node = dialog.current;
    if (outcome && node && !node.open) {
      previous.current = document.activeElement as HTMLElement | null;
      parentDialog.current = previous.current?.closest("dialog") ?? null;
      node.showModal();
    }
    if (!outcome && node?.open) {
      node.close();
      if (previous.current?.isConnected) previous.current.focus();
      else if (parentDialog.current?.open) parentDialog.current.querySelector<HTMLButtonElement>(".sd-dialog-close")?.focus();
    }
  }, [outcome]);
  useEffect(() => () => dialog.current?.close(), []);
  return <dialog ref={dialog} tabIndex={-1} onKeyDown={event => { if (event.key === "Tab" && outcome !== "failure") { event.preventDefault(); (dialog.current?.querySelector<HTMLElement>(".sd-operation-files") ?? dialog.current)?.focus(); } }} className="sd-auth-transition sd-operation" data-outcome={outcome} aria-labelledby={title}
    onCancel={event => { event.preventDefault(); if (outcome === "failure") onDismiss?.(); }}>
    <div className="sd-auth-content">
      <ToyotaEmblem/>
      <div role={outcome === "failure" ? "alert" : "status"} aria-live="polite" aria-atomic="true">
        {outcome === "success" && <Check className="sd-operation-tick" size={44} aria-hidden="true"/>}
        {outcome === "failure" && <CircleAlert size={36} aria-hidden="true"/>}
        <h1 id={title}>{operation?.text}</h1>
        {operation?.files && <p>{operation.completed} / {operation.total} PDFs ready for review</p>}
        {operation?.detail && <p>{operation.detail}</p>}
        {slow && outcome === "pending" && <p>Still working. Please keep this page open.</p>}
      </div>
      {operation?.files && <UploadProgress files={operation.files} done={outcome === "success"}/>}
      {outcome === "failure" && <button autoFocus className="sd-secondary" onClick={onDismiss}>Continue</button>}
      <span className="sd-auth-caption">NIPPON TOYOTA · SERVICE WORKSPACE</span>
    </div>
  </dialog>;
}

export function OperationStatus({ operation }: { operation: OperationState | null }) {
  const outcome = operation?.display === "inline" && operation.outcome !== "failure" ? operation.outcome : undefined;
  const slow = useSlow(outcome === "pending", 8_000);
  if (!operation || !outcome) return null;
  const done = outcome === "success", counted = !done && operation.total !== undefined && operation.total > 1;
  return <div className="sd-operation-dock"><div className="sd-operation-inline" data-outcome={outcome}>
    <div role="status" aria-live="polite">
      <p>{done && <Check className="sd-operation-tick" size={18} aria-hidden="true"/>}{operation.text}</p>
      {counted && <small>{operation.completed} of {operation.total} bills submitted</small>}
      {slow && !done && <small>Still working. Please keep this page open.</small>}
    </div>
    <OperationBar label={operation.text} value={done ? 100 : counted ? (operation.completed ?? 0) / operation.total! * 100 : undefined}/>
  </div></div>;
}

"use client";
import { useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import type { Staff } from "@/lib/desk";
import { disablePhone, enablePhone, getsNotifications, loadPushKey, syncPhone, type PhoneState } from "@/lib/phone-notifications";

const hiddenKey = "billdesk-notifications-hidden";
const hidden = () => { try { return localStorage.getItem(hiddenKey) === "1"; } catch { return false; } };
const setHidden = (on: boolean) => { try { if (on) localStorage.setItem(hiddenKey, "1"); else localStorage.removeItem(hiddenKey); } catch { /* It is only a preference. */ } };

// Where this phone stands for the person signed in. Kept in the page so the menu and the panel agree.
export function usePhoneNotifications(profile: Staff | null, billSide: boolean, demo: boolean) {
  const [state, setState] = useState<PhoneState | null>(null), [shown, setShown] = useState(false);
  const key = useRef<Uint8Array<ArrayBuffer> | null>(null);
  // On "My bills" the account is still the leader's, so the phone stays theirs.
  const id = profile && !profile.must_change_password && !demo ? profile.bills_for || profile.id : null;
  const eligible = Boolean(profile && (billSide || getsNotifications(profile)));
  useEffect(() => {
    if (!id) return;
    let stale = false;
    void (async () => {
      if (eligible) key.current = await loadPushKey();
      const next = await syncPhone(eligible, key.current ?? undefined);
      if (!stale) { setState(next); setShown(next !== "on" && next !== "unsupported" && !hidden()); }
    })().catch(() => { if (!stale) setState(null); });
    return () => { stale = true; };
  }, [id, eligible]);
  const offered = eligible && !billSide && state !== null && state !== "unsupported";
  return { state, setState, shown: offered && shown, setShown, offered, key };
}
export type PhoneNotifications = ReturnType<typeof usePhoneNotifications>;

export function NotificationMenuButton({ phone }: { phone: PhoneNotifications }) {
  return phone.offered ? <button className="sd-plain" onClick={() => { phone.setShown(true); window.scrollTo({ top: 0 }); }}><Bell size={16}/>{phone.state === "on" ? "Notifications on" : "Turn on notifications"}</button> : null;
}

export function NotificationPanel({ phone, cancelsOnly }: { phone: PhoneNotifications; cancelsOnly: boolean }) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  if (!phone.shown) return null;
  const { state, setState, setShown, key } = phone;
  const run = async (task: () => Promise<string>) => {
    setBusy(true); setMessage("");
    try { setMessage(await task()); } catch (e) { setMessage(e instanceof Error && e.name === "Error" ? e.message : "This phone could not turn notifications on. Check its internet connection and try again."); }
    finally { setBusy(false); }
  };
  const turnOn = () => run(async () => {
    if (!key.current) { key.current = await loadPushKey(); return "Ready. Tap Turn on notifications again."; }
    const result = await enablePhone(key.current); setState(result.state);
    if (result.state !== "on") return result.state === "off" ? "Notifications were not allowed. Tap the button again and choose Allow." : "";
    setHidden(false);
    return result.sent ? "A test notification is on its way to this phone." : "Notifications are on, but the test could not be sent. New requests may still arrive.";
  });
  const turnOff = () => run(async () => { await disablePhone(); setState("off"); setHidden(true); return "Notifications are off on this phone."; });
  const close = () => { if (state !== "on") setHidden(true); setShown(false); };
  const what = cancelsOnly ? "a bill needs cancelling" : "a request needs your approval or a bill needs cancelling";
  return <section className="sd-panel sd-phone-panel" aria-label="Phone notifications"><Bell size={22} aria-hidden="true"/>
    <div><h2>{state === "on" ? "Notifications are on" : "Get notified on this phone"}</h2>
      {state === "on" ? <p>This phone tells you when {what}. Signing out stops it.</p>
        : state === "add-to-home" ? <><p>BillDesk can tell you when {what}. On an iPhone or iPad, add it to the Home Screen first:</p><ol><li>Open this page in Safari and tap Share.</li><li>Choose <strong>Add to Home Screen</strong>, then Add.</li><li>Open BillDesk from the new icon, sign in, and tap Turn on notifications.</li></ol><p className="sd-muted">This needs iOS 16.4 or newer.</p></>
        : state === "blocked" ? <p>Notifications are blocked for BillDesk on this phone. Allow them for BillDesk in the phone&apos;s settings, then open BillDesk again.</p>
        : <p>BillDesk can tell you when {what}, even when it is closed.</p>}
      {message && <p role="status"><strong>{message}</strong></p>}
      <div className="sd-actions">{state === "off" && <button className="sd-primary" disabled={busy} onClick={() => void turnOn()}>{busy ? "Turning on…" : "Turn on notifications"}</button>}
        {state === "on" && <button disabled={busy} onClick={() => void turnOff()}>{busy ? "Turning off…" : "Turn off on this phone"}</button>}
        <button disabled={busy} onClick={close}>{state === "on" || message ? "Close" : "Not now"}</button></div>
    </div></section>;
}

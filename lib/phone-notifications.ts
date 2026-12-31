import { isUploaderRole, canApprove, type Staff } from "./desk";

// Mirrors push_eligible in 202612310003_cars_by_vin_and_advisor_alerts.sql. The server decides; this only
// chooses who is offered notifications.
export const getsNotifications = (staff: Staff) => isUploaderRole(staff.role) || staff.role === "bp_team_leader" || (staff.role === "team_leader" && canApprove(staff));
// iPhones and iPads only allow notifications for a site opened from the Home Screen. An iPad calls itself a Mac.
export const isApplePhone = (agent: string, touchPoints: number) => /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && touchPoints > 1);
export type PhoneState = "on" | "off" | "blocked" | "add-to-home" | "unsupported";

const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const subscription = async () => (await navigator.serviceWorker.getRegistration("/"))?.pushManager.getSubscription() ?? null;
const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) => { if (!a) return true; const x = new Uint8Array(a); return x.length === b.length && x.every((v, i) => v === b[i]); };
export const keyBytes = (key: string) => Uint8Array.from(atob(key.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));

async function call(body?: unknown) {
  const response = await fetch("/api/push", { method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || "Notifications are unavailable. Please retry.");
  return result as { key?: string; enabled?: boolean; sent?: boolean };
}
export const loadPushKey = async () => keyBytes((await call()).key!);

// Run on every sign-in, by everyone: it hands this phone to the person now using it, or takes it off
// a leader when somebody who gets no notifications signs in.
export async function syncPhone(eligible: boolean, key?: Uint8Array<ArrayBuffer>): Promise<PhoneState> {
  if (!supported()) return isApplePhone(navigator.userAgent, navigator.maxTouchPoints) && !window.matchMedia("(display-mode: standalone)").matches ? "add-to-home" : "unsupported";
  let current = await subscription();
  if (current && eligible && key && !sameKey(current.options.applicationServerKey, key)) {
    await current.unsubscribe();
    current = Notification.permission === "granted" ? await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }) : null;
  }
  if (current && Notification.permission === "granted") {
    if ((await call({ action: "sync", phone: current })).enabled) return "on";
    await current.unsubscribe();
  }
  return Notification.permission === "denied" ? "blocked" : "off";
}
// Must start from a tap: phones refuse to ask for permission otherwise.
export async function enablePhone(key: Uint8Array<ArrayBuffer>): Promise<{ state: PhoneState; sent: boolean }> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return { state: permission === "denied" ? "blocked" : "off", sent: false };
  await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  const phone = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  try {
    const result = await call({ action: "enable", phone });
    if (!result.enabled) throw new Error("This account does not approve requests or cancel bills, so it gets no notifications.");
    return { state: "on", sent: result.sent === true };
  } catch (error) { await phone.unsubscribe().catch(() => {}); throw error; }
}
export async function disablePhone(tellServer = true) {
  if (!supported()) return;
  const current = await subscription();
  if (!current) return;
  if (tellServer) await call({ action: "remove", endpoint: current.endpoint });
  await current.unsubscribe();
}

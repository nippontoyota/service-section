import { money } from "./desk";
import type { createServiceClient } from "./supabase-server";
import { pushKey, sendPush, type PushMessage, type PushPhone } from "./web-push";

type Service = ReturnType<typeof createServiceClient>;
export const serverPushKey = () => pushKey(process.env.GATE_PASS_SIGNING_SECRET);

// These show on a locked phone, so they never carry the customer's name, phone number or vehicle.
export const requestMessage = (r: { kind: string; amount_paise: number | null; by: string; bill_id: string }, id: string): PushMessage => ({
  title: r.kind === "insurance" ? "Insurance approval needed" : "Credit approval needed", body: (r.amount_paise ? money(r.amount_paise) + ", from " : "From ") + r.by, tag: id, bill: r.bill_id });
export const cancellationMessage = (r: { reference: string | null; by: string; bill_id: string }): PushMessage => ({
  title: "Cancellation requested", body: (r.reference || "A bill") + ", from " + r.by, tag: r.bill_id, bill: r.bill_id });

type Settled = { bills: number; reference: string | null; bill_id: string; amount_paise?: number };
export const decisionMessage = (r: { state: string; kind: string; bill_id: string }, id: string): PushMessage => ({
  title: `${r.kind === "insurance" ? "Insurance" : "Credit"} request ${r.state}`, body: r.state === "approved" ? "The cashier can go ahead." : "Open it to see why and send it again.", tag: id, bill: r.bill_id });
const which = (r: Settled) => r.bills > 1 ? r.bills + " bills" : r.reference || "Your bill";
export const paidMessage = (r: Settled): PushMessage => ({ title: r.bills > 1 ? "Bills paid" : "Bill paid", body: which(r) + (r.amount_paise ? ", " + money(r.amount_paise) : ""), tag: "paid-" + r.bill_id, bill: r.bill_id });
export const leftMessage = (r: Settled): PushMessage => ({ title: "Car has left", body: which(r) + " went out through the gate.", tag: "left-" + r.bill_id, bill: r.bill_id });
export const reminderMessage = (r: { by: string }, id: string): PushMessage => ({ title: "Your bill is needed", body: r.by + " is waiting for your department's bill. Open BillDesk to see which car.", tag: "remind-" + id });

export async function sendToPhones(service: Service, phones: PushPhone[], message: PushMessage) {
  if (!phones.length) return 0;
  const pair = serverPushKey(), subject = process.env.BILLDESK_PUBLIC_URL || "https://billdesk-rho.vercel.app";
  const results = await Promise.all(phones.map(phone => sendPush(phone, message, pair, subject)));
  const gone = phones.filter((_, i) => results[i] === "gone").map(p => p.endpoint);
  if (gone.length) await service.from("push_subscriptions").delete().in("endpoint", gone);
  return results.filter(r => r === "sent").length;
}
// Run after the advisor has their answer. A notification that fails must never fail the request itself.
export async function notifyRequest(service: Service, id: string) {
  try {
    const { data, error } = await service.rpc("app_push_request", { target: id });
    if (error) throw new Error(error.code);
    if (data) await sendToPhones(service, data.phones, requestMessage(data, id));
  } catch (error) { console.error("Request notification failed:", error instanceof Error ? error.message : "error"); }
}
type PhonesAnd<T> = T & { phones: PushPhone[] };
async function notifyAdvisors<T>(service: Service, name: string, args: Record<string, unknown>, message: (r: T) => PushMessage) {
  try {
    const { data, error } = await service.rpc(name, args);
    if (error) throw new Error(error.code);
    for (const r of (Array.isArray(data) ? data : data ? [data] : []) as PhonesAnd<T>[]) await sendToPhones(service, r.phones, message(r));
  } catch (error) { console.error("Advisor notification failed:", error instanceof Error ? error.message : "error"); }
}
export const notifyDecision = (service: Service, id: string) => notifyAdvisors(service, "app_push_decision", { target: id }, (r: Parameters<typeof decisionMessage>[0]) => decisionMessage(r, id));
export const notifyPaid = (service: Service, bills: string[]) => notifyAdvisors(service, "app_push_paid", { targets: bills }, paidMessage);
export const notifyLeft = (service: Service, hash: string) => notifyAdvisors(service, "app_push_left", { target_hash: hash }, leftMessage);
export async function notifyReminder(service: Service, id: string, r: { by: string; phones: PushPhone[] }) {
  try { await sendToPhones(service, r.phones, reminderMessage(r, id)); }
  catch (error) { console.error("Reminder notification failed:", error instanceof Error ? error.message : "error"); }
}
export async function notifyCancellations(service: Service, uploadId: string) {
  try {
    const { data, error } = await service.rpc("app_push_cancellations", { target_upload: uploadId });
    if (error) throw new Error(error.code);
    for (const r of data ?? []) await sendToPhones(service, r.phones, cancellationMessage(r));
  } catch (error) { console.error("Cancellation notification failed:", error instanceof Error ? error.message : "error"); }
}

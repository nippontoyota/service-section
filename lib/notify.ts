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
export async function notifyCancellations(service: Service, uploadId: string) {
  try {
    const { data, error } = await service.rpc("app_push_cancellations", { target_upload: uploadId });
    if (error) throw new Error(error.code);
    for (const r of data ?? []) await sendToPhones(service, r.phones, cancellationMessage(r));
  } catch (error) { console.error("Cancellation notification failed:", error instanceof Error ? error.message : "error"); }
}

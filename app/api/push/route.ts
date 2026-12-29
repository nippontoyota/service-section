import { NextResponse } from "next/server";
import { AuthenticationError, requireStaff } from "@/lib/supabase-server";
import { sendToPhones, serverPushKey } from "@/lib/notify";
import { normalizePhone } from "@/lib/web-push";
export const runtime = "nodejs";
const json = (value: unknown, status = 200) => NextResponse.json(value, { status, headers: { "Cache-Control": "no-store" } });
const failed = (e: unknown) => json({ error: e instanceof Error ? e.message : "Notifications are unavailable" }, e instanceof AuthenticationError ? 401 : 400);

export async function GET(request: Request) {
  try { await requireStaff(request); return json({ key: serverPushKey().getPublicKey().toString("base64url") }); }
  catch (e) { return failed(e); }
}
// Always for the account itself, never the hidden profile behind "My bills".
export async function POST(request: Request) {
  try {
    const { service, account, sessionHash } = await requireStaff(request);
    const body = await request.json();
    if (body.action === "remove") {
      if (typeof body.endpoint !== "string") throw new Error("Invalid notification details");
      const { error } = await service.from("push_subscriptions").delete().eq("endpoint", body.endpoint).eq("staff_id", account.id);
      if (error) throw new Error("Could not turn notifications off. Please retry.");
      return json({ enabled: false });
    }
    const phone = normalizePhone(body.phone);
    const { data: enabled, error } = await service.rpc("app_save_push", { staff: account.id, session_hash: sessionHash, ...phone });
    if (error) throw new Error(error.code === "PGRST202" ? "Notifications require the latest database migration. Ask your administrator to apply it." : "Could not save this phone. Please retry.");
    // Turning them on sends one straight away, so the person sees whether this phone really gets them.
    const sent = enabled && body.action === "enable" ? await sendToPhones(service, [phone], { title: "Notifications are on", body: "BillDesk will tell you here when something needs you.", tag: "billdesk-on" }) : 0;
    return json({ enabled: enabled === true, sent: sent > 0 });
  } catch (e) { return failed(e); }
}

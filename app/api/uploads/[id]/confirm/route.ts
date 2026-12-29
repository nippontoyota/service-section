import { after, NextResponse } from "next/server";
import { AuthenticationError, requireRole } from "@/lib/supabase-server";
import { tokenNumber, uploaderRoles } from "@/lib/desk";
import { normalizeReplacements } from "@/lib/cancellation";
import { notifyCancellations } from "@/lib/notify";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const { user, service } = await requireRole(request, uploaderRoles);
    const body = await request.json();
    const tokens = body?.tokens ?? {};
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return NextResponse.json({ error: "Invalid token numbers" }, { status: 400 });
    let normalizedTokens: Record<string, string | null>;
    try {
      normalizedTokens = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, tokenNumber(value)]));
    }
    catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: 400 }); }
    const declarations = body?.declarations ?? {};
    if (!declarations || typeof declarations !== "object" || Array.isArray(declarations)) return NextResponse.json({ error: "Say whether this customer has other bills for every invoice" }, { status: 400 });
    // Absent from a browser tab opened before this question existed; the database then does not enforce it.
    let replacements: ReturnType<typeof normalizeReplacements>;
    try { replacements = normalizeReplacements(body?.replacements); }
    catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: 400 }); }
    // Bill delivery is external. Ignore legacy client phone/sharing choices and
    // use the existing transaction's no-sharing path for every owned bill.
    const { data: bills, error: billsError } = await service.from("bills")
      .select("id").eq("upload_id", id).eq("uploaded_by", user.id);
    if (billsError || !bills) return NextResponse.json({ error: "Could not load the bills for submission. Please retry." }, { status: 503 });
    const contacts = Object.fromEntries(bills.map(bill => [bill.id, { phone: null, skipWhatsApp: true }]));
    const { data, error } = await service.rpc("app_confirm_upload", {
      staff: user.id, target: id, tokens: normalizedTokens, contacts,
      require_token: false, declarations, ...(replacements ? { replacements } : {}),
    }).single();
    if (error) {
      if (error.code === "23505" && error.message.includes("uploads_confirmed_hash_unique")) {
        return NextResponse.json({ error: "This PDF has already been submitted. Use the existing bill." }, { status: 409 });
      }
      if (error.code === "23505") {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      if (["P0002", "55000", "42501", "P0001", "22023"].includes(error.code)) {
        const status = ["22023", "P0001"].includes(error.code) ? 400 : error.code === "P0002" ? 404 : error.code === "55000" ? 409 : 403;
        return NextResponse.json({ error: error.message }, { status });
      }
      console.error("Upload confirmation failed:", error.code, error.message);
      return NextResponse.json({ error: "Submission is temporarily unavailable. Please try again or contact your centre administrator." }, { status: error.code === "PGRST202" ? 503 : 500 });
    }
    if (Object.values(replacements ?? {}).some(Boolean)) after(() => notifyCancellations(service, id));
    return NextResponse.json({ upload: data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not confirm upload";
    return NextResponse.json({ error: message }, { status: error instanceof AuthenticationError ? 401 : message.includes("required") ? 403 : 500 });
  }
}

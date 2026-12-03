import { NextResponse } from "next/server";
import { AuthenticationError, requireRole } from "@/lib/supabase-server";
import { normalizeVehicle, entryPurpose } from "@/lib/gate-entries";

const headers = { "Cache-Control": "private, no-store" };

export async function POST(request: Request) {
  try {
    const { user, service } = await requireRole(request, "security");
    const body = await request.json();
    const vehicle = normalizeVehicle(String(body?.vehicle ?? ""));
    const purpose = entryPurpose(body?.purpose);
    const { data, error } = await service.rpc("app_log_vehicle_entry", { staff: user.id, vehicle, purpose }).single();
    if (error) throw error;
    return NextResponse.json(data, { headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not log vehicle entry";
    return NextResponse.json({ error: message }, { status: error instanceof AuthenticationError ? 401 : 400, headers });
  }
}

// Open (not yet exited) sales/others entries, newest first, optionally
// filtered by a registration search — for the "mark exited" list.
export async function GET(request: Request) {
  try {
    const { service, profile } = await requireRole(request, "security");
    const search = new URL(request.url).searchParams.get("search")?.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || "";
    let query = service.from("gate_entries").select("*")
      .in("purpose", ["sales", "others"]).is("exited_at", null)
      .order("entered_at", { ascending: false }).limit(25);
    query = profile.branch_id === null ? query.is("branch_id", null) : query.eq("branch_id", profile.branch_id);
    if (search) query = query.ilike("vehicle", `%${search}%`);
    const { data, error } = await query;
    if (error) throw error;
    return NextResponse.json(data, { headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load open entries";
    return NextResponse.json({ error: message }, { status: error instanceof AuthenticationError ? 401 : 400, headers });
  }
}

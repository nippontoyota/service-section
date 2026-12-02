import { NextResponse } from "next/server";
import { AuthenticationError, requireRole } from "@/lib/supabase-server";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const { user, service } = await requireRole(request, "security");
    const { data, error } = await service.rpc("app_log_vehicle_exit", { staff: user.id, entry_id: id }).single();
    if (error) {
      const status = error.code === "P0002" ? 404 : ["55000", "42501"].includes(error.code) ? 409 : 400;
      return NextResponse.json({ error: error.message }, { status, headers: { "Cache-Control": "private, no-store" } });
    }
    return NextResponse.json(data, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not mark vehicle exited";
    return NextResponse.json({ error: message }, { status: error instanceof AuthenticationError ? 401 : 400, headers: { "Cache-Control": "private, no-store" } });
  }
}

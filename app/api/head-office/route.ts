import { NextResponse } from "next/server";
import { AuthenticationError, requireStaff } from "@/lib/supabase-server";
import { headOfficeCall, isHeadOffice } from "@/lib/head-office";
export const runtime = "nodejs";
const json = (value: unknown, status = 200) => NextResponse.json(value, { status, headers: { "Cache-Control": "no-store" } });

// Reading only. It is a POST so that customer names in a search never end up in a web address or its logs.
export async function POST(request: Request) {
  try {
    const { service, profile } = await requireStaff(request);
    if (!isHeadOffice(profile)) return json({ error: "Head office access required" }, 403);
    const call = headOfficeCall(await request.json());
    const { data, error } = await service.rpc(call.fn, { staff: profile.id, ...call.args });
    if (error) throw new Error(error.code === "PGRST202" ? "Head office pages require the latest database migration. Ask your administrator to apply it." : error.code === "P0002" ? error.message : "Could not load this page. Please retry.");
    return json(Array.isArray(data) ? { rows: data } : data);
  } catch (e) { return json({ error: e instanceof Error ? e.message : "Could not load this page" }, e instanceof AuthenticationError ? 401 : 400); }
}

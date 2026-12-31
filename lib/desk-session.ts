import { requireStaff } from "./supabase-server";
import { isUploaderRole, type Snapshot } from "./desk";
import { isHeadOffice } from "./head-office";

export async function loadDesk(request: Request) {
  const { profile, service } = await requireStaff(request, true);
  // Head office asks for its pages one at a time through /api/head-office: every branch at once is too much to send.
  if (profile.role === "security" || profile.must_change_password || isHeadOffice(profile)) return { profile };
  const { data, error } = await service.rpc("app_desk_current", { staff: profile.id });
  if (error) throw new Error("Could not refresh workspace. Please retry.");
  const snapshot = data as Snapshot;
  if (isUploaderRole(profile.role)) {
    const { data: drafts, error: draftError } = await service.from("uploads")
      .select("id,original_filename,status,processing_error,bills(*)")
      .eq("uploaded_by", profile.id).is("confirmed_at", null).order("created_at");
    if (draftError) throw new Error("Could not restore drafts. Please retry.");
    snapshot.drafts = drafts.map(d => ({ ...d, bills: d.bills.map((b: { id: string }) => snapshot.bills.find(existing => existing.id === b.id) || b) })) as Snapshot["drafts"];
  }
  return { profile, snapshot };
}

// The parts of the workspace that are asked for separately: older finished bills, one bill's history and
// the administrator's activity log. Null when the request is for the workspace itself.
export async function loadDeskPart(request: Request) {
  const query = new URL(request.url).searchParams, part = ["older", "history", "activity"].find(name => query.has(name));
  if (!part) return null;
  const uuid = (value: string | null) => { if (!value || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw new Error("Invalid request"); return value; };
  const at = query.get("at"), after = at ? { at, id: uuid(query.get("id")) } : null;
  if (at && Number.isNaN(Date.parse(at))) throw new Error("Invalid request");
  const target = part === "history" ? uuid(query.get("history")) : null, { profile, service } = await requireStaff(request);
  const { data, error } = part === "history" ? await service.rpc("app_bill_history", { staff: profile.id, target })
    : await service.rpc(part === "older" ? "app_desk_older" : "app_activity", { staff: profile.id, after });
  if (error) throw new Error(error.code === "P0002" ? error.message : "Could not load this. Please retry.");
  return data;
}

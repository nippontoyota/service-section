import { requireStaff } from "./supabase-server";
import { isUploaderRole, type Snapshot } from "./desk";
import { isHeadOffice } from "./head-office";

export async function loadDesk(request: Request) {
  const { profile, service } = await requireStaff(request, true);
  // Head office asks for its pages one at a time through /api/head-office: every branch at once is too much to send.
  if (profile.role === "security" || profile.must_change_password || isHeadOffice(profile)) return { profile };
  const { data, error } = await service.rpc("app_desk_snapshot", { staff: profile.id });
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

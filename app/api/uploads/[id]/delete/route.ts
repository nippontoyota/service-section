import { NextResponse } from "next/server";
import { AuthenticationError, requireRole } from "@/lib/supabase-server";
import { uploaderRoles } from "@/lib/desk";

export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { user, service } = await requireRole(request, uploaderRoles);
    const { id } = await context.params;
    const { data: draft, error } = await service.from("uploads").select("status,storage_path,bills(id,approval_status,settlement_id)")
      .eq("id", id).eq("uploaded_by", user.id).is("confirmed_at", null).maybeSingle();
    if (error) throw error;
    if (!draft || !["uploading", "failed", "review"].includes(draft.status) || draft.bills.some(bill => bill.approval_status !== "pending")) return NextResponse.json({ error: "Only idle, unsubmitted drafts can be deleted." }, { status: 409 });

    // A bill here can carry an in-progress credit/insurance request. Since the
    // upload is unconfirmed, that request can only be draft/returned. Only
    // delete it alongside the upload if every bill on it lives in this same
    // upload; otherwise block, same as the single-bill delete route.
    const settlementIds = [...new Set(draft.bills.map(b => b.settlement_id).filter((v): v is string => Boolean(v)))];
    for (const settlementId of settlementIds) {
      const { count, error: countError } = await service.from("bills").select("id", { count: "exact", head: true }).eq("settlement_id", settlementId);
      if (countError) throw countError;
      const inThisUpload = draft.bills.filter(b => b.settlement_id === settlementId).length;
      if ((count ?? 0) > inThisUpload) return NextResponse.json({ error: "One of these bills is part of a multi-bill credit/insurance request shared with another upload. Update the request to remove it, or delete the other bills first." }, { status: 409 });
    }

    const { data: claimed, error: claimError } = await service.from("uploads").update({ status: "processing" })
      .eq("id", id).eq("uploaded_by", user.id).eq("status", draft.status).is("confirmed_at", null).select("id").maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) return NextResponse.json({ error: "This draft is busy. Refresh and retry." }, { status: 409 });
    try {
      // Pre-submission actions (e.g. choosing a payment route) can log an audit
      // event against a still-pending bill, and audit_events.bill_id is ON
      // DELETE RESTRICT — clear those rows first so the cascade from uploads
      // to bills does not get blocked by its own bills' audit history.
      if (draft.bills.length) {
        const { error: auditError } = await service.from("audit_events").delete().in("bill_id", draft.bills.map(b => b.id));
        if (auditError) throw auditError;
      }
      const { error: deleteError } = await service.from("uploads").delete().eq("id", id).eq("status", "processing").is("confirmed_at", null);
      if (deleteError) throw deleteError;
      if (settlementIds.length) {
        const { error: settlementError } = await service.from("settlement_cases").delete().in("id", settlementIds);
        if (settlementError) throw settlementError;
      }
      const { error: storageError } = await service.storage.from("bills").remove([draft.storage_path]);
      if (storageError) console.error("Draft PDF cleanup failed", id, storageError.message);
      return NextResponse.json({ deletedId: id, warning: storageError ? "Draft deleted; stored PDF cleanup needs administrator attention." : undefined });
    } finally {
      await service.from("uploads").update({ status: draft.status }).eq("id", id).eq("status", "processing").is("confirmed_at", null);
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not delete draft" }, { status: error instanceof AuthenticationError ? 401 : 400 });
  }
}

import { NextResponse } from "next/server";
import { AuthenticationError, requireRole } from "@/lib/supabase-server";
import { uploaderRoles } from "@/lib/desk";

export const maxDuration = 60;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { user, service } = await requireRole(request, uploaderRoles);
    const { id } = await context.params;
    const { data: bill, error } = await service.from("bills").select("id,upload_id,approval_status,settlement_id")
      .eq("id", id).eq("uploaded_by", user.id).maybeSingle();
    if (error) throw error;
    if (!bill) return NextResponse.json({ error: "Bill not found." }, { status: 404 });
    if (bill.approval_status !== "pending") return NextResponse.json({ error: "Only draft bills can be deleted." }, { status: 409 });

    // A bill can carry an in-progress credit/insurance request (settlement_id)
    // before it is ever submitted. Since the upload is still unconfirmed here,
    // that request can only be in 'draft' or 'returned' state. Deleting the
    // bill without also resolving the request would either orphan it (if this
    // is the only bill on it) or desync its bill count from its proposal (if
    // shared with others), so we check first rather than leave that behind.
    let settlementBillCount = 0;
    if (bill.settlement_id) {
      const { count, error: settlementCountError } = await service.from("bills")
        .select("id", { count: "exact", head: true }).eq("settlement_id", bill.settlement_id);
      if (settlementCountError) throw settlementCountError;
      settlementBillCount = count ?? 0;
      if (settlementBillCount > 1) {
        return NextResponse.json({ error: "This bill is part of a multi-bill credit/insurance request. Update the request to remove it, or delete the other bills first." }, { status: 409 });
      }
    }

    // Claim the upload using the same state checked by process/confirm. This
    // prevents submission or another deletion while this draft is being removed.
    const { data: upload, error: claimError } = await service.from("uploads")
      .update({ status: "processing" }).eq("id", bill.upload_id).eq("uploaded_by", user.id)
      .eq("status", "review").is("confirmed_at", null).select("id,storage_path").maybeSingle();
    if (claimError) throw claimError;
    if (!upload) return NextResponse.json({ error: "Only unsubmitted drafts can be deleted. This upload may be busy; please refresh." }, { status: 409 });
    try {
      // Pre-submission actions (e.g. choosing a payment route) can log an audit
      // event against a still-pending bill. Only those pre-submission rows can
      // exist here, since a submitted bill is never eligible for this route, so
      // clearing them is safe and required: audit_events.bill_id is ON DELETE
      // RESTRICT, which would otherwise block deleting the draft itself.
      const { error: auditError } = await service.from("audit_events").delete().eq("bill_id", id);
      if (auditError) throw auditError;
      const { data: deleted, error: deleteError } = await service.from("bills").delete()
        .eq("id", id).eq("uploaded_by", user.id).eq("approval_status", "pending").select("id");
      if (deleteError) throw deleteError;
      if (!deleted?.length) throw new Error("Bill could not be deleted. Refresh and try again.");
      if (bill.settlement_id && settlementBillCount === 1) {
        const { error: settlementError } = await service.from("settlement_cases").delete().eq("id", bill.settlement_id);
        if (settlementError) throw settlementError;
      }
      const { count, error: countError } = await service.from("bills").select("id", { count: "exact", head: true }).eq("upload_id", upload.id);
      if (countError) throw countError;
      let warning: string | undefined;
      if (count === 0) {
        const { error: uploadError } = await service.from("uploads").delete().eq("id", upload.id).eq("status", "processing").is("confirmed_at", null);
        if (uploadError) throw uploadError;
        const { error: storageError } = await service.storage.from("bills").remove([upload.storage_path]);
        if (storageError) {
          console.error("Deleted draft PDF cleanup failed", upload.id, storageError.message);
          warning = "Bill deleted. Its stored PDF could not be removed; contact your administrator for storage cleanup.";
        }
      }
      return NextResponse.json({ deletedId: id, warning }, { headers: { "Cache-Control": "no-store" } });
    } finally {
      const { error: releaseError } = await service.from("uploads").update({ status: "review" })
        .eq("id", upload.id).eq("status", "processing").is("confirmed_at", null);
      if (releaseError) console.error("Draft deletion lock release failed", upload.id, releaseError.message);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not delete draft. Refresh and try again.";
    return NextResponse.json({ error: message }, { status: error instanceof AuthenticationError ? 401 : message.includes("required") ? 403 : 500 });
  }
}

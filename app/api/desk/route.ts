import { randomBytes } from "node:crypto";
import { after, NextResponse } from "next/server";
import { AuthenticationError, requireStaff, startSession } from "@/lib/supabase-server";
import { hashPassword } from "@/lib/password";
import { loadDesk, loadDeskPart } from "@/lib/desk-session";
import { isAccountType, isUploaderRole, paymentMethod, reviewsRequests, transactionId } from "@/lib/desk";
import { approvalActions, normalizeApprovalRequest } from "@/lib/approval";
import { normalizeSettlementRequest } from "@/lib/settlement";
import { hasTwoSides } from "@/lib/bill-side";
import { isHeadOffice } from "@/lib/head-office";
import { notifyDecision, notifyPaid, notifyReminder, notifyRequest } from "@/lib/notify";
export const runtime = "nodejs";
export const maxDuration = 60;
const json = (value: unknown, status = 200) => NextResponse.json(value, { status, headers: { "Cache-Control": "no-store" } });
export async function GET(request: Request) {
  try {
    return json(await loadDeskPart(request) ?? await loadDesk(request));
  } catch (e) { return json({ error: e instanceof Error ? e.message : "Could not load workspace" }, e instanceof AuthenticationError ? 401 : 503); }
}
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { service, profile, user, account, sessionHash } = await requireStaff(request, body.action === "password");
    if (profile.role === "security" && body.action !== "password") return json({ error: "Security workspace only" }, 403);
    if (isHeadOffice(profile) && body.action !== "password") return json({ error: "This account can view but not change anything" }, 403);
    if (body.action === "password") {
      if (typeof body.password !== "string" || body.password.length < 12 || body.password.length > 128) throw new Error("Use a password between 12 and 128 characters");
      const passwordHash = await hashPassword(body.password);
      // branch_id is always sent: an older version of this function without it is still in the
      // database, and a call that fits both is refused.
      const { error } = await service.rpc("app_staff_account", { actor: account.id, operation: "password", new_hash: passwordHash, branch_id: null });
      if (error) throw error;
      const response = json({ ok: true });
      await startSession(response, account.id, passwordHash);
      return response;
    } else if (body.action === "switch_side") {
      if (typeof body.bills !== "boolean" || !hasTwoSides(account)) throw new Error("This account has only one workspace");
      const { error } = await service.from("staff_sessions").update({ as_biller: body.bills }).eq("token_hash", sessionHash);
      if (error) throw new Error("Could not switch. Please retry.");
    } else if (approvalActions.includes(body.action)) {
      const payload = normalizeApprovalRequest(body);
      const { error } = await service.rpc("app_approval_action", { staff: user.id, request_id: payload.requestId, payload });
      if (error) throw new Error(error.code === "PGRST202" ? "Apply the Team Leader migration before using this workflow." : error.message);
      if (payload.action === "submit_request" && payload.settlementId) after(() => notifyRequest(service, payload.settlementId!));
      if (["approve_request", "return_request"].includes(payload.action) && payload.settlementId) after(() => notifyDecision(service, payload.settlementId!));
    } else if (body.action === "find_employee") {
      if (!isUploaderRole(profile.role) && !reviewsRequests(profile)) throw new Error("Advisor or Team Leader role required");
      if (typeof body.employeeId !== "string" || body.employeeId.length > 40) throw new Error("Employee ID required");
      const { data, error } = await service.rpc("app_find_employee", { staff: user.id, employee_id: body.employeeId });
      if (error) throw new Error("The employee list could not be checked");
      return json({ employee: data ?? null });
    } else if (body.action === "vehicle_history") {
      // Sent in the body, not the address, so number plates stay out of the server's logs.
      if (!isUploaderRole(profile.role)) throw new Error("Advisor role required");
      if (typeof body.plate !== "string" || body.plate.length > 20) throw new Error("Type the full number plate");
      const { data, error } = await service.rpc("app_vehicle_history", { staff: user.id, plate: body.plate });
      if (error) throw new Error(error.code === "22023" ? error.message : "Could not look this up. Please retry.");
      return json(data);
    } else if (["collect_batch", "arrange", "update_settlement", "revoke_settlement"].includes(body.action)) {
      const payload = normalizeSettlementRequest(body);
      const { error } = await service.rpc("app_settle_bills", { staff: user.id, request_id: payload.requestId, payload });
      if (error) throw new Error(error.code === "PGRST202" ? "Apply the settlements database migration before recording this collection." : error.message);
      if (payload.action === "collect_batch") after(() => notifyPaid(service, [...new Set(payload.entries!.filter(e => e.amountPaise > 0).map(e => e.billId))]));
    } else if (body.action === "confirm_handover") {
      if (profile.role !== "cashier") throw new Error("Only the cashier can confirm money handed over");
      if (!Array.isArray(body.targets) || !body.targets.length || body.targets.length > 200 || body.targets.some((id: unknown) => typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))) throw new Error("Choose the money you received");
      const { error } = await service.rpc("app_confirm_handover", { staff: user.id, targets: body.targets });
      if (error) throw new Error(error.code === "PGRST202" ? "Handing over money requires the latest database migration. Ask your administrator to apply it." : error.message);
    } else if (["approve", "collect", "reverse"].includes(body.action)) {
      const method = body.action === "collect" ? paymentMethod(body.method, body.otherMethod) : "";
      const reference = body.action === "collect" ? transactionId(body.transactionId, method) : null;
      const { error } = await service.rpc("app_desk_action", { staff: user.id, action: body.action, target: body.target, reason: body.reason ?? "", payment_method: method, ...(reference ? { transaction_id: reference } : {}) });
      if (error?.code === "PGRST202") throw new Error("Transaction IDs require the latest database migration. Ask your administrator to apply it.");
      if (error) throw new Error(error.code === "23505" ? "This invoice has already been approved. Open the existing bill." : error.message);
      if (body.action === "collect") after(() => notifyPaid(service, [body.target]));
    } else if (body.action === "cancel_bill") {
      // Which of these roles answers for this particular bill is decided in the database.
      if (!["team_leader", "bp_team_leader", "accessories", "counter_sale"].includes(profile.role)) throw new Error("You are not authorised to cancel bills");
      if (typeof body.reason !== "string" || !body.reason.trim()) throw new Error("Say why this bill is being cancelled");
      const { error } = await service.rpc("app_cancel_bill", { staff: user.id, target: body.target, reason: body.reason });
      if (error?.code === "PGRST202") throw new Error("Cancelling a bill requires the latest database migration. Ask your administrator to apply it.");
      if (error) throw new Error(error.message);
    } else if (body.action === "keep_bill") {
      if (!["team_leader", "bp_team_leader", "accessories", "counter_sale"].includes(profile.role)) throw new Error("You are not authorised to cancel bills");
      const { error } = await service.rpc("app_keep_bill", { staff: user.id, target: body.target });
      if (error) throw new Error(error.code === "PGRST202" ? "Cancellation requests require the latest database migration. Ask your administrator to apply it." : error.message);
    } else if (body.action === "accessories_canceller") {
      if (profile.role !== "super_admin") throw new Error("Super admin role required");
      if (typeof body.enabled !== "boolean") throw new Error("Choose whether this person can cancel accessories bills");
      const { error } = await service.rpc("app_set_accessories_canceller", { actor: user.id, target: body.target, enabled: body.enabled });
      if (error) throw new Error(error.code === "PGRST202" ? "This setting requires the latest database migration. Ask your administrator to apply it." : error.message);
    } else if (body.action === "counter_sale_canceller") {
      if (profile.role !== "super_admin") throw new Error("Super admin role required");
      if (typeof body.enabled !== "boolean") throw new Error("Choose whether this person can cancel counter sale bills");
      const { error } = await service.rpc("app_set_counter_sale_canceller", { actor: user.id, target: body.target, enabled: body.enabled });
      if (error) throw new Error(error.code === "PGRST202" ? "This setting requires the latest database migration. Ask your administrator to apply it." : error.message);
    } else if (body.action === "makes_bills") {
      if (profile.role !== "super_admin") throw new Error("Super admin role required");
      if (typeof body.enabled !== "boolean") throw new Error("Choose whether this person also makes BP bills");
      const { error } = await service.rpc("app_set_makes_bills", { actor: user.id, target: body.target, enabled: body.enabled });
      if (error) throw new Error(error.code === "PGRST202" ? "This setting requires the latest database migration. Ask your administrator to apply it." : error.message);
    } else if (body.action === "release_bill_group") {
      if (!isUploaderRole(profile.role)) throw new Error("Service advisor role required");
      const { error } = await service.rpc("app_bill_group_release", { staff: user.id, target_group: body.target, reason: body.reason ?? "" });
      if (error?.code === "PGRST202") throw new Error("Multi-bill declarations require the latest database migration. Ask your administrator to apply it.");
      if (error) throw new Error(error.message);
    } else if (body.action === "remind_bill_group") {
      if (!isUploaderRole(profile.role)) throw new Error("Service advisor role required");
      const { data, error } = await service.rpc("app_remind_group", { staff: user.id, target: body.target });
      if (error) throw new Error(error.code === "PGRST202" ? "Reminders require the latest database migration. Ask your administrator to apply it." : error.message);
      after(() => notifyReminder(service, body.target, data));
    } else if (body.action === "reextract") {
      if (profile.role !== "super_admin") throw new Error("Super admin role required");
      const { data: bill } = await service.from("bills").select("*").eq("id",body.target).single();
      if (!bill || bill.approval_status !== "pending" || bill.settlement_id) throw new Error("Only pending historical bills can be re-extracted");
      const { count, error: paymentError } = await service.from("payments").select("id",{count:"exact",head:true}).eq("bill_id",bill.id);
      if (paymentError || count) throw new Error("A bill with payment history cannot be re-extracted");
      const { data: upload } = await service.from("uploads").select("storage_path").eq("id",bill.upload_id).single();
      if (!upload) throw new Error("Original upload not found");
      const { data: file, error } = await service.storage.from("bills").download(upload.storage_path);
      if (error || !file) throw new Error("Original PDF could not be loaded");
      const { extractBills, extractedBillFields } = await import("@/lib/pdf/extract");
      const result = await extractBills(new Uint8Array(await file.arrayBuffer()));
      const extracted = result.bills.find(b => b.pageFrom === bill.page_from && b.pageTo === bill.page_to);
      if (!extracted) throw new Error("Historical page ranges do not match this invoice. Upload the corrected PDF for review.");
      const { error: updateError } = await service.from("bills").update({
        ...extractedBillFields(extracted),
      }).eq("id",bill.id).eq("approval_status","pending");
      if (updateError) throw updateError;
      const { error: auditError } = await service.from("audit_events").insert({actor_id:user.id,bill_id:bill.id,action:"reextracted",detail:{previous_amount:bill.amount_paise,amount:extracted.amountPaise}});
      if (auditError) throw auditError;
    } else if (body.action === "pdf") {
      // Only screens opened before the PDF address was used directly still ask here; that address checks access itself.
      if (typeof body.target !== "string" || !/^[0-9a-f-]{36}$/i.test(body.target)) throw new Error("Bill not accessible");
      return json({ url: `/api/bills/${body.target}/pdf`, uploadId: body.target, expiresAt: Date.now() + 300_000 });
    } else if (body.action === "create_branch") {
      if (profile.role !== "super_admin") throw new Error("Super admin role required");
      const { error } = await service.rpc("app_create_branch", { actor: user.id, code: body.code, name: body.name });
      if (error) throw new Error(error.code === "PGRST202" ? "Branch creation requires the latest database migration. Ask your administrator to apply it." : error.message);
    } else if (["create_staff", "reset_staff", "toggle_staff", "delete_staff", "change_role"].includes(body.action)) {
      if (profile.role !== "super_admin") throw new Error("Super admin role required");
      if (body.target === user.id) throw new Error("You cannot delete, disable or reset your own account here.");
      if (body.action === "delete_staff") {
        const { error } = await service.rpc("app_delete_staff", { actor: user.id, target: body.target });
        if (error) throw new Error(error.code === "PGRST202" ? "Account deletion requires the latest database migration. Ask your administrator to apply it." : error.message);
      } else if (body.action === "toggle_staff") {
        if (typeof body.active !== "boolean") throw new Error("Account status required");
        const { error } = await service.rpc("app_staff_account", { actor: user.id, operation: body.action, target: body.target, enabled: body.active, branch_id: null });
        if (error) throw error;
      } else if (body.action === "change_role") {
        if (!isAccountType(body.role)) throw new Error("Valid role required");
        const { error } = await service.rpc("app_staff_account", { actor: user.id, operation: body.action, target: body.target, role_name: body.role, branch_id: null });
        if (error) throw error;
      } else {
        const temporaryPassword = body.action === "reset_staff" ? randomBytes(18).toString("base64url") + "!a9" : undefined;
        if (body.action === "create_staff") {
          if (!/^[a-z0-9_]{3,40}$/.test(body.staffId ?? "") || !isAccountType(body.role) || typeof body.fullName !== "string" || !body.fullName.trim() || body.fullName.length > 100) throw new Error("Valid user ID, name and role required");
        }
        const passwordHash = await hashPassword(temporaryPassword ?? body.password, body.action === "create_staff" ? 8 : 128);
        const { error } = await service.rpc("app_staff_account", {
          actor: user.id, operation: body.action, target: body.target ?? null, new_hash: passwordHash,
          login_id: body.staffId ?? null, name: body.fullName ?? null, role_name: body.role ?? null,
          branch_id: body.branchId ?? null,
        });
        if (error) throw new Error(error.code === "PGRST202" ? "Branch-aware staff creation requires the latest database migration. Ask your administrator to apply it." : error.message);
        return json(temporaryPassword ? { temporaryPassword } : { ok: true });
      }
    } else throw new Error("Unknown action");
    return json({ ok: true });
  } catch (e) { return json({ error: e instanceof Error ? e.message : "Action failed" }, 400); }
}

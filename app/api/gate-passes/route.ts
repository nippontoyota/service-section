import { AuthenticationError, requireRole } from "@/lib/supabase-server";
import { customerBillOrigin } from "@/lib/customer-bill-links";
import { codeForGatePass, newGatePass, gateJson } from "@/lib/gate-pass-server";
import { gateMessage, type GateBill, type GatePass } from "@/lib/gate-pass";
import { qrCodeDataUrl } from "@/lib/qr-image";
import { customerPhone, whatsappUrl } from "@/lib/whatsapp";
export const runtime = "nodejs";
type Service = Awaited<ReturnType<typeof requireRole>>["service"];
// The message must never tell a customer the wrong balance, so a failed read stops it; retrying reuses the same pass.
async function passPayments(service: Service, pass: GatePass) {
 const ids = (pass.documents || []).map(d => d.billId);
 const [bills, payments] = await Promise.all([
  service.from("bills").select("id,amount_paise,customer_share_paise,settlement_id").in("id", ids),
  service.from("payments").select("*").in("bill_id", ids),
 ]);
 const caseIds = [...new Set((bills.data || []).map(b => b.settlement_id).filter(Boolean))];
 const cases = caseIds.length ? await service.from("settlement_cases").select("*").in("id", caseIds) : { data: [], error: null };
 if (bills.error || payments.error || cases.error || bills.data.length !== new Set(ids).size) throw new Error("Gate pass saved, but the payment details could not be read. Please retry.");
 return { payments: payments.data, bills: bills.data.map(b => ({ ...b, settlement: cases.data!.find(s => s.id === b.settlement_id) ?? null })) as GateBill[] };
}
export async function POST(request: Request) {
 try {
  const { profile, service } = await requireRole(request, "cashier");
  const { billId, phone: value, jobs = [] } = await request.json();
  if (typeof billId !== "string" || !/^[0-9a-f-]{36}$/i.test(billId)) return gateJson({ error: "Select a submitted bill" }, 400);
  if (!Array.isArray(jobs) || jobs.length > 100 || jobs.some(job => !job || typeof job.billId !== "string" || typeof job.jobNumber !== "string" || job.jobNumber.length > 100 || typeof job.jobDate !== "string" || (job.jobDate && !/^\d{4}-\d{2}-\d{2}$/.test(job.jobDate)))) return gateJson({ error: "Invalid job details" }, 400);
  const phone = customerPhone(value), origin = customerBillOrigin(), candidate = newGatePass();
  const { data, error } = await service.rpc("app_issue_gate_pass", {
   staff: profile.id, target: billId, phone, pass_id: candidate.id, pass_hash: candidate.hash, document_details: jobs,
  });
  if (error) return gateJson({ error: error.code === "P0001" ? error.message : "Gate pass could not be saved. Please retry." }, 503);
  if (data.error) return gateJson(data, 409);
  const { bills, payments } = await passPayments(service, data);
  const link = `${origin}/g/${codeForGatePass(data.id)}`, message = gateMessage(data, bills, payments);
  // Larger than the printed pass's QR (480) -- this one is viewed full-screen on a phone, not on an A5 printout.
  return gateJson({ pass: data, link, message, qr: await qrCodeDataUrl(link, 960), whatsappUrl: whatsappUrl(phone, message) });
 } catch (e) {
  return gateJson({ error: e instanceof Error ? e.message : "Gate pass could not be saved. Please retry." }, e instanceof AuthenticationError ? 401 : 400);
 }
}

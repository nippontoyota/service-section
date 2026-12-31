import { requireStaff, AuthenticationError } from '@/lib/supabase-server';
import { customerPdf } from '@/lib/pdf/customer-copy';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
 try {
  const { id } = await context.params;
  const { service, profile } = await requireStaff(request);
  // The database decides who may open this bill, without reading the whole workspace.
  const { data: file, error } = await service.rpc('app_bill_file', { staff: profile.id, target: id });
  if (error || !file) return new Response('Bill not accessible', { status: 403, headers });
  const { data: stored, error: downloadError } = await service.storage.from('bills').download(file.storage_path);
  if (downloadError || !stored) throw new Error('PDF unavailable');
  return new Response(Buffer.from(await customerPdf(new Uint8Array(await stored.arrayBuffer()), file.page_from, file.page_to)), { headers: { ...headers, 'Content-Type': 'application/pdf' } });
 } catch (error) { return new Response('PDF unavailable', { status: error instanceof AuthenticationError ? 401 : 503, headers }); }
}

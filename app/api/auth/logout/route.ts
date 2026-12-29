import { NextResponse } from "next/server";
import { clearSessionCookie, createServiceClient, requestSessionHash, requireSameOrigin } from "@/lib/supabase-server";

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const hash = requestSessionHash(request);
    if (hash) {
      const service = createServiceClient();
      const { error } = await service.from("staff_sessions").delete().eq("token_hash", hash);
      if (error) throw error;
      // Stops notifications on this phone. The browser drops its side too, so a miss here is harmless.
      await service.from("push_subscriptions").delete().eq("session_hash", hash);
    }
    const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    clearSessionCookie(response);
    return response;
  } catch {
    return NextResponse.json({ error: "Could not sign out. Please retry." }, { status: 400 });
  }
}

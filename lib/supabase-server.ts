import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { hashSessionToken } from "./password";
import { requireSameOrigin } from "./request-security";
import { jobTitle, type Role, type Staff } from "./desk";
export { requireSameOrigin } from "./request-security";

export const sessionCookie = "billdesk_session";
const sessionSeconds = 12 * 60 * 60;
export class AuthenticationError extends Error {}

export function createServiceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase database connection is not configured");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function requestSessionHash(request: Request) {
  const token = request.headers.get("cookie")?.split(";").map(p => p.trim()).find(p => p.startsWith(sessionCookie + "="))?.slice(sessionCookie.length + 1);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? hashSessionToken(token) : null;
}

export async function startSession(response: NextResponse, staffId: string, expectedHash: string) {
  const token = randomBytes(32).toString("base64url");
  const { error } = await createServiceClient().rpc("app_open_session", {
    staff: staffId, expected_hash: expectedHash, session_hash: hashSessionToken(token),
  });
  if (error) throw new Error("Could not start staff session");
  response.cookies.set(sessionCookie, token, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", maxAge: sessionSeconds,
  });
}

export function clearSessionCookie(response: NextResponse) {
  response.cookies.set(sessionCookie, "", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", maxAge: 0 });
}

export async function requireStaff(request: Request, allowPasswordChange = false) {
  if (request.method !== "GET") requireSameOrigin(request);
  const sessionHash = requestSessionHash(request);
  if (!sessionHash) throw new AuthenticationError("Staff login required");
  const service = createServiceClient();
  const { data, error } = await service.from("staff_sessions").select("staff_id,as_biller,profiles(*)")
    .eq("token_hash", sessionHash).gt("expires_at", new Date().toISOString()).maybeSingle();
  if (error) throw new Error("Staff session could not be verified. Check the database migration.");
  const account = data?.profiles as unknown as Staff | undefined;
  if (!account?.active) throw new AuthenticationError("Staff login required");
  if (account.must_change_password && !allowPasswordChange) throw new Error("Password change required");
  // On the "My bills" side everything runs as the account's hidden advisor profile. If that has been
  // turned off, the session simply falls back to the account itself.
  let profile = account;
  if (data?.as_biller && !account.must_change_password) {
    const { data: side, error: sideError } = await service.from("profiles").select("*").eq("bills_for", account.id).eq("active", true).maybeSingle();
    if (sideError) throw new Error("Staff session could not be verified. Check the database migration.");
    if (side) profile = { ...side as Staff, leader_title: jobTitle(account) };
  }
  return { user: { id: profile.id }, profile, account, service, sessionHash };
}
export async function requireRole(request: Request, role: Role | Role[]) {
  const auth = await requireStaff(request);
  const allowed = Array.isArray(role) ? role : [role];
  if (!allowed.includes(auth.profile.role)) throw new Error(allowed.map(r => r.replaceAll("_", " ")).join(" or ") + " role required");
  return auth;
}

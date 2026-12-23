import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { NEXT_COOKIE, safeNextPath } from "@/lib/auth/paths";
import { createClient } from "@/lib/supabase/server";

const OTP_TYPES = new Set<EmailOtpType>(["email", "magiclink", "invite", "recovery"]);

// Magic-link landing: exchanges the one-time token_hash for a session cookie.
// token_hash (not PKCE) so a link opened on another device still works.
export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const tokenHash = url.searchParams.get("token_hash");
  const type = url.searchParams.get("type") as EmailOtpType | null;

  if (tokenHash && type && OTP_TYPES.has(type)) {
    const supabase = await createClient();
    const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
    if (!error) {
      // Set by the login form in this browser; opened elsewhere, it is "/".
      const response = NextResponse.redirect(new URL(safeNextPath(request.cookies.get(NEXT_COOKIE)?.value), url));
      response.cookies.set(NEXT_COOKIE, "", { path: "/auth", maxAge: 0 });
      return response;
    }
  }
  return NextResponse.redirect(new URL("/login?error=link_invalid", url));
}

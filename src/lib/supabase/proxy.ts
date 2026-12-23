import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { LOGIN_PATH, isPublicPath, loginPathFor, safeNextPath } from "@/lib/auth/paths";
import { getPublicEnv } from "@/lib/env";
import type { Database } from "@/lib/supabase/database.types";

/**
 * Refreshes the Supabase session cookies and does an *optimistic* redirect for
 * signed-out users. This is not the authorization boundary: pages, actions and
 * route handlers re-check with getClaims(), and the database enforces RLS.
 */
export async function updateSession(request: NextRequest) {
  const { supabaseUrl, supabasePublishableKey } = getPublicEnv();
  let response = NextResponse.next({ request });

  const supabase = createServerClient<Database>(supabaseUrl, supabasePublishableKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        // Mirror refreshed tokens onto the request (for this render) and the
        // response (for the browser).
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
        // no-store headers: a CDN must never cache a response carrying a session.
        for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
      },
    },
  });

  // Nothing may run between client creation and getClaims(): it is what
  // refreshes an expired access token. getClaims() verifies the JWT signature
  // (locally with asymmetric keys), unlike getSession() which trusts the cookie.
  const { data } = await supabase.auth.getClaims();
  const signedIn = Boolean(data?.claims?.sub);
  const { pathname, search, searchParams } = request.nextUrl;

  if (!signedIn && !isPublicPath(pathname)) {
    // fetch() would follow a redirect and hand the login page to the caller.
    if (pathname.startsWith("/api/")) {
      return keepCookies(response, NextResponse.json({ error: "unauthorized" }, { status: 401 }));
    }
    return keepCookies(response, NextResponse.redirect(new URL(loginPathFor(pathname + search), request.url)));
  }
  if (signedIn && pathname === LOGIN_PATH) {
    return keepCookies(response, NextResponse.redirect(new URL(safeNextPath(searchParams.get("next")), request.url)));
  }
  return response;
}

function keepCookies(from: NextResponse, to: NextResponse) {
  // Carry over cookie writes (e.g. a cleared, expired session) and cache headers.
  for (const cookie of from.cookies.getAll()) to.cookies.set(cookie);
  for (const header of ["cache-control", "expires", "pragma"]) {
    const value = from.headers.get(header);
    if (value) to.headers.set(header, value);
  }
  return to;
}

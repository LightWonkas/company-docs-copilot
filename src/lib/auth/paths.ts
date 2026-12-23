export const LOGIN_PATH = "/login";

/**
 * Routes reachable without a session cookie. Kept as exact prefixes (not
 * regexes) so the list is easy to audit. Each non-page entry authenticates its
 * own requests: Slack by request signature, MCP by OAuth bearer token, cron by
 * CRON_SECRET.
 */
const PUBLIC_PREFIXES = [
  LOGIN_PATH,
  "/auth",
  "/api/slack",
  "/api/mcp",
  "/api/cron",
  "/.well-known",
] as const;

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/** Set while a magic link is under way: the emailed link itself can't carry the target. */
export const NEXT_COOKIE = "login_next";

/**
 * Where to go after sign-in. `next` comes from a URL anyone can craft, so only
 * a path on this app is accepted; everything else becomes "/".
 */
export function safeNextPath(next: unknown): string {
  // One leading slash: "//evil.example" and "/\evil.example" leave the site.
  if (typeof next !== "string" || !/^\/(?![/\\])/.test(next)) return "/";
  const base = "http://app.invalid";
  if (!URL.canParse(next, base)) return "/";
  const url = new URL(next, base);
  // The parser drops tabs and newlines, so check what it made of the value.
  if (url.origin !== base || url.pathname.startsWith("//")) return "/";
  // Sign-in routes would loop or sign out again; API routes are not pages.
  if (/^\/(login|auth|api)(\/|$)/.test(url.pathname)) return "/";
  url.searchParams.delete("_rsc"); // Next.js client navigations add it
  return url.pathname + url.search;
}

export function loginPathFor(next: string): string {
  const safe = safeNextPath(next);
  return safe === "/" ? LOGIN_PATH : `${LOGIN_PATH}?next=${encodeURIComponent(safe)}`;
}

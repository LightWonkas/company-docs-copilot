import { describe, expect, it } from "vitest";
import { isPublicPath, loginPathFor, safeNextPath } from "@/lib/auth/paths";

describe("isPublicPath", () => {
  it.each([
    "/login",
    "/auth",
    "/auth/confirm",
    "/api/slack/events",
    "/api/mcp",
    "/api/cron/ingest",
    "/.well-known/oauth-protected-resource",
  ])("%s is public (authenticates itself)", (path) => {
    expect(isPublicPath(path)).toBe(true);
  });

  // Prefix lookalikes and app routes must not slip through the optimistic redirect.
  it.each(["/", "/chat", "/loginx", "/login-admin", "/authority", "/admin/login", "/api/chat", "/api/mcpx", "/oauth/consent"])(
    "%s requires a session",
    (path) => {
      expect(isPublicPath(path)).toBe(false);
    },
  );
});

describe("safeNextPath", () => {
  it.each(["/slack/link?t=abc.def", "/oauth/consent?authorization_id=1", "/documents/1?chunk=2", "/loginx"])("keeps %s", (path) => {
    expect(safeNextPath(path)).toBe(path);
  });

  // An attacker controls `next`: a login page must not forward to their site.
  it.each([
    "https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "\\\\evil.example",
    "javascript:alert(1)", "/..//evil.example", "/.//evil.example", " /x", "x", "", null, undefined, ["/a"],
  ])("rejects %j", (next) => {
    expect(safeNextPath(next)).toBe("/");
  });

  it.each(["/login", "/login?next=/x", "/auth/signout", "/x/../auth/signout", "/api/chat"])("does not return to %s", (next) => {
    expect(safeNextPath(next)).toBe("/");
  });

  it("round-trips through the login URL and drops Next.js' own parameter", () => {
    const url = new URL(loginPathFor("/slack/link?t=a.b%2B&_rsc=1"), "http://x");
    expect(url.pathname).toBe("/login");
    expect(safeNextPath(url.searchParams.get("next"))).toMatch(/^\/slack\/link\?t=a\.b(%2B|\+)$/);
    expect(loginPathFor("/")).toBe("/login");
  });
});

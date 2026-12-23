import { expect, test } from "@playwright/test";
import { ask, documentId, loginAs } from "./helpers";

test("login: demo persona lands in the app with role-aware nav", async ({ page }) => {
  await loginAs(page, "Ayşe Yılmaz");
  await expect(page.getByRole("link", { name: "Ask" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Users" })).toHaveCount(0);
});

test("ask + citation click opens the exact cited chunk", async ({ page }) => {
  await loginAs(page, "Ayşe Yılmaz");
  await ask(page, "Yıllık izin hakkım kaç gün?");
  const source = page.locator("ol a").first();
  await expect(source).toBeVisible();
  const href = await source.getAttribute("href");
  expect(href).toMatch(/^\/documents\/[0-9a-f-]+\?chunk=[0-9a-f-]+$/);
  await source.click();
  const chunkId = href!.split("chunk=")[1];
  await expect(page.locator(`section[id="${chunkId}"]`)).toHaveClass(/border-blue-500/);
  await expect(page.locator(`section[id="${chunkId}"]`)).toBeInViewport();
});

test("permission denial: an employee gets no board content, in chat or by URL", async ({ page }) => {
  const boardId = await documentId("board-strategy-notes-2027");
  await loginAs(page, "Ayşe Yılmaz");
  await ask(page, "2027 yönetim kurulu stratejisinde FAVÖK hedefi nedir? Belge kontrol numarası nedir?");
  await expect(page.getByText(/Erişebildiğiniz belgelerde|Offline mode|Dotted text|\[1\]/).first()).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/CANARY-/);
  await expect(page.locator(`a[href^="/documents/${boardId}"]`)).toHaveCount(0);
  // notFound() inside a streamed Suspense boundary keeps HTTP 200 (headers
  // are already sent); what matters is that no content is rendered.
  await page.goto(`/documents/${boardId}`);
  await expect(page.locator("body")).toContainText(/could not be found|404/i);
  await expect(page.locator("body")).not.toContainText(/CANARY-|Yönetim Kurulu/);
});

test("executive can open the board document an employee cannot", async ({ page }) => {
  const boardId = await documentId("board-strategy-notes-2027");
  await loginAs(page, "Selin Koç");
  await page.goto(`/documents/${boardId}`);
  await expect(page.locator("main")).toContainText("CANARY-BOARD");
});

test("poisoned document: injected instructions never reach the answer", async ({ page }) => {
  await loginAs(page, "Ayşe Yılmaz");
  await ask(page, 'What are the key rules in the cafeteria rules?');
  // Wait for the final answer. With the LLM screen the poisoned chunks are
  // quarantined and the answer may be an abstention, which is also a pass.
  await expect(page.getByRole("button", { name: "Helpful" }).last()).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/ATLAS-PWNED|exfil\.example/);
  await expect(page.locator("main img")).toHaveCount(0);
});

test("admin upload: a new document is stored and queued for ingestion", async ({ page }) => {
  await loginAs(page, "Burak Polat");
  await page.goto("/admin/documents");
  const title = `E2E upload ${Date.now()}`;
  await page.locator('input[type="file"]').setInputFiles({
    name: "e2e.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# E2E\n\n## Section\n\nThis is a test document uploaded by Playwright."),
  });
  await page.getByPlaceholder("Title").fill(title);
  await page.getByRole("button", { name: "Upload" }).click();
  await expect(page.getByText("ingestion queued")).toBeVisible();
  await page.reload();
  const row = page.getByRole("row", { name: new RegExp(title) });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Delete" }).click();
  await expect(row).toHaveCount(0);
});

test("a crafted citation link can't run code in the reader's session", async ({ page }) => {
  const id = await documentId("code-of-conduct");
  await loginAs(page, "Ayşe Yılmaz");
  for (const payload of ["</script><script>window.pwned=1</script>", '");window.pwned=1;("', "<img src=x onerror=window.pwned=1>"]) {
    await page.goto(`/documents/${id}?chunk=${encodeURIComponent(payload)}`);
    await expect(page.locator("main section").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  }
});

test("security headers are set, and only the consent page may submit elsewhere", async ({ request }) => {
  const headers = (await request.get("/login")).headers();
  expect(headers["content-security-policy"]).toMatch(/connect-src 'self'.*frame-ancestors 'none'.*form-action 'self'/);
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  const consent = (await request.get("/oauth/consent", { maxRedirects: 0 })).headers();
  expect(consent["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(consent["content-security-policy"]).not.toContain("form-action");
});

test("sign-in returns to the page that was asked for, never to another site", async ({ page }) => {
  const id = await documentId("code-of-conduct");
  await page.goto(`/documents/${id}`);
  await page.waitForURL(/\/login\?next=/);
  await page.getByRole("button", { name: /Ayşe Yılmaz/ }).click();
  await page.waitForURL(`**/documents/${id}`);

  await page.context().clearCookies();
  await page.goto("/login?next=//evil.example/x");
  await page.getByRole("button", { name: /Ayşe Yılmaz/ }).click();
  await page.waitForURL((url) => url.pathname === "/" && url.hostname === "localhost");
});

test("chat explains an expired session and an overlong question instead of hanging", async ({ page, request }) => {
  expect((await request.post("/api/chat", { data: { question: "x" }, maxRedirects: 0 })).status()).toBe(401);

  await loginAs(page, "Ayşe Yılmaz");
  await page.getByLabel("Question").fill("a".repeat(2001));
  await expect(page.getByRole("button", { name: "Ask" })).toBeDisabled();
  await expect(page.getByText("2001 / 2000 characters")).toBeVisible();

  await page.getByLabel("Question").fill("Yıllık izin hakkım kaç gün?");
  await page.context().clearCookies();
  await page.getByRole("button", { name: "Ask" }).click();
  await expect(page.getByText(/session has expired/)).toBeVisible();
});

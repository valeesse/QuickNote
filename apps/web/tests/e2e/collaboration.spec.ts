import { expect, test, type BrowserContext, type Page } from "@playwright/test";

const password = "collaboration-test-password";

async function authenticate(page: Page, email: string, register = false) {
  await page.goto("/");
  if (register) await page.getByRole("button", { name: "立即注册" }).click();
  await page.getByPlaceholder("user@example.com").fill(email);
  await page.getByPlaceholder("至少 10 个字符").fill(password);
  await page.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "新建便签" }).first()).toBeVisible();
}

async function createMarkdownNote(page: Page, content: string): Promise<string> {
  return page.evaluate(async (markdown) => {
    const response = await fetch("/api/notes", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: markdown }),
    });
    if (!response.ok) throw new Error(await response.text());
    return (await response.json()).id as string;
  }, content);
}

async function openNote(page: Page, id: string) {
  await page.goto("/");
  const summary = page.locator(`[data-note-id="${id}"]`);
  const editor = page.locator(".cm-content");
  await expect(summary.or(editor)).toBeVisible();
  if (!(await editor.isVisible())) await summary.click();
  await expect(editor).toBeVisible();
}

async function loginSecond(context: BrowserContext, email: string): Promise<Page> {
  const page = await context.newPage();
  await authenticate(page, email);
  return page;
}

test("Yjs source bootstraps once, merges clients, and restores an offline browser draft", async ({ browser }) => {
  const email = `collab-${Date.now()}@example.com`;
  const firstContext = await browser.newContext();
  const secondContext = await browser.newContext();
  const first = await firstContext.newPage();
  await authenticate(first, email, true);
  const noteId = await createMarkdownNote(first, "# 协同测试\n\nmarkdown-source-once");
  const second = await loginSecond(secondContext, email);

  await Promise.all([openNote(first, noteId), openNote(second, noteId)]);
  await expect(first.locator(".cm-content")).toContainText("markdown-source-once");
  await expect(second.locator(".cm-content")).toContainText("markdown-source-once");
  await expect(first.locator(".cm-content")).not.toContainText("markdown-source-oncemarkdown-source-once");

  await Promise.all([
    first.locator(".cm-content").press("Control+End").then(() => first.locator(".cm-content").type(" alpha-live")),
    second.locator(".cm-content").press("Control+End").then(() => second.locator(".cm-content").type(" beta-live")),
  ]);
  await expect(first.locator(".cm-content")).toContainText("alpha-live");
  await expect(first.locator(".cm-content")).toContainText("beta-live");
  await expect(second.locator(".cm-content")).toContainText("alpha-live");
  await expect(second.locator(".cm-content")).toContainText("beta-live");
  await expect(first.getByText("已同步", { exact: true })).toBeVisible();

  await secondContext.setOffline(true);
  await second.locator(".cm-content").press("Control+End");
  await second.locator(".cm-content").type(" durable-offline");
  await expect(second.locator(".cm-content")).toContainText("durable-offline");
  await second.waitForTimeout(500);
  await second.close();
  await secondContext.setOffline(false);
  const restored = await secondContext.newPage();
  await openNote(restored, noteId);
  await expect(restored.locator(".cm-content")).toContainText("durable-offline");
  await expect(first.locator(".cm-content")).toContainText("durable-offline");
  await expect(restored.getByText("已同步", { exact: true })).toBeVisible();

  const searchMatches = await restored.evaluate(async () => {
    const response = await fetch("/api/notes/search?q=durable-offline", { credentials: "include" });
    return (await response.json()) as Array<{ id: string }>;
  });
  expect(searchMatches.some((note) => note.id === noteId)).toBeTruthy();
  await firstContext.close();
  await secondContext.close();
});

import { expect, test, type Page } from "@playwright/test";
import { installMockBackend } from "./support";
import { writeFile } from "node:fs/promises";

const TARGET_BYTES = Number(process.env.LARGE_MD_MIB || 45) * 1024 * 1024;
const REPORT_PATH = "test-results/large-markdown-performance.json";

test.skip(!process.env.RUN_LARGE_MD, "Set RUN_LARGE_MD=1 to run the 45 MiB stress test");
test.setTimeout(12 * 60 * 1000);

test("45 MiB complex Markdown feature and performance profile", async ({ page }) => {
  await installMockBackend(page);
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  await installInstrumentation(page);

  const markdown = createLargeMarkdown(TARGET_BYTES);
  expect(Buffer.byteLength(markdown, "utf8")).toBe(TARGET_BYTES);

  const importStartedAt = Date.now();
  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  await fileChooser.setFiles({
    name: "quicknote-45mib-complex.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(markdown, "utf8"),
  });
  await expect.poll(() => editorMetrics(page).then((value) => value.hasSentinel), { timeout: 3 * 60 * 1000 }).toBe(true);
  const importMs = Date.now() - importStartedAt;

  const structure = await editorMetrics(page);

  const previewStartedAt = Date.now();
  await page.getByTitle("切换到阅读视图").click();
  await expect(page.getByTestId("markdown-preview")).toBeVisible({ timeout: 2 * 60 * 1000 });
  await expect(page.locator(".markdown-preview-heading").first()).toBeVisible({ timeout: 2 * 60 * 1000 });
  const previewOpenMs = Date.now() - previewStartedAt;
  const previewStructure = await page.getByTestId("markdown-preview").evaluate((preview) => ({
    blocks: preview.querySelectorAll(".markdown-preview-block").length,
    domElements: preview.querySelectorAll("*").length,
    scrollHeight: preview.scrollHeight,
  }));
  await page.getByTitle("切换到 Markdown 编辑").click();
  await expect(page.locator(".cm-content")).toBeVisible();

  const tocStartedAt = Date.now();
  await page.getByTitle("显示悬浮目录").click();
  await expect(page.getByRole("navigation", { name: "文档目录" })).toBeVisible({ timeout: 2 * 60 * 1000 });
  const tocOpenMs = Date.now() - tocStartedAt;
  const tocItems = await page.getByRole("navigation", { name: "文档目录" }).locator("li").count();

  const collapseStartedAt = Date.now();
  await page.locator(".incremental-editor > div").first().evaluate((mount: HTMLDivElement & { editorView?: any }) => {
    const view = mount.editorView;
    for (let lineNumber = 1; lineNumber <= Math.min(100, view.state.doc.lines); lineNumber += 1) {
      const line = view.state.doc.line(lineNumber);
      if (line.text === "# 章 1") {
        view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
        break;
      }
    }
  });
  const chapterHeading = page
    .locator(".cm-heading-1:not(.cm-card-title-line)")
    .filter({ hasText: "章 1" })
    .first();
  const foldNumber = chapterHeading.locator(".cm-heading-number-toggle");
  await expect(foldNumber).toBeVisible();
  await foldNumber.click();
  await expect(page.locator(".cm-content")).not.toContainText("段落 1 正文");
  const collapseMs = Date.now() - collapseStartedAt;
  await foldNumber.click();

  const searchStartedAt = Date.now();
  await page.getByTitle("查找替换").click();
  await page.locator(".cm-search input[name=search]").fill("LARGE_MD_END_SENTINEL");
  await page.locator(".cm-search button[name=next]").click();
  await expect(page.locator(".cm-content")).toContainText("LARGE_MD_END_SENTINEL", { timeout: 2 * 60 * 1000 });
  const searchMs = Date.now() - searchStartedAt;
  await page.locator(".cm-search button[name=close]").click();

  const editStartedAt = Date.now();
  await page.locator(".cm-content").click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+End" : "Control+End");
  await page.keyboard.type(" EDIT_OK");
  await expect(page.locator(".cm-content")).toContainText("EDIT_OK");
  const editMs = Date.now() - editStartedAt;

  const exportStartedAt = Date.now();
  await page.getByTitle("复制为 Markdown").click();
  await expect.poll(
    () => page.evaluate(() => (window as any).__largeMdMetrics.clipboardBytes),
    { timeout: 5 * 60 * 1000 },
  ).toBeGreaterThan(TARGET_BYTES * 0.8);
  const exportMs = Date.now() - exportStartedAt;

  // Import is now one atomic document replacement rather than a synthetic
  // editor patch. Only the subsequent keystroke must use the incremental path.
  await expect.poll(() => page.evaluate(() => (window as any).__largeMdMetrics.patchCalls), { timeout: 60_000 }).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => (window as any).__largeMdMetrics.lastPatchInsertBytes), { timeout: 60_000 }).toBeLessThan(1024);

  // Report the live set, not V8's unreclaimed peak allocation. Peak blocking
  // time is captured separately by Long Task entries.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.collectGarbage");
  await cdp.detach();
  const browserMetrics = await page.evaluate(() => {
    const memory = (performance as Performance & { memory?: {
      usedJSHeapSize: number;
      totalJSHeapSize: number;
      jsHeapSizeLimit: number;
    } }).memory;
    return {
      ...(window as any).__largeMdMetrics,
      memory: memory ? {
        usedJSHeapSize: memory.usedJSHeapSize,
        totalJSHeapSize: memory.totalJSHeapSize,
        jsHeapSizeLimit: memory.jsHeapSizeLimit,
      } : null,
    };
  });

  const report = {
    generatedAt: new Date().toISOString(),
    fileBytes: TARGET_BYTES,
    timingsMs: { import: importMs, previewOpen: previewOpenMs, tocOpen: tocOpenMs, collapse: collapseMs, search: searchMs, edit: editMs, export: exportMs },
    structure: { ...structure, tocItems, preview: previewStructure },
    browser: browserMetrics,
  };
  expect(importMs).toBeLessThan(10_000);
  expect(previewOpenMs).toBeLessThan(10_000);
  expect(tocOpenMs).toBeLessThan(3_000);
  expect(collapseMs).toBeLessThan(500);
  expect(editMs).toBeLessThan(2_000);
  expect(structure.domElements).toBeLessThan(300);
  expect(structure.renderedLines).toBeLessThan(100);
  expect(previewStructure.blocks).toBeLessThan(30);
  expect(previewStructure.domElements).toBeLessThan(200);
  await test.info().attach("large-markdown-performance", {
    body: Buffer.from(JSON.stringify(report, null, 2)),
    contentType: "application/json",
  });
  await page.evaluate((value) => console.info("LARGE_MD_PERFORMANCE", value), report);
  await test.info().attach(REPORT_PATH, {
    body: Buffer.from(JSON.stringify(report, null, 2)),
    contentType: "application/json",
  });
  await writeFile(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
});

async function installInstrumentation(page: Page): Promise<void> {
  await page.route("https://images.example.test/**", (route) => route.fulfill({
    status: 200,
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>',
  }));

  await page.evaluate(() => {
    const metrics = {
      longTasks: [] as number[],
      journalBytes: 0,
      journalQuotaError: "",
      savedBytes: 0,
      saveCalls: 0,
      patchCalls: 0,
      patchInsertBytes: 0,
      lastPatchInsertBytes: 0,
      patchVersion: 1,
      clipboardBytes: 0,
    };
    (window as any).__largeMdMetrics = metrics;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) metrics.longTasks.push(entry.duration);
      }).observe({ type: "longtask", buffered: true });
    } catch {
      // Long Task API is optional.
    }

    const nativeSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key: string, value: string) {
      if (key === "quicknote-draft-journal-v1") {
        metrics.journalBytes = new TextEncoder().encode(value).byteLength;
        try {
          nativeSetItem.call(this, key, value);
        } catch (error) {
          metrics.journalQuotaError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        }
        return;
      }
      nativeSetItem.call(this, key, value);
    };

    const internals = (window as any).__TAURI_INTERNALS__;
    const nativeInvoke = internals.invoke.bind(internals);
    internals.invoke = async (command: string, args: any = {}) => {
      if (command === "patch_note") {
        metrics.patchCalls += 1;
        metrics.lastPatchInsertBytes = (args.patches || []).reduce((sum: number, patch: any) => sum + new TextEncoder().encode(String(patch.insert || "")).byteLength, 0);
        metrics.patchInsertBytes += metrics.lastPatchInsertBytes;
        metrics.patchVersion += 1;
        return { version: metrics.patchVersion, title: "大文档", preview: "", updated_at: new Date().toISOString() };
      }
      if (command !== "update_note") return nativeInvoke(command, args);
      metrics.saveCalls += 1;
      metrics.savedBytes = new TextEncoder().encode(String(args.content ?? "")).byteLength;
      const notes = JSON.parse(localStorage.getItem("quicknote-e2e-db") || "[]");
      const note = notes.find((entry: any) => entry.id === args.id) ?? notes[0];
      return {
        ...note,
        content: args.content,
        updated_at: new Date().toISOString(),
        version: Number(note?.version ?? 0) + 1,
      };
    };

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          metrics.clipboardBytes = new TextEncoder().encode(value).byteLength;
        },
        readText: async () => "",
      },
    });
  });
}

async function editorMetrics(page: Page) {
  return page.locator(".incremental-editor > div").first().evaluate((mount: HTMLDivElement & { editorView?: any }) => {
    const view = mount.editorView;
    const markdown = view?.state.doc.toString() || "";
    return {
      textChars: view?.state.doc.length || 0,
      lines: view?.state.doc.lines || 0,
      hasSentinel: markdown.endsWith("LARGE_MD_END_SENTINEL"),
      domElements: mount.querySelectorAll("*").length,
      renderedLines: mount.querySelectorAll(".cm-line").length,
    };
  });
}

function createLargeMarkdown(targetBytes: number): string {
  const blocks: string[] = [];
  const filler = "performance payload with unicode 中文 and markdown-safe content. ".repeat(1_700);
  let size = 0;
  let index = 0;
  while (size < targetBytes - 200_000) {
    const block = [
      `# 章 ${index}`,
      `段落 ${index} 正文 ${filler}`,
      `## 节 ${index}.1`,
      `### 小节 ${index}.1.1`,
      `#### 配置 ${index}.1.1.1`,
      `##### 本地项 ${index}`,
      `###### 子配置 ${index}`,
      `####### 末级 ${index}`,
      `- 列表 A ${index}`,
      `- [链接 ${index}](https://example.test/docs/${index})`,
      `> 引用 ${index}`,
      "| 名称 | 值 |",
      "| --- | ---: |",
      `| item-${index} | ${index} |`,
      `[![图片 ${index}](https://images.example.test/${index}.svg)](https://example.test/image/${index})`,
      "```text",
      `code-${index}=value`,
      "```",
      "",
    ].join("\n");
    blocks.push(block);
    size += Buffer.byteLength(block, "utf8");
    index += 1;
  }

  const sentinel = "\n# 最终章节\nLARGE_MD_END_SENTINEL";
  const sentinelBytes = Buffer.byteLength(sentinel, "utf8");
  const remaining = targetBytes - size - sentinelBytes;
  if (remaining < 0) throw new Error("Generated fixture exceeded target size");
  blocks.push(`\n${"x".repeat(Math.max(0, remaining - 1))}`);
  blocks.push(sentinel);
  const result = blocks.join("");
  if (Buffer.byteLength(result, "utf8") !== targetBytes) {
    throw new Error(`Fixture size mismatch: ${Buffer.byteLength(result, "utf8")} != ${targetBytes}`);
  }
  return result;
}

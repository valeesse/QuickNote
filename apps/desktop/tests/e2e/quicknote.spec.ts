import { expect, test } from "@playwright/test";
import { installMockBackend, noteItem } from "./support";

test.beforeEach(async ({ page }) => installMockBackend(page));

test("creates, edits, inserts an image, searches, and restores after reload", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const editor = page.locator(".tiptap").first();
  await expect(editor).toBeVisible();

  const emptyTitle = page.locator(".cm-empty-card-title-line");
  await expect(emptyTitle).toContainText("请输入标题");
  await expect(emptyTitle).toHaveCSS("font-size", "28px");
  await expect(emptyTitle).toHaveCSS("min-height", "60px");
  const emptySource = await page.locator(".incremental-editor > div").first().evaluate(
    (mount: HTMLDivElement & { editorView?: any }) => mount.editorView?.state.doc.toString(),
  );
  expect(emptySource).toBe("");

  await editor.click();
  await page.keyboard.type("中文搜索便签");
  await expect(page.locator(".cm-card-title-placeholder")).toHaveCount(0);
  const titledSource = await page.locator(".incremental-editor > div").first().evaluate(
    (mount: HTMLDivElement & { editorView?: any }) => mount.editorView?.state.doc.toString(),
  );
  expect(titledSource).toBe("# 中文搜索便签");
  expect(await editor.innerText()).not.toContain("#");
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");
  await expect(page.locator(".cm-card-title-placeholder")).toHaveText("请输入标题");
  await page.keyboard.type("中文搜索便签");
  await expect(page.getByText("已保存")).toBeVisible();

  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("插入图片").click();
  const fileChooser = await chooser;
  await fileChooser.setFiles({
    name: "pixel.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64"
    ),
  });
  await expect(editor).toContainText("![pixel.png](attachment://");
  await expect(page.getByText("保存中")).toBeVisible();
  await expect(page.getByText("已保存")).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("quicknote-e2e-db") || "")
    )
    .toContain("attachment://");

  await page.keyboard.press(process.platform === "darwin" ? "Meta+Home" : "Control+Home");
  const sourceImage = page.locator(".cm-markdown-image img");
  await expect(sourceImage).toHaveCount(1);
  await expect(sourceImage).toHaveAttribute("alt", "pixel.png");

  await page.getByTitle("切换到阅读视图").click();
  await expect(page.locator(".markdown-preview img")).toHaveCount(1);

  await page.reload();
  const restoredNote = noteItem(page, "中文搜索便签");
  await expect(restoredNote).toBeVisible();
  await restoredNote.click();
  await expect(page.locator(".markdown-preview img")).toHaveCount(1);

  await page.getByPlaceholder("搜索便签...").fill("中文搜索");
  await expect(noteItem(page, "中文搜索便签")).toBeVisible();
});

test("flushes the current draft before switching notes", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const editor = page.locator(".tiptap").first();
  await editor.click();
  await page.keyboard.type("不会丢失的第一条便签");

  await page.getByTitle("新建便签 (Ctrl+N)").click();
  await editor.click();
  await page.keyboard.type("第二条便签");
  await expect(page.getByText("已保存")).toBeVisible();

  await page.reload();
  await expect(noteItem(page, "不会丢失的第一条便签")).toBeVisible();
  await expect(noteItem(page, "第二条便签")).toBeVisible();
});

test("switches repeatedly between existing notes", async ({ page }) => {
  await page.evaluate(() => {
    const now = new Date().toISOString();
    localStorage.setItem("quicknote-e2e-db", JSON.stringify(
      ["第一条", "第二条", "第三条"].map((title, index) => ({
        id: `note-${index + 1}`,
        title,
        content: `<p>${title}</p>`,
        is_pinned: false,
        created_at: now,
        updated_at: now,
        version: 1,
        is_deleted: false,
        tags: [],
      })),
    ));
  });
  await page.reload();

  for (const title of ["第一条", "第二条", "第三条", "第一条"]) {
    await noteItem(page, title).click();
    await expect(page.locator(".tiptap")).toContainText(title);
  }
});

test("switching notes does not change their modification time", async ({ page }) => {
  const originalUpdatedAt = "2024-01-02T03:04:05.000Z";
  await page.evaluate((updatedAt) => {
    localStorage.setItem("quicknote-e2e-db", JSON.stringify(
      ["第一条旧便签", "第二条旧便签"].map((title, index) => ({
        id: `unchanged-note-${index + 1}`,
        title,
        content: `<p>${title}</p>`,
        is_pinned: false,
        created_at: updatedAt,
        updated_at: updatedAt,
        version: 1,
        is_deleted: false,
        tags: [],
      })),
    ));
  }, originalUpdatedAt);
  await page.reload();

  await noteItem(page, "第一条旧便签").click();
  await expect(page.locator(".tiptap")).toContainText("第一条旧便签");
  await noteItem(page, "第二条旧便签").click();
  await expect(page.locator(".tiptap")).toContainText("第二条旧便签");
  await page.waitForTimeout(700);

  const notes = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("quicknote-e2e-db") || "[]") as Array<{
      updated_at: string;
      version: number;
    }>,
  );
  expect(notes.every((note) => note.updated_at === originalUpdatedAt)).toBe(true);
  expect(notes.every((note) => note.version === 1)).toBe(true);
});

test("keeps the latest selection while the previous note is still saving", async ({ page }) => {
  await page.evaluate(() => {
    const now = new Date().toISOString();
    localStorage.setItem("quicknote-e2e-save-delay", "400");
    localStorage.setItem("quicknote-e2e-db", JSON.stringify(
      ["待保存便签", "中间便签", "最终便签"].map((title, index) => ({
        id: `saving-note-${index + 1}`,
        title,
        content: `<p>${title}</p>`,
        is_pinned: false,
        created_at: now,
        updated_at: now,
        version: 1,
        is_deleted: false,
        tags: [],
      })),
    ));
  });
  await page.reload();

  await noteItem(page, "待保存便签").click();
  const editor = page.locator(".tiptap").first();
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.type("修改");
  await expect(page.getByText("保存中")).toBeVisible();

  await noteItem(page, "中间便签").click();
  await noteItem(page, "最终便签").click();

  await expect(editor).toContainText("最终便签", { timeout: 5_000 });
  await expect(editor).not.toContainText("中间便签");
});

test("switches from search results to a tag filter", async ({ page }) => {
  await page.evaluate(() => {
    const now = new Date().toISOString();
    localStorage.setItem("quicknote-e2e-db", JSON.stringify([
      {
        id: "work-note",
        title: "工作记录",
        content: "<p>工作记录</p>",
        is_pinned: false,
        created_at: now,
        updated_at: now,
        version: 1,
        is_deleted: false,
        tags: ["工作"],
      },
      {
        id: "personal-note",
        title: "个人记录",
        content: "<p>个人记录</p>",
        is_pinned: false,
        created_at: now,
        updated_at: now,
        version: 1,
        is_deleted: false,
        tags: ["个人"],
      },
    ]));
  });
  await page.reload();

  const search = page.getByPlaceholder("搜索便签...");
  await search.fill("个人");
  const personalNote = noteItem(page, "个人记录");
  await expect(personalNote).toBeVisible();
  await personalNote.click();
  await expect(page.locator(".tiptap")).toContainText("个人记录");

  await page.getByTitle("#工作").click();

  await expect(search).toHaveValue("");
  await expect(noteItem(page, "工作记录")).toBeVisible();
  await expect(noteItem(page, "个人记录")).toHaveCount(0);
  await expect(page.locator(".tiptap")).toContainText("工作记录");
});

test("skips automatic sync when there are no local changes", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("quicknote-e2e-sync-enabled", "true"));
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => Number(localStorage.getItem("quicknote-e2e-sync-count") || 0)))
    .toBe(1);

  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect
    .poll(() => page.evaluate(() => Number(localStorage.getItem("quicknote-e2e-sync-check-count") || 0)))
    .toBeGreaterThan(0);
  expect(await page.evaluate(() => Number(localStorage.getItem("quicknote-e2e-sync-count") || 0))).toBe(1);
});

test("pulls a remote change even when this device has no local changes", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("quicknote-e2e-sync-enabled", "true"));
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => Number(localStorage.getItem("quicknote-e2e-sync-count") || 0)))
    .toBe(1);

  await page.evaluate(() => {
    localStorage.setItem("quicknote-e2e-sync-remote-dirty", "true");
    window.dispatchEvent(new Event("focus"));
  });
  await expect
    .poll(() => page.evaluate(() => Number(localStorage.getItem("quicknote-e2e-sync-count") || 0)))
    .toBe(2);
});

test("does not roll back newer typing when an older save finishes", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("quicknote-e2e-save-delay", "400"));
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const editor = page.locator(".tiptap").first();
  await editor.click();
  await page.keyboard.type("第一段");
  await expect(page.getByText("保存中")).toBeVisible();
  await page.waitForTimeout(550);
  await page.keyboard.type("第二段");
  await expect(editor).toContainText("第一段第二段");
  await expect(page.getByText("已保存")).toBeVisible({ timeout: 5_000 });

  await page.reload();
  const restored = noteItem(page, "第一段第二段");
  await expect(restored).toBeVisible();
});

test("recovers a journaled draft when reloaded before debounce", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const editor = page.locator(".tiptap").first();
  await editor.click();
  await page.keyboard.type("崩溃后恢复的草稿");
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("quicknote-draft-journal-v1")))
    .toContain("崩溃后恢复的草稿");

  await page.reload();
  await expect(noteItem(page, "崩溃后恢复的草稿")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("quicknote-draft-journal-v1")))
    .toBeNull();
});

test("keeps a failed draft journal until a later retry succeeds", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("quicknote-e2e-save-failures", "3"));
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const editor = page.locator(".tiptap").first();
  await editor.click();
  await page.keyboard.type("失败后仍保留");

  await expect(page.getByText("simulated save failure", { exact: true })).toBeVisible({ timeout: 5_000 });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("quicknote-draft-journal-v1")))
    .toContain("失败后仍保留");

  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("已保存")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("quicknote-draft-journal-v1")))
    .toBeNull();
});

test("keeps Yjs authoritative when a synced Markdown projection is stale", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const editor = page.locator(".tiptap").first();
  await editor.click();
  await page.keyboard.type("本地版本");
  await expect(page.getByText("已保存")).toBeVisible();

  await page.evaluate(() => {
    localStorage.setItem("quicknote-e2e-sync-enabled", "true");
    localStorage.setItem("quicknote-e2e-sync-delay", "800");
    localStorage.setItem("quicknote-e2e-remote-content", "<p>远端新版本</p>");
  });
  await page.reload();
  await noteItem(page, "本地版本").click();
  await expect(editor).toContainText("本地版本");
  await page.waitForTimeout(1_500);
  await expect(editor).toContainText("本地版本");
  await expect(editor).not.toContainText("远端新版本");
});

test("edits canonical markdown source and renders a sanitized reading view", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();

  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  await fileChooser.setFiles({
    name: "note.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Markdown 标题\n\n- 任务一", "utf-8"),
  });

  await expect(page.locator(".cm-heading-1")).toContainText("Markdown 标题");

  const editor = page.locator(".tiptap").first();
  await editor.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.type("# 实时标题");
  await expect(page.locator(".cm-heading-1")).toContainText("实时标题");

  await page.keyboard.press("Enter");
  await page.keyboard.type("无*b* 无~~实时~~ 无**粗体** 无==高亮== 无`代码` ");
  await expect(editor).toContainText("无*b*");

  await page.getByTitle("切换到阅读视图").click();
  const preview = page.getByTestId("markdown-preview");
  await expect(preview.locator("h1")).toContainText("实时标题");
  await expect(preview.locator("em")).toHaveText("b");
  await expect(preview.locator("del")).toHaveText("实时");
  await expect(preview.locator("strong")).toHaveText("粗体");
  await expect(preview.locator("code")).toHaveText("代码");
  await expect(preview).not.toContainText("**粗体**");

  await expect(page.getByTitle("复制为 Markdown")).toBeVisible();
  await expect(page.getByTitle("导出 Markdown")).toBeVisible();
});

test("normalizes Word semantics to Markdown and applies the shared document typography", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  await expect(page.locator(".cm-content")).toBeVisible();
  await page.evaluate((wordHtml) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/html", wordHtml);
    clipboardData.setData("text/plain", "1 研究方法");
    document.querySelector<HTMLElement>(".cm-content")!.dispatchEvent(new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData,
    }));
  }, `
        <html><head><style>
          p.MsoHeading1 { mso-style-name:"Heading 1"; mso-outline-level:1; font-size:16pt; font-weight:bold; }
          p.MsoHeading2 { mso-style-name:"Heading 2"; mso-outline-level:2; font-size:13pt; font-weight:bold; }
        </style></head><body>
          <p class="MsoHeading1"><span>1 研究方法</span></p>
          <p class="MsoHeading2"><span>1.1 系统建设目标与总体设计原则</span></p>
          <p class="MsoNormal" style="text-indent:22pt">本研究面向临床决策支持系统，包含<span style="font-weight:bold">文本化信息</span>。</p>
          <p class="MsoListParagraph" style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">1.<span>&nbsp;&nbsp;</span></span><b>知识可更新。</b> 指南变化时更新知识库。</p>
          <table><tr><td>模型</td><td>参数</td></tr><tr><td>Qwen3</td><td>32B</td></tr></table>
        </body></html>`);

  const markdown = await page.locator(".incremental-editor > div").first().evaluate((mount: HTMLDivElement & { editorView?: any }) => mount.editorView?.state.doc.toString());
  expect(markdown).toContain("# 研究方法");
  expect(markdown).toContain("## 系统建设目标与总体设计原则");
  expect(markdown).not.toContain("# 1 研究方法");
  expect(markdown).toContain("**文本化信息**");
  expect(markdown).toContain("1. **知识可更新。** 指南变化时更新知识库。");
  expect(markdown).toContain("| 模型 | 参数 |");
  expect(markdown).toContain("| Qwen3 | 32B |");

  await expect(page.locator(".cm-heading-number").nth(0)).toHaveText("一、");
  await expect(page.locator(".cm-heading-number").nth(1)).toHaveText("1.1");
  await page.getByTitle("切换到阅读视图").click();
  const preview = page.getByTestId("markdown-preview");
  await expect(preview.locator("h1")).toHaveText("研究方法");
  await expect(preview.locator("h2")).toContainText("1.1系统建设目标与总体设计原则");
  await expect(preview.locator("strong").filter({ hasText: "文本化信息" })).toBeVisible();
  await expect(preview.locator("table")).toBeVisible();
  const typography = await page.evaluate(() => {
    const content = document.querySelector<HTMLElement>(".markdown-preview")!;
    const headingOne = document.querySelector<HTMLElement>(".markdown-preview h1")!;
    const headingTwo = document.querySelector<HTMLElement>(".markdown-preview h2")!;
    const titleBlock = document.querySelector<HTMLElement>(".markdown-preview-heading-1")!;
    const prose = document.querySelector<HTMLElement>(".markdown-preview p")!;
    const list = document.querySelector<HTMLElement>(".markdown-preview ol")!;
    const headingOneStyle = getComputedStyle(headingOne);
    const proseStyle = getComputedStyle(prose);
    const listStyle = getComputedStyle(list);
    return {
      contentWidth: content.getBoundingClientRect().width,
      headingOneSize: Number.parseFloat(headingOneStyle.fontSize),
      headingOneLineHeight: Number.parseFloat(headingOneStyle.lineHeight),
      headingOneBorder: getComputedStyle(titleBlock).borderBottomStyle,
      headingTwoSize: Number.parseFloat(getComputedStyle(headingTwo).fontSize),
      bodySize: Number.parseFloat(proseStyle.fontSize),
      bodyLineHeight: Number.parseFloat(proseStyle.lineHeight),
      bodyBottomGap: Number.parseFloat(proseStyle.marginBottom),
      firstLineIndent: Number.parseFloat(proseStyle.textIndent),
      listPaddingLeft: Number.parseFloat(listStyle.paddingLeft),
    };
  });
  expect(typography.contentWidth).toBeLessThanOrEqual(56 * 16);
  expect(typography.headingOneSize).toBeCloseTo(28, 1);
  expect(typography.headingOneLineHeight / typography.headingOneSize).toBeCloseTo(1.35, 2);
  expect(typography.headingOneBorder).toBe("solid");
  expect(typography.headingTwoSize).toBeCloseTo(22.4, 1);
  expect(typography.bodySize).toBeCloseTo(16, 1);
  expect(typography.bodyLineHeight / typography.bodySize).toBeCloseTo(1.65, 2);
  expect(typography.bodyBottomGap).toBeCloseTo(8, 1);
  expect(typography.firstLineIndent).toBe(0);
  expect(typography.listPaddingLeft / typography.bodySize).toBeCloseTo(1.75, 2);
});

test("renders Markdown image blocks and uses one shared block-after gap", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
  await fileChooser.setFiles({
    name: "rhythm.md",
    mimeType: "text/markdown",
    buffer: Buffer.from([
      "# 块节奏",
      "",
      "正文段落。",
      "",
      `![像素图](${pixel})`,
      "",
      "| 名称 | 数量 |",
      "| --- | ---: |",
      "| 苹果 | 2 |",
    ].join("\n"), "utf-8"),
  });

  const projectedImage = page.locator('.cm-markdown-image img[alt="像素图"]');
  await expect(projectedImage).toBeVisible();
  const sourceRhythm = await page.locator(".cm-content").evaluate((root) => {
    const lines = Array.from(root.querySelectorAll<HTMLElement>(".cm-line"));
    const paragraph = lines.find((line) => line.textContent?.includes("正文段落"))!;
    const empty = lines.find((line) => !line.textContent?.trim())!;
    const image = lines.find((line) => line.querySelector(".cm-markdown-image"))!;
    const tableHeader = lines.find((line) => line.textContent?.includes("名称"))!;
    const tableDelimiter = lines.find((line) => line.textContent?.includes("---"))!;
    const tableEnd = lines.find((line) => line.textContent?.includes("苹果"))!;
    return [paragraph, empty, image, tableHeader, tableDelimiter, tableEnd].map((line) => ({
      paddingBottom: Number.parseFloat(getComputedStyle(line).paddingBottom),
      lineHeight: Number.parseFloat(getComputedStyle(line).lineHeight),
      height: line.getBoundingClientRect().height,
    }));
  });
  expect([sourceRhythm[0], sourceRhythm[1], sourceRhythm[2], sourceRhythm[5]]
    .every((item) => Math.abs(item!.paddingBottom - 8) < 1)).toBe(true);
  expect(sourceRhythm[3]!.paddingBottom).toBe(0);
  expect(sourceRhythm[4]!.paddingBottom).toBe(0);
  expect(sourceRhythm[1]!.height).toBeCloseTo(sourceRhythm[1]!.lineHeight + 8, 1);
  await projectedImage.click();
  await expect(page.locator(".cm-content")).toContainText("![像素图](data:image/png;base64,");
  await page.getByTitle("切换到阅读视图").click();
  const preview = page.getByTestId("markdown-preview");
  await expect(preview.locator('img[alt="像素图"]')).toBeVisible();
  await expect(preview.locator("table")).toBeVisible();
  const gaps = await preview.evaluate((root) => {
    const heading = root.querySelector<HTMLElement>(".markdown-preview-heading")!;
    const paragraph = Array.from(root.querySelectorAll<HTMLElement>("p")).find((item) => item.textContent?.includes("正文段落"))!;
    const imageParagraph = root.querySelector<HTMLImageElement>('img[alt="像素图"]')!.closest<HTMLElement>("p")!;
    const table = root.querySelector<HTMLElement>("table")!;
    return [heading, paragraph, imageParagraph, table].map((element) => Number.parseFloat(getComputedStyle(element).marginBottom));
  });
  expect(new Set(gaps)).toEqual(new Set([8]));
});

test("applies one block rhythm to adjacent text and empty paragraphs", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  await fileChooser.setFiles({
    name: "paragraph-rhythm.md",
    mimeType: "text/markdown",
    buffer: Buffer.from([
      "# 卡片标题",
      "## 相邻标题",
      "第一段",
      "第二段很长，用于验证自动折行只增加行高，不会在同一段的视觉折行之间重复增加段后间距。".repeat(12),
      "",
      "第三段",
    ].join("\n"), "utf-8"),
  });

  const metrics = await page.locator(".cm-content").evaluate((root) => {
    const lines = Array.from(root.querySelectorAll<HTMLElement>(".cm-line"));
    const measure = (line: HTMLElement) => {
      const style = getComputedStyle(line);
      return {
        height: line.getBoundingClientRect().height,
        lineHeight: Number.parseFloat(style.lineHeight),
        paddingBottom: Number.parseFloat(style.paddingBottom),
      };
    };
    return {
      first: measure(lines.find((line) => line.textContent === "第一段")!),
      wrapped: measure(lines.find((line) => line.textContent?.startsWith("第二段很长"))!),
      empty: measure(lines.find((line) => !line.textContent?.trim())!),
      third: measure(lines.find((line) => line.textContent === "第三段")!),
    };
  });
  for (const item of [metrics.first, metrics.wrapped, metrics.empty, metrics.third]) {
    expect(item.paddingBottom).toBeCloseTo(8, 1);
  }
  expect(metrics.first.height).toBeCloseTo(metrics.first.lineHeight + 8, 1);
  expect(metrics.empty.height).toBeCloseTo(metrics.first.height, 1);
  expect(metrics.third.height).toBeCloseTo(metrics.first.height, 1);
  const wrappedVisualLines = (metrics.wrapped.height - metrics.wrapped.paddingBottom) / metrics.wrapped.lineHeight;
  expect(wrappedVisualLines).toBeCloseTo(Math.round(wrappedVisualLines), 1);

  await page.getByTitle("切换到阅读视图").click();
  const preview = page.getByTestId("markdown-preview");
  await expect(preview.locator("p")).toHaveCount(3);
  await expect(preview.locator(".markdown-preview-empty-paragraph")).toHaveCount(1);
  const previewRhythm = await preview.evaluate((root) => {
    const paragraphs = Array.from(root.querySelectorAll<HTMLElement>("p"));
    const empty = root.querySelector<HTMLElement>(".markdown-preview-empty-paragraph")!;
    return {
      margins: paragraphs.map((paragraph) => Number.parseFloat(getComputedStyle(paragraph).marginBottom)),
      emptyHeight: empty.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(root.querySelector<HTMLElement>(".markdown-preview")!).lineHeight),
    };
  });
  expect(new Set(previewRhythm.margins)).toEqual(new Set([8]));
  expect(previewRhythm.emptyHeight).toBeCloseTo(previewRhythm.lineHeight + 8, 1);
});

test("numbers seven heading levels dynamically and round-trips markdown tables", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();

  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  await fileChooser.setFiles({
    name: "outline-table.md",
    mimeType: "text/markdown",
    buffer: Buffer.from([
      "# 第一章",
      "",
      "## 范围",
      "",
      "####### 深层标题",
      "",
      "# 第二章",
      "",
      "| 名称 | 数量 |",
      "| --- | ---: |",
      "| 苹果 | 2 |",
    ].join("\n"), "utf-8"),
  });

  const headings = page.locator(".cm-heading-line");
  await expect(headings).toHaveCount(4);
  await expect(page.locator(".cm-heading-number").nth(0)).toHaveText("一、");
  await expect(page.locator(".cm-heading-number").nth(1)).toHaveText("1.1");
  await expect(page.locator(".cm-heading-number").nth(2)).toHaveText("•");
  await expect(page.locator(".cm-heading-number").nth(3)).toHaveText("二、");
  await expect(page.locator(".cm-heading-7")).toContainText("深层标题");

  // Adding a chapter before the first one must immediately renumber all later headings.
  await page.locator(".incremental-editor > div").first().evaluate((mount: HTMLDivElement & { editorView?: any }) => {
    mount.editorView?.dispatch({ changes: { from: 0, insert: "# 新章节\n\n" } });
  });
  await expect(page.locator(".cm-heading-number").nth(0)).toHaveText("一、");
  await expect(page.locator(".cm-heading-number").nth(1)).toHaveText("二、");
  await expect(page.locator(".cm-heading-number").nth(2)).toHaveText("2.1");
  await expect(page.locator(".cm-heading-number").nth(4)).toHaveText("三、");

  await expect(page.locator(".tiptap")).toContainText("| 苹果 | 2 |");

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByTitle("复制为 Markdown").click();
  const markdown = await page.evaluate(() => navigator.clipboard.readText());
  expect(markdown).toContain("####### 深层标题");
  expect(markdown).toContain("| 名称");
  expect(markdown).toContain("| 苹果");

  await expect(page.getByTitle("标题 4")).toBeVisible();
  await expect(page.getByTitle("标题 5")).toHaveCount(0);
  await expect(page.getByTitle("标题 6")).toHaveCount(0);
  await expect(page.getByTitle("标题 7")).toHaveCount(0);

  await page.getByTitle("显示悬浮目录").click();
  const tableOfContents = page.getByRole("navigation", { name: "文档目录" });
  await expect(tableOfContents).toBeVisible();
  await expect(tableOfContents.getByRole("button", { name: /2\.1 范围/ })).toBeVisible();
  await tableOfContents.getByRole("button", { name: "折叠第一章" }).click();
  await expect(tableOfContents.getByRole("button", { name: /2\.1 范围/ })).toBeHidden();
  await tableOfContents.getByRole("button", { name: "展开第一章" }).click();
  await expect(tableOfContents.getByRole("button", { name: /2\.1 范围/ })).toBeVisible();

  await tableOfContents.getByRole("button", { name: /三、 第二章/ }).click();
  await expect(page.locator(".cm-content")).toContainText("第二章");

  await page.reload();
  await noteItem(page, "第一章").click();
  await expect(page.getByRole("navigation", { name: "文档目录" })).toBeVisible();
  await page.getByTitle("隐藏悬浮目录").click();
  await expect(page.getByRole("navigation", { name: "文档目录" })).toHaveCount(0);
});

test("hides Markdown punctuation while preserving canonical source", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  const source = [
    "## Qwen3-32B模型的选型依据",
    "",
    "6. **复杂临床信息综合能力。** 正文包含 *斜体*、~~删除内容~~ 与 [链接](https://example.com)。",
  ].join("\n");
  await fileChooser.setFiles({
    name: "hidden-markers.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(source, "utf-8"),
  });

  await expect(page.locator(".cm-heading-number").first()).toHaveText("1.1");
  const rendered = await page.locator(".cm-content").innerText();
  expect(rendered).not.toContain("##");
  expect(rendered).not.toContain("**");
  expect(rendered).not.toContain("~~");
  expect(rendered).not.toContain("](https://example.com)");
  expect(rendered).toContain("复杂临床信息综合能力。");
  expect(rendered).toContain("链接");

  const stored = await page.locator(".incremental-editor > div").first().evaluate((mount: HTMLDivElement & { editorView?: any }) =>
    mount.editorView?.state.doc.toString());
  expect(stored).toBe(source);
});

test("uses local deep-heading numbers and folds each heading section", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  await fileChooser.setFiles({
    name: "foldable-outline.md",
    mimeType: "text/markdown",
    buffer: Buffer.from([
      "# 第一章",
      "一级正文",
      "## 二级标题",
      "二级正文",
      "#### 四级标题",
      "四级正文",
      "##### 五级标题",
      "五级正文",
      "###### 六级标题",
      "六级正文",
      "####### 七级标题",
      "七级正文",
      "# 第二章",
      "第二章正文",
    ].join("\n"), "utf-8"),
  });

  const editor = page.locator(".tiptap");
  await expect(page.locator(".cm-heading-number").nth(1)).toHaveText("1.1");
  await expect(page.locator(".cm-heading-number").nth(2)).toHaveText("1.1.1.1");
  await expect(page.locator(".cm-heading-number").nth(3)).toHaveText("(1)");
  await expect(page.locator(".cm-heading-number").nth(4)).toHaveText("a.");
  await expect(page.locator(".cm-heading-number").nth(5)).toHaveText("•");

  const titlePresentation = await page.evaluate(() => {
    const headings = Array.from(document.querySelectorAll<HTMLElement>(".cm-heading-1"));
    return headings.map((heading) => ({
      cardTitle: heading.classList.contains("cm-card-title-line"),
      borderWidth: getComputedStyle(heading, "::after").borderBottomWidth,
      numberVisible: heading.querySelector<HTMLElement>(".cm-heading-number")!.getBoundingClientRect().width > 0,
    }));
  });
  expect(titlePresentation[0]).toEqual({ cardTitle: true, borderWidth: "1px", numberVisible: false });
  expect(titlePresentation[1]).toEqual({ cardTitle: false, borderWidth: "0px", numberVisible: true });

  for (const selector of [".cm-heading-1:not(.cm-card-title-line)", ".cm-heading-2", ".cm-heading-4", ".cm-heading-7"]) {
    const centers = await page.locator(selector).first().evaluate((heading) => {
      const headingRect = heading.getBoundingClientRect();
      const style = getComputedStyle(heading);
      const numberRect = heading.querySelector(".cm-heading-number-toggle")!.getBoundingClientRect();
      return {
        firstLine: headingRect.top + Number.parseFloat(style.paddingTop) + Number.parseFloat(style.lineHeight) / 2,
        number: numberRect.top + numberRect.height / 2,
      };
    });
    expect(Math.abs(centers.firstLine - centers.number)).toBeLessThan(1);
  }

  const bodyLeft = await editor.getByText("五级正文", { exact: true }).evaluate((element) => element.getBoundingClientRect().left);
  for (const selector of [".cm-heading-5", ".cm-heading-6", ".cm-heading-7"]) {
    const headingLeft = await page.locator(selector).evaluate((element) => element.getBoundingClientRect().left);
    expect(headingLeft).toBe(bodyLeft);
  }

  // A hanging number must not move or cover the heading text.
  const longNumberLayout = await page.locator(".cm-heading-4").evaluate((heading) => {
    const number = heading.querySelector<HTMLButtonElement>(".cm-heading-number-toggle")!;
    const numberRect = number.getBoundingClientRect();
    const headingRect = heading.getBoundingClientRect();
    const editorRect = heading.closest(".incremental-editor")!.getBoundingClientRect();
    return {
      editorLeft: editorRect.left,
      numberLeft: numberRect.left,
      numberRight: numberRect.right,
      headingLeft: headingRect.left,
    };
  });
  expect(longNumberLayout.numberLeft).toBeGreaterThanOrEqual(longNumberLayout.editorLeft);
  expect(longNumberLayout.numberRight).toBeLessThan(longNumberLayout.headingLeft);

  const levelFiveHeading = page.locator(".cm-heading-5");
  const levelFiveNumber = levelFiveHeading.locator(".cm-heading-number-toggle");
  await expect(levelFiveNumber).toHaveCSS("min-width", "24px");
  await expect(levelFiveNumber).toHaveCSS("min-height", "24px");
  await levelFiveNumber.hover();
  await expect(levelFiveNumber).toHaveCSS("background-color", "rgb(241, 245, 249)");
  const headingTopBeforeFold = await levelFiveHeading.evaluate((element) => element.getBoundingClientRect().top);
  await levelFiveNumber.click();
  await expect(editor.getByText("五级正文", { exact: true })).toBeHidden();
  await expect(editor.getByText("六级标题", { exact: true })).toBeHidden();
  await expect(levelFiveHeading).toBeVisible();
  await expect(levelFiveNumber).toHaveAttribute("aria-label", "展开五级标题");
  await expect(levelFiveNumber).toHaveAttribute("aria-expanded", "false");
  await expect(levelFiveNumber).toHaveCSS("background-color", "rgb(239, 246, 255)");
  const headingTopAfterFold = await levelFiveHeading.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(headingTopAfterFold - headingTopBeforeFold)).toBeLessThan(2);
  const selectedLineAfterFold = await page.locator(".incremental-editor > div").first().evaluate((mount: HTMLDivElement & { editorView?: any }) => {
    const view = mount.editorView;
    return view?.state.doc.lineAt(view.state.selection.main.head).text;
  });
  expect(selectedLineAfterFold).toBe("##### 五级标题");
  await expect(editor).toContainText("第二章");
  await levelFiveNumber.click();
  await expect(editor.getByText("五级正文", { exact: true })).toBeVisible();

  await page.locator(".cm-heading-7 .cm-heading-number-toggle").click();
  await expect(editor.getByText("七级正文", { exact: true })).toBeHidden();
  await expect(editor).toContainText("第二章");
  await page.locator(".cm-heading-7 .cm-heading-number-toggle").click();
  await expect(editor.getByText("七级正文", { exact: true })).toBeVisible();

  await page.getByTitle("切换到阅读视图").click();
  const preview = page.getByTestId("markdown-preview");
  await expect(page.locator(".cm-heading-toggle, .markdown-preview-fold")).toHaveCount(0);
  await expect(preview.locator(".markdown-preview-card-title")).toHaveCount(1);
  await expect(preview.locator(".markdown-preview-card-title h1")).toHaveText("第一章");
  await expect(preview.locator(".markdown-preview-heading-1").nth(1)).toHaveCSS("border-bottom-width", "0px");
  await expect(preview.locator(".markdown-preview-heading-5")).toContainText("(1)五级标题");
  await expect(preview.locator(".markdown-preview-heading-7 h6")).toHaveCSS("font-size", "16px");
  await preview.getByRole("button", { name: "折叠五级标题" }).click();
  await expect(preview.getByText("五级正文", { exact: true })).toHaveCount(0);
  await expect(preview.getByText("六级标题", { exact: true })).toHaveCount(0);
  await preview.getByRole("button", { name: "展开五级标题" }).click();
  await expect(preview.getByText("五级正文", { exact: true })).toBeVisible();
});

test("sizes the symmetric heading gutter from the widest document number", async ({ page }) => {
  await page.getByTitle("新建便签 (Ctrl+N)").click();
  const source: string[] = [];
  for (let index = 1; index <= 10; index += 1) source.push(`# 章 ${index}`);
  for (let index = 1; index <= 10; index += 1) source.push(`## 二级 ${index}`);
  for (let index = 1; index <= 10; index += 1) source.push(`### 三级 ${index}`);
  for (let index = 1; index <= 10; index += 1) source.push(`#### 四级 ${index}`);

  const chooser = page.waitForEvent("filechooser");
  await page.getByTitle("导入 Markdown").click();
  const fileChooser = await chooser;
  await fileChooser.setFiles({
    name: "two-digit-outline.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(source.join("\n"), "utf-8"),
  });

  await page.locator(".incremental-editor > div").first().evaluate((mount: HTMLDivElement & { editorView?: any }) => {
    const view = mount.editorView;
    const target = "#### 四级 10";
    for (let lineNumber = 1; lineNumber <= view.state.doc.lines; lineNumber += 1) {
      const line = view.state.doc.line(lineNumber);
      if (line.text !== target) continue;
      view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
      break;
    }
  });

  const targetHeading = page.locator(".cm-heading-4").filter({ hasText: "四级 10" });
  const targetNumber = targetHeading.locator(".cm-heading-number-toggle");
  await expect(targetNumber).toHaveText("10.10.10.10");
  const sourceLayout = await targetHeading.evaluate((heading) => {
    const numberRect = heading.querySelector(".cm-heading-number-toggle")!.getBoundingClientRect();
    const headingRect = heading.getBoundingClientRect();
    const editor = heading.closest<HTMLElement>(".cm-editor")!;
    const contentStyle = getComputedStyle(heading.closest(".cm-content")!);
    return {
      editorLeft: editor.getBoundingClientRect().left,
      numberLeft: numberRect.left,
      numberRight: numberRect.right,
      headingLeft: headingRect.left,
      paddingLeft: Number.parseFloat(contentStyle.paddingLeft),
      paddingRight: Number.parseFloat(contentStyle.paddingRight),
      gutter: Number.parseFloat(getComputedStyle(editor).getPropertyValue("--md-heading-gutter")),
      numberWidth: numberRect.width,
    };
  });
  expect(sourceLayout.numberLeft).toBeGreaterThanOrEqual(sourceLayout.editorLeft);
  expect(sourceLayout.numberLeft - sourceLayout.editorLeft).toBeGreaterThanOrEqual(15);
  expect(sourceLayout.numberRight).toBeLessThan(sourceLayout.headingLeft);
  expect(Math.abs(sourceLayout.paddingLeft - sourceLayout.paddingRight)).toBeLessThan(0.1);
  expect(sourceLayout.gutter).toBeGreaterThanOrEqual(sourceLayout.numberWidth + 21);

  await page.getByTitle("切换到阅读视图").click();
  const previewPadding = await page.locator(".markdown-preview").evaluate((preview) => {
    const style = getComputedStyle(preview);
    return {
      left: Number.parseFloat(style.paddingLeft),
      right: Number.parseFloat(style.paddingRight),
    };
  });
  expect(Math.abs(previewPadding.left - previewPadding.right)).toBeLessThan(0.1);
  expect(Math.abs(previewPadding.left - sourceLayout.paddingLeft)).toBeLessThan(0.1);
});

test("captures, searches, pins, copies, and deletes clipboard history", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("quicknote-e2e-system-clipboard", "https://example.com/shared"));
  await page.getByRole("button", { name: "剪贴板" }).click();
  await page.getByRole("button", { name: "读取当前剪贴板" }).click();

  await expect(page.getByText("https://example.com/shared").last()).toBeVisible();
  await expect(page.getByText("链接", { exact: true }).last()).toBeVisible();
  await page.getByPlaceholder("搜索剪贴板历史").fill("example.com");
  await expect(page.getByText("https://example.com/shared").last()).toBeVisible();

  await page.getByTitle("固定").click();
  await expect(page.getByTitle("取消固定")).toBeVisible();
  await page.getByTitle("复制到剪贴板").click();
  await expect(page.getByText("已复制")).toBeVisible();

  await page.getByTitle("删除").click();
  await expect(page.getByText("暂无剪贴板记录")).toBeVisible();
});

test("pages clipboard history without loading the full collection", async ({ page }) => {
  await page.evaluate(() => {
    const items = Array.from({ length: 55 }, (_, index) => {
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, 55 - index)).toISOString();
      return {
        id: `clipboard-page-${index}`,
        kind: "text",
        content: `分页剪贴板 ${index}`,
        preview: `分页剪贴板 ${index}`,
        source_device: "e2e-device",
        created_at: timestamp,
        updated_at: timestamp,
        last_copied_at: timestamp,
        capture_count: 1,
        is_pinned: false,
        is_deleted: false,
      };
    });
    localStorage.setItem("quicknote-e2e-clipboard-db", JSON.stringify(items));
  });
  await page.reload();
  await page.getByRole("button", { name: "剪贴板" }).click();

  await expect(page.locator(".clipboard-card")).toHaveCount(50);
  await expect(page.getByText("分页剪贴板 54", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "加载更多" }).click();
  await expect(page.locator(".clipboard-card")).toHaveCount(55);
  await expect(page.locator(".clipboard-card").getByText("分页剪贴板 54", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "加载更多" })).toHaveCount(0);
});

test("hydrates local clipboard images without loading remote trackers", async ({ page }) => {
  await page.evaluate(() => {
    const timestamp = new Date().toISOString();
    localStorage.setItem("quicknote-e2e-clipboard-db", JSON.stringify([{
      id: "rich-image-item",
      kind: "rich",
      content: '<p>图文混排</p><img src="attachment://local-image" alt="本地图片"><img src="https://tracker.invalid/pixel.png" alt="远程图片">',
      preview: "图文混排",
      source_device: "e2e-device",
      created_at: timestamp,
      updated_at: timestamp,
      last_copied_at: timestamp,
      capture_count: 1,
      is_pinned: false,
      is_deleted: false,
    }]));
  });
  await page.reload();
  await page.getByRole("button", { name: "剪贴板" }).click();

  const localImage = page.locator('.clipboard-card img[alt="本地图片"]');
  const remoteImage = page.locator('.clipboard-card img[alt="远程图片"]');
  await expect(localImage).toHaveAttribute("src", /asset:\/\/localhost/);
  await expect(remoteImage).not.toHaveAttribute("src", /.+/);
});

test("renders formatted text in a compact masonry layout", async ({ page }) => {
  await page.setViewportSize({ width: 1_000, height: 900 });
  await page.evaluate(() => {
    const recent = new Date().toISOString();
    const older = new Date(Date.now() - 1_000).toISOString();
    const oldest = new Date(Date.now() - 2_000).toISOString();
    const item = (id: string, content: string, timestamp: string) => ({
      id,
      kind: "rich",
      content,
      preview: content,
      source_device: "e2e-device",
      created_at: timestamp,
      updated_at: timestamp,
      last_copied_at: timestamp,
      capture_count: 1,
      is_pinned: false,
      is_deleted: false,
    });
    localStorage.setItem("quicknote-e2e-clipboard-db", JSON.stringify([
      item(
        "long-formatted",
        `<pre>${Array.from({ length: 18 }, (_, index) => `格式代码行 ${index + 1}`).join("\n")}</pre>`,
        recent,
      ),
      item(
        "short-formatted",
        '<p style="background-color: rgb(254, 226, 226)"><span style="font-weight: bold; color: rgb(255, 0, 0); position: fixed">短富文本</span></p>',
        older,
      ),
      item("following-formatted", "<p>后续瀑布流卡片</p>", oldest),
    ]));
  });
  await page.reload();
  await page.getByRole("button", { name: "剪贴板" }).click();

  const shortCard = page.locator(".clipboard-card").filter({ hasText: "短富文本" });
  const longCard = page.locator(".clipboard-card").filter({ hasText: "格式代码行 18" });
  const followingCard = page.locator(".clipboard-card").filter({ hasText: "后续瀑布流卡片" });
  await expect(shortCard.getByText("富文本", { exact: true })).toBeVisible();
  await expect(longCard.getByText("富文本", { exact: true })).toBeVisible();
  const formattedSpan = shortCard.locator("span").filter({ hasText: "短富文本" }).last();
  const coloredBlock = shortCard.locator('p[style*="background-color"]');
  await expect(formattedSpan).toHaveCSS("font-weight", "700");
  await expect(formattedSpan).toHaveCSS("color", "rgb(255, 0, 0)");
  await expect(formattedSpan).not.toHaveCSS("position", "fixed");
  await expect(coloredBlock).toHaveCSS("padding-left", "10px");
  const [shortHeight, longHeight] = await Promise.all([
    shortCard.evaluate((element) => element.getBoundingClientRect().height),
    longCard.evaluate((element) => element.getBoundingClientRect().height),
  ]);
  expect(shortHeight).toBeLessThan(longHeight - 40);
  await expect.poll(async () => {
    const [shortBox, longBox, followingBox] = await Promise.all([
      shortCard.boundingBox(),
      longCard.boundingBox(),
      followingCard.boundingBox(),
    ]);
    return Boolean(
      shortBox && longBox && followingBox
      && Math.abs(shortBox.x - followingBox.x) < 2
      && followingBox.y >= shortBox.y + shortBox.height
      && followingBox.y < longBox.y + longBox.height,
    );
  }).toBe(true);
});

test("returns quickly to the top of notes and clipboard history", async ({ page }) => {
  await page.setViewportSize({ width: 1_000, height: 700 });
  await page.evaluate(() => {
    const now = new Date().toISOString();
    localStorage.setItem("quicknote-e2e-db", JSON.stringify([{
      id: "long-note",
      title: "长便签",
      content: Array.from({ length: 80 }, (_, index) => `<p>便签内容第 ${index + 1} 行</p>`).join(""),
      is_pinned: false,
      created_at: now,
      updated_at: now,
      version: 1,
      is_deleted: false,
      tags: [],
    }]));
    localStorage.setItem("quicknote-e2e-clipboard-db", JSON.stringify(
      Array.from({ length: 40 }, (_, index) => ({
        id: `scroll-clipboard-${index}`,
        kind: "text",
        content: `用于滚动测试的剪贴板内容 ${index + 1}`,
        preview: `用于滚动测试的剪贴板内容 ${index + 1}`,
        source_device: "e2e-device",
        created_at: now,
        updated_at: now,
        last_copied_at: new Date(Date.now() - index * 1_000).toISOString(),
        capture_count: 1,
        is_pinned: false,
        is_deleted: false,
      })),
    ));
  });
  await page.reload();
  await noteItem(page, "长便签").click();

  const noteScroller = page.locator(".cm-scroller");
  const topButton = page.getByRole("button", { name: "返回顶部" });
  await expect(noteScroller).toBeVisible();
  await expect(topButton).toHaveCount(0);
  await noteScroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: "auto" }));
  await expect(topButton).toBeVisible();
  await topButton.click();
  await expect.poll(() => noteScroller.evaluate((element) => element.scrollTop)).toBeLessThanOrEqual(1);

  await page.getByRole("button", { name: "剪贴板" }).click();
  const clipboardScroller = page.locator(".clipboard-panel__body");
  await expect(clipboardScroller).toBeVisible();
  await expect(topButton).toHaveCount(0);
  await clipboardScroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: "auto" }));
  await expect(topButton).toBeVisible();
  await topButton.click();
  await expect.poll(() => clipboardScroller.evaluate((element) => element.scrollTop)).toBeLessThanOrEqual(1);
});

test("provides mobile navigation and manual clipboard capture", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("navigation")).toBeVisible();
  await page.evaluate(() => localStorage.setItem("quicknote-e2e-system-clipboard", "移动端剪贴板"));
  await page.getByRole("navigation").getByRole("button", { name: "剪贴板" }).click();
  await page.getByRole("button", { name: "读取当前剪贴板" }).click();
  await expect(page.getByText("移动端剪贴板").last()).toBeVisible();

  await page.getByRole("navigation").getByRole("button", { name: "便签" }).click();
  await expect(page.getByRole("button", { name: "新建", exact: true })).toBeVisible();
  await expect(page.locator("select")).toBeVisible();
});

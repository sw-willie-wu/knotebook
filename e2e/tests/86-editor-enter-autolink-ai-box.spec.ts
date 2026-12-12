import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { ADMIN, adminNav, chooseSelectOption, clickEndOfParagraph, createNote, editorLocator, loginAs, openSiteAdmin, reEscape, waitForEditorSelection } from "./helpers.js";

/**
 * In the real app (collab editor, all knotebook extensions): Enter with a whole block selected, autolink on content applied from
 * Yjs and the undo stack, and the selection AI box for a row taller than the window. Content is pasted as markdown (as in
 * 34-columns); PM and Yjs state are read from the contenteditable's tiptap editor. The AI provider tests must run before the AI tests
 * that follow them: each makes its provider the default model.
 */

test.describe.configure({ mode: "serial" });

const RUN = Date.now();
const PROVIDER_NAME = `E2E Enter Box Provider ${RUN}`;

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
});

function columnsMarkdown(cols: string[]): string {
  return [
    '<div data-kb-columns style="display:flex;gap:16px">',
    ...cols.flatMap((c) => ['<div data-kb-column style="flex:1">', "", c, "", "</div>"]),
    "</div>",
  ].join("\n");
}

async function pasteMarkdown(page: Page, markdown: string): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await editorLocator(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
  await page.evaluate((text) => navigator.clipboard.writeText(text), markdown);
  await page.keyboard.press("ControlOrMeta+v");
}

async function docShape(page: Page): Promise<string> {
  return editorLocator(page).evaluate((el) => {
    type PmNode = { type: { name: string }; childCount: number; child(i: number): PmNode; firstChild: PmNode | null; textContent: string };
    const view = (el as Element & { editor?: { view?: { state: { doc: PmNode } } } }).editor!.view!;
    const kids = (n: PmNode): PmNode[] => Array.from({ length: n.childCount }, (_, i) => n.child(i));
    const shapeOf = (n: PmNode): string => {
      if (n.type.name === "columnList") return `ROW[${kids(n).map(shapeOf).join(" | ")}]`;
      if (n.type.name === "column") return `COL(${kids(n).map(shapeOf).join(",")})`;
      const content = n.firstChild!;
      const text = content.textContent;
      return `${content.type.name}${text ? `:${text}` : ""}`;
    };
    return kids(view.state.doc.firstChild!).map(shapeOf).join("  ");
  });
}

async function selectionKind(page: Page): Promise<string> {
  return editorLocator(page).evaluate((el) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- page-side probe over PM internals
    const s = (el as any).editor.view.state.selection;
    return `${s.toJSON().type}:${s.node?.type.name ?? "-"}`;
  });
}

/** The caret's block text and offset in PM's own selection (the DOM caret can move before PM reads it). */
async function caret(page: Page): Promise<{ text: string; offset: number }> {
  return editorLocator(page).evaluate((el) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- page-side probe over PM internals
    const { $head } = (el as any).editor.view.state.selection;
    return { text: $head.parent.textContent, offset: $head.parentOffset };
  });
}

/** PM vs Yjs view of the note: whether each side has a link mark, undo/redo stack sizes, and the block texts with links in <>. */
async function probe(page: Page): Promise<{ pmLink: boolean; yLink: boolean; undo: number; redo: number; texts: string[] }> {
  return editorLocator(page).evaluate((el) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- page-side probe over PM internals
    const view = (el as any).editor.view;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const plugin = (name: string) => view.state.plugins.find((p: any) => p.key === name);
    const ySync = plugin("y-sync$")?.getState(view.state);
    const um = plugin("y-undo$")?.getState(view.state)?.undoManager;
    let pmLink = false;
    const texts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    view.state.doc.descendants((n: any) => {
      if (n.isTextblock) {
        let s = "";
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        n.forEach((c: any) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const linked = c.marks.some((m: any) => m.type.name === "link");
          if (linked) pmLink = true;
          s += linked ? `<${c.text}>` : (c.text ?? "");
        });
        texts.push(s);
        return false;
      }
      return true;
    });
    return { pmLink, yLink: String(ySync?.type?.toString() ?? "").includes("<link"), undo: um?.undoStack.length ?? -1, redo: um?.redoStack.length ?? -1, texts };
  });
}

function inlineOf(page: Page, text: string): Locator {
  return editorLocator(page)
    .locator(".bn-block-outer")
    .filter({ has: page.locator(".bn-inline-content", { hasText: new RegExp(`^${reEscape(text)}$`) }) })
    .last()
    .locator(".bn-inline-content")
    .first();
}

test("Enter with a whole block selected in a column adds a paragraph after it in that column", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E enter column ${RUN}`);
  await pasteMarkdown(page, ["x", "", columnsMarkdown(["a", "b"]), "", "z", ""].join("\n"));
  await expect.poll(() => docShape(page)).toBe("paragraph:x  ROW[COL(paragraph:a) | COL(paragraph:b)]  paragraph:z");

  // Ctrl+click is ProseMirror's select-node gesture: the first selects the paragraph content, the second its block.
  await inlineOf(page, "a").click({ modifiers: ["Control"] });
  await expect.poll(() => selectionKind(page)).toBe("node:paragraph");
  await inlineOf(page, "a").click({ modifiers: ["Control"] });
  await expect.poll(() => selectionKind(page)).toBe("node:blockContainer");
  await page.keyboard.press("Enter");
  await expect.poll(() => docShape(page)).toBe("paragraph:x  ROW[COL(paragraph:a,paragraph) | COL(paragraph:b)]  paragraph:z");
  await page.keyboard.type("c");
  await expect.poll(() => docShape(page)).toBe("paragraph:x  ROW[COL(paragraph:a,paragraph:c) | COL(paragraph:b)]  paragraph:z");
});

test("Enter with a whole top-level block selected adds a paragraph after it, without a page error", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E enter top ${RUN}`);
  await pasteMarkdown(page, ["x", "", "y", "", "z", ""].join("\n"));
  await expect.poll(() => docShape(page)).toBe("paragraph:x  paragraph:y  paragraph:z");
  await inlineOf(page, "y").click({ modifiers: ["Control"] });
  await inlineOf(page, "y").click({ modifiers: ["Control"] });
  await expect.poll(() => selectionKind(page)).toBe("node:blockContainer");
  await page.keyboard.press("Enter");
  await expect.poll(() => docShape(page)).toBe("paragraph:x  paragraph:y  paragraph  paragraph:z");
  expect(errors).toEqual([]);
});

/** A note whose first block ends with a bare URL, typed last so it is never followed by whitespace or Enter (either would autolink it), then reloaded. */
async function urlNote(page: Page, label: string): Promise<void> {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E autolink ${label} ${RUN}`);
  const editor = editorLocator(page);
  await editor.click();
  await editor.pressSequentially("a");
  await waitForEditorSelection(page);
  await page.keyboard.press("Enter");
  await editor.pressSequentially("second");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a", "second"]);
  await clickEndOfParagraph(page, inlineOf(page, "a"));
  await expect.poll(() => caret(page)).toEqual({ text: "a", offset: 1 });
  await editor.pressSequentially(" https://example.com");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "second"]);
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: /^Connected/ })).toBeVisible({ timeout: 15_000 });
  await editorLocator(page).waitFor();
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "second"]);
}

test("a note whose first block ends with a URL: loading and clicking it write nothing; undo and redo of typing work", async ({ page }) => {
  await urlNote(page, "click-pause-type");
  expect(await probe(page)).toMatchObject({ pmLink: false, yLink: false, undo: 0 });
  await clickEndOfParagraph(page, inlineOf(page, "second"));
  // Longer than the UndoManager's 500ms capture window, so the typing below is an undo step of its own.
  await page.waitForTimeout(900);
  expect(await probe(page)).toMatchObject({ pmLink: false, yLink: false, undo: 0 });
  await page.keyboard.type("X");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "secondX"]);
  await page.waitForTimeout(900);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "second"]);
  expect(await probe(page)).toMatchObject({ undo: 0, redo: 1 });
  await clickEndOfParagraph(page, inlineOf(page, "second"));
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "secondX"]);
  expect(await probe(page)).toMatchObject({ pmLink: false, yLink: false });
});

test("a note whose first block ends with a URL: click and type at once, one Ctrl+Z undoes the typing, redo brings it back", async ({ page }) => {
  await urlNote(page, "click-type");
  await clickEndOfParagraph(page, inlineOf(page, "second"));
  await page.keyboard.type("X");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "secondX"]);
  await page.waitForTimeout(900);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "second"]);
  expect(await probe(page)).toMatchObject({ undo: 0, redo: 1 });
  await clickEndOfParagraph(page, inlineOf(page, "second"));
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["a https://example.com", "secondX"]);
});

test("typing a URL followed by a space still makes a link, and undo and redo keep it", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E autolink typed ${RUN}`);
  const editor = editorLocator(page);
  await editor.click();
  await editor.pressSequentially("see https://example.org ");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["see <https://example.org> "]);
  await expect.poll(async () => (await probe(page)).yLink).toBe(true);
  await page.keyboard.type("more");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["see <https://example.org> more"]);

  // How the keystrokes group into undo steps depends on their timing, so walk the whole stack each way and check every state:
  // once the space after the address is there, the address is a link.
  const unlinked = (texts: string[]) => texts.some((t) => t.includes("https://example.org ") && !t.includes("<https://example.org> "));
  const undoStates = await walkStack(page, "undo");
  expect(undoStates.filter(unlinked)).toEqual([]);
  expect((await probe(page)).texts).toEqual([""]);
  const redoStates = await walkStack(page, "redo");
  expect(redoStates.filter(unlinked)).toEqual([]);
  expect(await probe(page)).toMatchObject({ texts: ["see <https://example.org> more"], yLink: true });
  // Redo with nothing to redo: the marker typed after it shows the key was handled, and that it took nothing back.
  await clickEndOfParagraph(page, inlineOf(page, "see https://example.org more"));
  expect(await probe(page)).toMatchObject({ redo: 0 });
  await page.keyboard.press("Control+Shift+z");
  await page.keyboard.type("!");
  await expect.poll(async () => (await probe(page)).texts).toEqual(["see <https://example.org> more!"]);
  expect(await probe(page)).toMatchObject({ pmLink: true, yLink: true });
});

async function walkStack(page: Page, stack: "undo" | "redo"): Promise<string[][]> {
  const states: string[][] = [];
  for (let size = (await probe(page))[stack]; size > 0; size -= 1) {
    await page.keyboard.press(stack === "undo" ? "Control+z" : "Control+Shift+z");
    await expect.poll(async () => (await probe(page))[stack]).toBe(size - 1);
    states.push((await probe(page)).texts);
  }
  return states;
}

async function createDefaultModel(browser: Browser, providerName: string, baseUrl: string, modelId: string): Promise<void> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await openSiteAdmin(page);
    await adminNav(page, "AI agents");
    await page.getByRole("button", { name: "Add provider", exact: true }).click();
    const providerDialog = page.getByRole("dialog", { name: "Add provider" });
    await providerDialog.locator("#ai-provider-name").fill(providerName);
    await chooseSelectOption(page, providerDialog.locator("#ai-provider-type"), "OpenAI-compatible");
    await providerDialog.locator("#ai-provider-base-url").fill(baseUrl);
    await providerDialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(providerDialog).not.toBeVisible();
    await page.getByRole("row", { name: `${providerName} details`, exact: true }).getByRole("button", { name: "Add model", exact: true }).click();
    const modelDialog = page.getByRole("dialog", { name: "Add model" });
    await modelDialog.getByLabel("Model ID", { exact: true }).fill(modelId);
    await modelDialog.getByLabel("Display name", { exact: true }).fill(`${providerName} model`);
    await modelDialog.getByLabel("Default model", { exact: true }).check();
    await modelDialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(modelDialog).not.toBeVisible();
  } finally {
    await context.close();
  }
}

async function selectAcross(page: Page, fromText: string, toText: string): Promise<void> {
  await editorLocator(page).evaluate(
    (el, [from, to]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- page-side PM access
      const view = (el as any).editor.view;
      const at = (text: string) => {
        let pos = -1;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        view.state.doc.descendants((n: any, p: number) => {
          if (n.isText && n.text === text) pos = p;
          return pos < 0;
        });
        return pos;
      };
      const Sel = view.state.selection.constructor;
      view.dispatch(view.state.tr.setSelection(Sel.create(view.state.doc, at(from!) + 1, at(to!) + 1)));
    },
    [fromText, toText],
  );
}

test("create AI provider", async ({ browser }) => {
  await createDefaultModel(browser, PROVIDER_NAME, "http://ai-stub:9500/fast", "e2e-enter-box-model");
});

test("AI box for a selection from inside a row taller than the window to below it stays inside the scroll area, readable", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E tall row ${RUN}`);
  const lines = Array.from({ length: 50 }, (_, i) => `Tall row line ${i}`);
  await pasteMarkdown(page, ["x", "", columnsMarkdown([lines.join("\n\n"), "short"]), "", "z", ""].join("\n"));
  await expect.poll(() => docShape(page)).toContain("paragraph:Tall row line 49");

  // From the middle of column 1 to inside z: crosses out of the row, so the box works on the whole row.
  await inlineOf(page, "Tall row line 25").click();
  await waitForEditorSelection(page);
  await editorLocator(page).evaluate((el) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- page-side PM access
    const view = (el as any).editor.view;
    const at = (text: string) => {
      let pos = -1;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      view.state.doc.descendants((n: any, p: number) => {
        if (n.isText && n.text === text) pos = p;
        return pos < 0;
      });
      return pos;
    };
    const Sel = view.state.selection.constructor;
    view.dispatch(view.state.tr.setSelection(Sel.create(view.state.doc, at("Tall row line 25") + 2, at("z") + 1)));
  });
  await inlineOf(page, "Tall row line 25").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.getByRole("button", { name: "AI", exact: true }).click();
  const box = page.getByTestId("selection-ai-box");
  await expect(box).toBeVisible();
  const area = await page.evaluate(() => {
    const r = document.querySelector('[data-testid="note-editor"]')!.closest(".overflow-y-auto")!.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  });
  const row = (await editorLocator(page).locator('[data-node-type="columnList"]').boundingBox())!;
  // Precondition: neither edge of the row is in the scroll area.
  expect(row.y).toBeLessThan(area.top);
  expect(row.y + row.height).toBeGreaterThan(area.bottom);
  await expect.poll(async () => (await box.boundingBox())!.y).toBeGreaterThanOrEqual(area.top);
  const b = (await box.boundingBox())!;
  expect(b.y + b.height).toBeLessThanOrEqual(area.bottom);
  // Not squashed: the input and the action buttons fit without scrolling inside the box.
  expect(await box.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  await expect(box.getByRole("textbox", { name: "Instruction for the selected text" })).toBeVisible();
});

test("create AI provider that leaves the row markup out", async ({ browser }) => {
  await createDefaultModel(browser, `E2E Flatten Provider ${RUN}`, "http://ai-stub:9500/flatten", "e2e-flatten-model");
});

test("an AI result without the row markup keeps the row and its column widths after Apply", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E keep columns ${RUN}`);
  const row = [
    '<div data-kb-columns style="display:flex;gap:16px">',
    '<div data-kb-column style="flex:1">',
    "",
    "Original a",
    "",
    "</div>",
    '<div data-kb-column style="flex:2">',
    "",
    "b",
    "",
    "</div>",
    "</div>",
  ].join("\n");
  await pasteMarkdown(page, ["x", "", row, "", "z", ""].join("\n"));
  await expect.poll(() => docShape(page)).toContain("ROW[COL(paragraph:Original a) | COL(paragraph:b)]  paragraph:z");

  await inlineOf(page, "Original a").click();
  await waitForEditorSelection(page);
  await selectAcross(page, "Original a", "b");
  await page.getByRole("button", { name: "AI", exact: true }).click();
  const box = page.getByTestId("selection-ai-box");
  await box.getByRole("button", { name: "Rewrite", exact: true }).click();
  await expect(page.getByTestId("selection-ai-preview")).toContainText("Rewritten a", { timeout: 15_000 });
  await expect(box.getByTestId("selection-ai-layout")).toHaveText("Side-by-side columns were restored from the original. Check them before applying.");
  const apply = box.getByRole("button", { name: "Apply", exact: true });
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect(box).toBeHidden();

  await expect.poll(() => docShape(page)).toContain("paragraph:x  ROW[COL(paragraph:Rewritten a) | COL(paragraph:b)]  paragraph:z");
  const widths = await editorLocator(page).evaluate((el) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- page-side PM access
    const doc = (el as any).editor.view.state.doc;
    const out: number[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    doc.descendants((n: any) => {
      if (n.type.name === "column") out.push(n.attrs.width);
      return true;
    });
    return out;
  });
  expect(widths).toEqual([1, 2]);
});

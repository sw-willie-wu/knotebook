import { test, expect } from "@playwright/test";
import { ADMIN, clickEndOfParagraph, createNote, editorLocator, loginAs, waitForEditorSelection } from "./helpers.js";

/**
 * Regression guard for issue #97 (Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y did nothing in collaborative mode). It needs e2e (unit
 * counterpart: `apps/web/src/collab/undo.test.tsx`): the defect triggers when the ProseMirror view is torn down and remounted
 * by `<BlockNoteView>`'s mount ref callback (depends on `editable`) at the moment `synced` arrives, which is real connection
 * timing; the original symptom was "unit tests green, Ctrl+Z does nothing in the browser, zero console errors".
 * All three shortcuts are bound to the same UndoManager, so pressing each shows which one is not wired.
 *
 * The #100 test deliberately undoes to empty and then redoes. Before the fix this failed deterministically (the sync plugin's
 * `view.update` writes the post-undo normalization back to the Y.Doc under the tracked origin `ySyncPluginKey`, so
 * `UndoManager` thinks the user edited again and clears the redoStack); after the fix (`guardEmptyDocNormalization` in
 * `collab/undo.ts`) it must stay green even after waiting past the race window, so the 1 second wait in it is part of the
 * test; do not remove it as a redundant sleep.
 */
test("collab note: Ctrl+Z undoes, Ctrl+Shift+Z and Ctrl+Y redo", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E undo ${Date.now()}`);

  const editor = editorLocator(page);
  // The two strings are chosen so the second is not a substring of the first, which `toContainText` needs to tell them apart:
  // after one undo the document is "alpha" (contains alpha, not beta); if undo failed it is still "alphabeta".
  await editor.click();
  await editor.pressSequentially("alpha");
  // Cross Yjs `UndoManager`'s `captureTimeout` (default 500ms) so the two inputs become **two** history entries; only then
  // can a later step undo one entry and leave the document at the non-empty "alpha".
  await page.waitForTimeout(900);
  await editor.pressSequentially("beta");
  await expect(editor).toContainText("alphabeta");

  await page.keyboard.press("Control+z");
  await expect(editor).not.toContainText("beta");
  // This is also the assertion that only one entry was undone: if the two inputs had merged into one, the document would
  // become empty and this goes red (instead of silently degrading to the flaky undo-to-empty shape).
  await expect(editor).toContainText("alpha");

  await page.keyboard.press("Control+Shift+z");
  await expect(editor).toContainText("alphabeta");

  await page.keyboard.press("Control+z");
  await expect(editor).not.toContainText("beta");

  await page.keyboard.press("Control+y");
  await expect(editor).toContainText("alphabeta");

  // Nothing left to redo: the shortcut must not fall through to undo.
  await page.keyboard.press("Control+Shift+z");
  await expect(editor).toContainText("alphabeta");
});

test("redo still works after undoing to an empty document (issue #100)", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E undo empty ${Date.now()}`);

  const editor = editorLocator(page);
  await editor.click();
  await editor.pressSequentially("gamma");
  await expect(editor).toContainText("gamma");

  // The initial normalization is rejected by the discriminator and not pushed on the stack, so typing is normally a single
  // entry: one undo empties the document and one redo restores everything. On a slow CI, if typing is split in two by
  // captureTimeout (500ms), a single press goes only halfway. Both directions use a converging loop (extra presses on an
  // empty/full stack are no-ops, so they are safe) and the assertions are unchanged: reach fully empty, get back to gamma.
  const undoToEmpty = async (key: string) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await page.keyboard.press(key);
      if (!(await editor.textContent())?.includes("g")) break;
    }
    await expect(editor).not.toContainText("g");
  };
  const redoUntilRestored = async (key: string) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await page.keyboard.press(key);
      if ((await editor.textContent())?.includes("gamma")) break;
      // In the split case a normalization race window recurs between two redos, for the same reason as the main wait below.
      await page.waitForTimeout(1000);
    }
    await expect(editor).toContainText("gamma");
  };

  await undoToEmpty("Control+z");

  // This 1s wait is part of the test: the normalization write-back happens about 12ms after undo (triggered by the next PM
  // transaction), and before the fix waiting longer always failed. Redoing after the race window shows the fix addresses the
  // mechanism, not luck.
  await page.waitForTimeout(1000);
  await redoUntilRestored("Control+Shift+z");

  await undoToEmpty("Control+z");
  await page.waitForTimeout(1000);
  // Ctrl+Y is exercised here
  await redoUntilRestored("Control+y");
});

/**
 * A ```math or ```mermaid fence, or `$$` (#338), typed quickly and completed with Enter or Space becomes a block of its own and opens its source editor.
 * Typed within Yjs `captureTimeout` (500ms), the typing and the conversion used to be one undo step, so one Ctrl+Z went straight back to an
 * empty paragraph and the typed fence was lost. The conversion must be a step of its own: the first Ctrl+Z gives back the paragraph with the
 * fence (without the space or Enter that triggered it), the second empties it, and redo replays both. Unit counterparts:
 * `apps/web/src/collab/math-fence.test.tsx`, `apps/web/src/collab/mermaid-fence.test.tsx`; this one runs the real keyboard and timing.
 * The fence and its trigger are typed without delay so they land well inside `captureTimeout`; typed slowly they would be separate steps
 * anyway and the test would no longer exercise the merge.
 */
const TYPED_FENCES = [
  { fence: "```math", block: "math", source: "LaTeX source" },
  { fence: "```mermaid", block: "mermaid", source: "Mermaid source" },
  { fence: "$$", block: "math", source: "LaTeX source" },
] as const;

for (const { fence, block, source } of TYPED_FENCES) {
  for (const trigger of ["Enter", "Space"] as const) {
    test(`typing ${fence} then ${trigger} quickly: Ctrl+Z gives the typed fence back, then empties it; redo brings the block back`, async ({ page }) => {
      await loginAs(page, ADMIN.email, ADMIN.password);
      await createNote(page, `E2E undo typed fence ${Date.now()}`);
      const editor = editorLocator(page);
      const blocks = editor.locator(`[data-content-type="${block}"]`);
      const paragraphs = editor.locator('[data-content-type="paragraph"]');

      await editor.click();
      await waitForEditorSelection(page);
      await editor.pressSequentially(fence);
      await page.keyboard.press(trigger);
      await expect(blocks).toHaveCount(1);
      const sourceBox = page.getByRole("textbox", { name: source });
      await expect(sourceBox).toBeFocused();
      // Esc closes the source editor and hands the caret back to the note, where the undo keys act.
      await page.keyboard.press("Escape");
      await expect(sourceBox).toHaveCount(0);
      await expect(editor).toBeFocused();

      await page.keyboard.press("Control+z");
      await expect(blocks).toHaveCount(0);
      await expect(paragraphs).toHaveCount(1);
      await expect(paragraphs.first()).toHaveText(fence);

      // The first undo above holds however fast the keys arrive; the typing itself is one step only if no pause over captureTimeout
      // (500 ms) fell inside pressSequentially. On a stalled runner it splits, so, as in the #100 test, undo until the paragraph is
      // empty and redo until the fence is back (extra presses on an empty or full stack are no-ops); the end states are unchanged.
      for (let attempt = 0; attempt < 4; attempt++) {
        await page.keyboard.press("Control+z");
        if ((await paragraphs.first().textContent()) === "") break;
      }
      await expect(paragraphs).toHaveCount(1);
      await expect(paragraphs.first()).toHaveText("");

      for (let attempt = 0; attempt < 4; attempt++) {
        await page.keyboard.press("Control+Shift+z");
        if ((await paragraphs.first().textContent()) === fence) break;
      }
      await expect(paragraphs.first()).toHaveText(fence);
      await expect(blocks).toHaveCount(0);

      await page.keyboard.press("Control+Shift+z");
      await expect(blocks).toHaveCount(1);
      await expect(editor).not.toContainText(fence);
    });
  }
}

// #689: a whole formula typed on one line becomes a drawn formula with no source editor to close, so it has its own test rather than a row in the table above.
test("typing $$x^2$$ then Enter quickly: Ctrl+Z gives the typed formula back with the caret at its end; redo draws it again", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E undo typed formula ${Date.now()}`);
  const editor = editorLocator(page);
  const formulas = editor.locator('[data-content-type="math"]');
  const paragraphs = editor.locator('[data-content-type="paragraph"]');

  await editor.click();
  await waitForEditorSelection(page);
  await editor.pressSequentially("$$x^2$$");
  await page.keyboard.press("Enter");
  await expect(formulas).toHaveCount(1);
  await expect(formulas.first()).toHaveAttribute("data-tex", "x^2");
  await expect(page.getByRole("textbox", { name: "LaTeX source" })).toHaveCount(0);
  await expect(editor).toBeFocused();

  await page.keyboard.press("Control+z");
  await expect(formulas).toHaveCount(0);
  await expect(paragraphs).toHaveCount(1);
  await expect(paragraphs.first()).toHaveText("$$x^2$$");

  await page.keyboard.press("Control+Shift+z");
  await expect(formulas).toHaveCount(1);
  await expect(formulas.first()).toHaveAttribute("data-tex", "x^2");

  await page.keyboard.press("Control+z");
  await expect(formulas).toHaveCount(0);
  await page.keyboard.type("!");
  await expect(paragraphs).toHaveCount(1);
  await expect(paragraphs.first()).toHaveText("$$x^2$$!");
});

// #692: the caret goes back to where it was before the undone step, and to where it was before the undo on redo; the next keystroke shows where it is.
for (const redo of [false, true]) {
  test(`Enter at the end of a line, then Ctrl+Z${redo ? " and Ctrl+Shift+Z" : ""}: the caret is ${redo ? "on the new line" : "back at the end of the line"}`, async ({ page }) => {
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createNote(page, `E2E undo caret ${Date.now()}`);
    const editor = editorLocator(page);
    const paragraphs = editor.locator('[data-content-type="paragraph"]');

    await editor.click();
    await waitForEditorSelection(page);
    await editor.pressSequentially("first");
    await page.keyboard.press("Enter");
    await editor.pressSequentially("second");
    await expect(paragraphs).toHaveText(["first", "second"]);
    // Cross the UndoManager's captureTimeout (500 ms) so the Enter below is a step of its own rather than part of the typing.
    await page.waitForTimeout(900);

    await clickEndOfParagraph(page, paragraphs.first());
    await page.keyboard.press("Enter");
    await expect(paragraphs).toHaveText(["first", "", "second"]);

    await page.keyboard.press("Control+z");
    await expect(paragraphs).toHaveText(["first", "second"]);
    if (redo) {
      await page.keyboard.press("Control+Shift+z");
      await expect(paragraphs).toHaveText(["first", "", "second"]);
    }
    await page.keyboard.type("!");
    await expect(paragraphs).toHaveText(redo ? ["first", "!", "second"] : ["first!", "second"]);
  });
}

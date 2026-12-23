import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, clickEndOfParagraph, createNote, createUserViaInvite, editorLocator, loginAs, noteIdFromUrl, randomEmail, waitForEditorSelection } from "./helpers.js";

/**
 * #338: end-to-end coverage of the math block, for what unit tests structurally cannot see:
 * 1. KaTeX really draws in a real browser, from the lazily loaded `katex-*.js` chunk, and only once a formula is shown;
 * 2. the typed ```math fence (an `appendTransaction` on top of BlockNote's own input rule) and the real clipboard;
 * 3. computed styles: the body font for Chinese inside formulas, and the phone's sideways-scroll fade;
 * 4. CSP: KaTeX's stylesheet and fonts (one of them inlined as a `data:` URI) load without a violation, in the editor and in presentation mode.
 */

/** Screenshots for visual inspection: taken only when `MATH_SCREENSHOT_DIR` is set; this file writes no absolute path. */
const shotDir = process.env.MATH_SCREENSHOT_DIR;
async function shot(page: Page, name: string): Promise<void> {
  if (shotDir) await page.screenshot({ path: path.join(shotDir, name) });
}

const KATEX_CHUNK = /\/assets\/katex-[^/]*\.js$/;

const mathBlocks = (page: Page) => page.locator('[data-testid="note-editor"] [data-content-type="math"]');
const codeBlocks = (page: Page) => page.locator('[data-testid="note-editor"] [data-content-type="codeBlock"]');
const sourceBox = (page: Page) => page.getByRole("textbox", { name: "LaTeX source" });
/** The drawn formula; `.katex-html` is the visible part, `.katex-mathml` the hidden MathML copy. */
const drawn = (block: Locator) => block.locator(".katex-display .katex-html");

async function pasteText(page: Page, text: string): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
  const editor = editorLocator(page);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await waitForEditorSelection(page);
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await page.keyboard.press("ControlOrMeta+v");
}

type Created = { id: string; title: string; slug: string; ownerHandle: string };
async function createNoteViaApi(page: Page, title: string, content: string): Promise<Created> {
  const res = await page.request.post("/api/notes", { data: { title, content } });
  expect(res.status(), `POST /api/notes → ${res.status()} ${await res.text()}`).toBe(201);
  return (await res.json()) as Created;
}
const pathOf = (n: Created) => `/n/${n.ownerHandle}/${n.slug}`;
async function openNote(page: Page, note: Created): Promise<void> {
  await page.goto(pathOf(note));
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue(note.title, { timeout: 15_000 });
}

async function insertFromSlashMenu(page: Page): Promise<Locator> {
  const editor = editorLocator(page);
  await editor.click();
  await editor.pressSequentially("/math");
  await page.getByText("Write a formula in LaTeX").click();
  return mathBlocks(page).last();
}

async function typeIntoNewFormula(page: Page, tex: string): Promise<Locator> {
  const block = await insertFromSlashMenu(page);
  await block.getByRole("button", { name: "Edit formula source" }).click();
  await sourceBox(page).fill(tex);
  await sourceBox(page).press("Escape");
  return block;
}

interface Violation {
  directive: string;
  blockedURI: string;
}
async function collectCspViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __cspViolations: Violation[] }).__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { __cspViolations: Violation[] }).__cspViolations.push({ directive: event.violatedDirective, blockedURI: event.blockedURI });
    });
  });
}
const cspViolations = (page: Page) => page.evaluate(() => (window as unknown as { __cspViolations: Violation[] }).__cspViolations);

/** The zero-violation check is also green when no CSP is sent at all; an injected inline script must be blocked and reported. */
async function expectCspInForce(page: Page): Promise<void> {
  const ran = await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.__cspPositiveControl = true;";
    document.head.appendChild(script);
    return (window as unknown as { __cspPositiveControl?: boolean }).__cspPositiveControl ?? false;
  });
  expect(ran, "an injected inline script ran: CSP is not in force, so zero violations proves nothing").toBe(false);
  expect((await cspViolations(page)).some((v) => v.directive.startsWith("script-src"))).toBe(true);
}

/**
 * Uses every delimiter size (`\bigg` needs KaTeX_Size3, the font Vite inlines as a `data:` URI) and the script, fraktur and
 * blackboard faces, so the browser has to fetch several font files.
 */
const FONT_HEAVY_TEX = String.raw`\mathcal{A} + \mathfrak{B} + \mathbb{C} = \big( \Big( \bigg( \Bigg( \sum_{i=1}^n \int_0^1 x_i \, dx \Bigg) \bigg) \Big) \big)`;

test("KaTeX is downloaded only once a formula is drawn: a note without math fetches no katex chunk", async ({ page }) => {
  const katexRequests: string[] = [];
  page.on("request", (request) => {
    if (KATEX_CHUNK.test(new URL(request.url()).pathname)) katexRequests.push(request.url());
  });

  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math lazy ${Date.now()}`);
  const editor = editorLocator(page);
  await editor.click();
  await editor.pressSequentially("Plain text only");
  await expect(editor.getByText("Plain text only")).toBeVisible();
  await page.waitForTimeout(1500);
  expect(katexRequests, "a note without formulas must not load KaTeX").toEqual([]);

  const responsePromise = page.waitForResponse((response) => KATEX_CHUNK.test(new URL(response.url()).pathname));
  await page.keyboard.press("Enter");
  const block = await typeIntoNewFormula(page, "E = mc^2");
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).origin, "KaTeX is served by this server, not a CDN").toBe(E2E_ORIGIN);
  await expect(drawn(block)).toBeVisible({ timeout: 20_000 });
});

test("/math inserts an empty formula -> source typed -> KaTeX draws it; Edit reopens the source [sc:mathBlock]", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math slash ${Date.now()}`);

  const block = await insertFromSlashMenu(page);
  await expect(mathBlocks(page)).toHaveCount(1);
  await expect(block.getByText("Click to add a formula (LaTeX)")).toBeVisible();
  await expect(block.locator(".katex")).toHaveCount(0);

  await block.getByRole("button", { name: "Edit formula source" }).click();
  await sourceBox(page).fill("E = mc^2");
  await sourceBox(page).press("Escape");

  await expect(drawn(block)).toBeVisible({ timeout: 20_000 });
  // KaTeX's visible HTML renders "mc^2" as "mc" plus a superscript "2"; the MathML annotation keeps the source verbatim.
  await expect(drawn(block)).toContainText("mc");
  await expect(block.locator(".katex-display .katex-mathml annotation")).toHaveText("E = mc^2");
  await expect(sourceBox(page)).toHaveCount(0);
  await expect(block).toHaveAttribute("data-tex", "E = mc^2");

  await block.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(sourceBox(page)).toHaveValue("E = mc^2");
  await sourceBox(page).press("Escape");
  await expect(drawn(block)).toBeVisible();
});

test("/latex does not offer the math item (LaTeX source is a ```latex code block); /math still does", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math slash latex ${Date.now()}`);
  const editor = editorLocator(page);
  const mathItem = page.getByText("Write a formula in LaTeX");
  await editor.click();
  // The bare "/" lists every item, the math item included: the check below starts from it being shown, so it waits for the filter.
  await editor.pressSequentially("/");
  await expect(mathItem).toBeVisible();
  await editor.pressSequentially("latex");
  await expect(mathItem).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.keyboard.press("Enter");
  await editor.pressSequentially("/math");
  await expect(mathItem).toBeVisible();
});

test("typing ```math then Enter or Space makes a formula with its source open; Esc draws it; ```latex stays a code block [sc:mathBlock]", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math typed ${Date.now()}`);
  const editor = editorLocator(page);
  await editor.click();

  await editor.pressSequentially("```math");
  await page.keyboard.press("Enter");
  await expect(mathBlocks(page)).toHaveCount(1);
  await expect(codeBlocks(page)).toHaveCount(0);
  await expect(sourceBox(page)).toBeFocused();
  await page.keyboard.type("a^2 + b^2 = c^2");
  await page.keyboard.press("Escape");
  await expect(drawn(mathBlocks(page).first())).toBeVisible({ timeout: 20_000 });
  await expect(mathBlocks(page).first()).toHaveAttribute("data-tex", "a^2 + b^2 = c^2");
  // Esc hands the caret back to the note, so typing goes on below the formula.
  await expect(editor).toBeFocused();

  await editor.pressSequentially("```math ");
  await expect(mathBlocks(page)).toHaveCount(2);
  await expect(sourceBox(page)).toBeFocused();
  await page.keyboard.type("x_1");
  await page.keyboard.press("Escape");
  await expect(drawn(mathBlocks(page).nth(1))).toBeVisible({ timeout: 20_000 });

  await editor.pressSequentially("```latex ");
  await expect(codeBlocks(page)).toHaveCount(1);
  await expect(codeBlocks(page).locator("select")).toHaveValue("latex");
  await expect(mathBlocks(page)).toHaveCount(2);
  await expect(sourceBox(page)).toHaveCount(0);
});

// #689; the undo half is in `07-undo.spec.ts`.
test("typing $$x^2$$ then Enter draws the formula without opening its source, and typing goes on below it; $$ inside a sentence stays text", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math typed formula ${Date.now()}`);
  const editor = editorLocator(page);
  const paragraphs = editor.locator('[data-content-type="paragraph"]');
  await editor.click();
  await waitForEditorSelection(page);

  await editor.pressSequentially("$$x^2$$");
  await page.keyboard.press("Enter");
  await expect(mathBlocks(page)).toHaveCount(1);
  await expect(mathBlocks(page).first()).toHaveAttribute("data-tex", "x^2");
  await expect(drawn(mathBlocks(page).first())).toBeVisible({ timeout: 20_000 });
  await expect(sourceBox(page)).toHaveCount(0);
  await expect(editor).toBeFocused();

  await page.keyboard.type("after");
  const blockTypes = () => editor.locator("[data-content-type]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-content-type")));
  await expect.poll(blockTypes).toEqual(["math", "paragraph"]);
  await expect(paragraphs.first()).toHaveText("after");

  await page.keyboard.press("Enter");
  await editor.pressSequentially("a $$y$$");
  await page.keyboard.press("Enter");
  await expect.poll(blockTypes).toEqual(["math", "paragraph", "paragraph", "paragraph"]);
  await expect(paragraphs.nth(1)).toHaveText("a $$y$$");
});

test("typing $$x^2$$ then Enter above existing text gives a new line for what is typed next; one Ctrl+Z after that typing gives the formula line back with the caret at its end", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math typed formula above text ${Date.now()}`);
  const editor = editorLocator(page);
  const blocks = () =>
    editor.locator("[data-content-type]").evaluateAll((nodes) => nodes.map((node) => `${node.getAttribute("data-content-type")}:${node.getAttribute("data-tex") ?? node.textContent}`));
  await editor.click();
  await waitForEditorSelection(page);
  await editor.pressSequentially("first");
  await page.keyboard.press("Enter");
  await editor.pressSequentially("second");
  await clickEndOfParagraph(page, editor.getByText("first"));

  await page.keyboard.press("Enter");
  await editor.pressSequentially("$$x^2$$");
  await page.keyboard.press("Enter");
  await expect(sourceBox(page)).toHaveCount(0);
  await page.keyboard.type("Q");
  await expect.poll(blocks).toEqual(["paragraph:first", "math:x^2", "paragraph:Q", "paragraph:second"]);

  await page.keyboard.press("Control+z");
  await expect.poll(blocks).toEqual(["paragraph:first", "math:x^2", "paragraph:", "paragraph:second"]);
  await page.keyboard.press("Control+z");
  await expect.poll(blocks).toEqual(["paragraph:first", "paragraph:$$x^2$$", "paragraph:second"]);
  await page.keyboard.type("!");
  await expect.poll(blocks).toEqual(["paragraph:first", "paragraph:$$x^2$$!", "paragraph:second"]);
});

test("pasting a ```math fence makes a formula; a ```latex fence stays a coloured code block; both survive a reload and read back as Markdown", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math paste ${Date.now()}`);
  const tex = String.raw`\int_0^1 x\,dx`;
  const latexLine = String.raw`Plain words $x_1^2$ here`;
  await pasteText(page, ["```math", tex, "```", "", "```latex", latexLine, "```", ""].join("\n"));

  await expect(mathBlocks(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(drawn(mathBlocks(page).first())).toBeVisible({ timeout: 20_000 });
  await expect(mathBlocks(page).first()).toHaveAttribute("data-tex", tex);
  await expect(codeBlocks(page)).toHaveCount(1);
  await expect(codeBlocks(page).locator("select")).toHaveValue("latex");
  await expect(codeBlocks(page).locator('.shiki[style*="--code-token-constant"]', { hasText: "x_1^2" })).toBeVisible({ timeout: 20_000 });
  await expect(codeBlocks(page).locator(".katex")).toHaveCount(0);
  await shot(page, "math-editor-desktop-light.png");

  // Wait for the save to reach the server, then reopen: the formula comes back from the stored document.
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(drawn(mathBlocks(page).first())).toBeVisible({ timeout: 20_000 });
  await expect(mathBlocks(page)).toHaveCount(1);
  await expect(mathBlocks(page).first()).toHaveAttribute("data-tex", tex);
  await expect(codeBlocks(page)).toHaveCount(1);

  const noteId = await noteIdFromUrl(page);
  const res = await page.request.get(`/api/notes/${noteId}/content`);
  expect(res.status()).toBe(200);
  const { markdown } = (await res.json()) as { markdown: string };
  expect(markdown).toContain(["```math", tex, "```"].join("\n"));
  expect(markdown).toContain(["```latex", latexLine, "```"].join("\n"));

  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
  await shot(page, "math-editor-desktop-dark.png");
});

test("#338 pasting $$ text: only the standalone $$ paragraph becomes a formula; indented, inline-code and escaped $$ stay text", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math dollars paste ${Date.now()}`);
  // Plain text only, so the paste takes the markdown route (string rule, then BlockNote's parse, then the block scan).
  await pasteText(page, ["intro", "", "    $$x_9$$", "", "`$$y_9$$`", "", String.raw`\$\$z_9\$\$`, "", "$$a_1$$", "", "outro", ""].join("\n"));

  await expect(mathBlocks(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(mathBlocks(page).first()).toHaveAttribute("data-tex", "a_1");
  await expect(drawn(mathBlocks(page).first())).toBeVisible({ timeout: 20_000 });
  const editor = editorLocator(page);
  await expect(editor).toContainText("$$x_9$$");
  await expect(editor).toContainText("$$y_9$$");
  await expect(editor).toContainText("z_9");
});

// #681 review: a `$$` paragraph on a list item's continuation line is written as a fence with the same indentation, so it stays under the item.
// Checked on both routes: the server's parse (a note created over the API) and the editor's (pasted text).
test("#338 a $$ paragraph under a list item becomes a formula inside that item, over the API and when pasted", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const listWithFormula = (tex: string) => ["intro", "", "1. Compute the mean:", "", `   $$${tex}$$`, "", "   more text", "", "2. Next step", ""].join("\n");
  const editor = editorLocator(page);
  // A block's children sit in the group next to its content, so this only matches a formula nested under the first list item.
  const firstItem = editor.locator('.bn-block:has(> [data-content-type="numberedListItem"])').first();
  const expectFormulaInFirstItem = async (tex: string) => {
    await expect(mathBlocks(page)).toHaveCount(1, { timeout: 15_000 });
    await expect(mathBlocks(page).first()).toHaveAttribute("data-tex", tex);
    await expect(editor.locator('[data-content-type="numberedListItem"]')).toHaveCount(2);
    await expect(firstItem.locator('> .bn-block-group [data-content-type="math"]')).toHaveCount(1);
    await expect(firstItem.locator('> .bn-block-group [data-content-type="paragraph"]')).toHaveText("more text");
    await expect(drawn(mathBlocks(page).first())).toBeVisible({ timeout: 20_000 });
  };

  const note = await createNoteViaApi(page, `E2E math dollars list api ${Date.now()}`, listWithFormula("\\mu_1 = x_1"));
  await openNote(page, note);
  await expectFormulaInFirstItem("\\mu_1 = x_1");

  await createNote(page, `E2E math dollars list paste ${Date.now()}`);
  await pasteText(page, listWithFormula("\\mu_2 = x_2"));
  await expectFormulaInFirstItem("\\mu_2 = x_2");
});

// Outside a list nothing takes a fence's indentation away, so the spaces before an indented one-line `$$` formula reach the formula block's source unless they are dropped there.
// Checked on both routes, like the list case above. `data-tex` is compared as a whole string, spaces included.
test("#338 an indented $$ paragraph outside a list becomes a formula without the indentation in its source, over the API and when pasted", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const indented = (tex: string) => ["intro", "", `  $$${tex}$$`, "", "outro", ""].join("\n");
  const expectFormula = async (tex: string) => {
    await expect(mathBlocks(page)).toHaveCount(1, { timeout: 15_000 });
    await expect(mathBlocks(page).first()).toHaveAttribute("data-tex", tex);
    await expect(drawn(mathBlocks(page).first())).toBeVisible({ timeout: 20_000 });
  };

  const note = await createNoteViaApi(page, `E2E math dollars indented api ${Date.now()}`, indented("x_3"));
  await openNote(page, note);
  await expectFormula("x_3");

  await createNote(page, `E2E math dollars indented paste ${Date.now()}`);
  await pasteText(page, indented("x_4"));
  await expectFormula("x_4");
});

test("a syntax error shows KaTeX's red source with the message on hover; \\href draws no link", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math errors ${Date.now()}`);
  const editor = editorLocator(page);
  await editor.click();
  await editor.pressSequentially("Intro");
  await page.keyboard.press("Enter");

  const broken = await typeIntoNewFormula(page, String.raw`\frac{`);
  const error = broken.locator(".katex-error");
  await expect(error).toBeVisible({ timeout: 20_000 });
  await expect(error).toHaveText(String.raw`\frac{`);
  await expect(error).toHaveAttribute("title", /ParseError/);
  await expect(broken.locator(".katex-html")).toHaveCount(0);

  // A formula block has no caret of its own: go back to the paragraph above it to insert the next one.
  // The source box held focus until Escape, so this click refocuses the editor and arms prosemirror-view's delayed focus handler, which can pull the caret back after End.
  await clickEndOfParagraph(page, editor.getByText("Intro"));
  await page.keyboard.press("Enter");
  await editor.pressSequentially("/math");
  await page.getByText("Write a formula in LaTeX").click();
  await expect(mathBlocks(page)).toHaveCount(2);
  const link = mathBlocks(page).first();
  await link.getByRole("button", { name: "Edit formula source" }).click();
  await sourceBox(page).fill(String.raw`\href{https://example.com}{x} + y`);
  await sourceBox(page).press("Escape");
  await expect(drawn(link)).toBeVisible({ timeout: 20_000 });
  await expect(drawn(link)).toContainText("y");
  await expect(link.locator("a")).toHaveCount(0);
  await expect(page.locator('a[href^="https://example.com"]')).toHaveCount(0);
  // The broken formula next to it did not take the page down: the note still takes text.
  await clickEndOfParagraph(page, editor.getByText("Intro"));
  await page.keyboard.type(" still editable");
  await expect(editor.getByText("Intro still editable")).toBeVisible();
});

test("Chinese inside \\text, \\textsf and \\mathbf uses the note's body font, while Latin letters keep KaTeX's", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math cjk ${Date.now()}`);
  const editor = editorLocator(page);
  await editor.click();
  await editor.pressSequentially("Body text");
  await page.keyboard.press("Enter");
  const block = await typeIntoNewFormula(page, String.raw`v = \text{速度} + \textsf{速} + \mathbf{速}`);
  await expect(drawn(block)).toBeVisible({ timeout: 20_000 });

  const bodyFont = await editor.getByText("Body text").evaluate((el) => getComputedStyle(el).fontFamily);
  expect(bodyFont).not.toMatch(/KaTeX/);
  const fonts = await drawn(block).evaluate((root) => {
    const out: Array<{ text: string; font: string }> = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      if (/[速度v]/.test(text)) out.push({ text, font: getComputedStyle(node.parentElement!).fontFamily });
    }
    return out;
  });
  const cjk = fonts.filter((f) => /[速度]/.test(f.text));
  // 速度 in \text, 速 in \textsf and 速 in \mathbf: KaTeX may split or join runs, but every CJK character must be covered.
  expect(cjk.map((f) => f.text).join(""), JSON.stringify(fonts)).toBe("速度速速");
  for (const run of cjk) expect(run.font, `font of "${run.text}"`).toBe(bodyFont);
  const latin = fonts.find((f) => f.text === "v");
  expect(latin?.font, JSON.stringify(fonts)).toMatch(/KaTeX_Math/);
});

test.describe("phone width", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a long formula scrolls sideways inside its block with a fading edge; the page itself does not scroll sideways", async ({ page }) => {
    await loginAs(page, ADMIN.email, ADMIN.password);
    const long = Array.from({ length: 30 }, (_, i) => `x_{${i}}`).join(" + ");
    const note = await createNoteViaApi(page, `E2E math phone ${Date.now()}`, ["Before the formula", "", "```math", long, "```", "", "After the formula", ""].join("\n"));
    await openNote(page, note);

    const scroller = mathBlocks(page).first().locator("[data-kb-math-scroll]");
    await expect(scroller.locator(".katex-html")).toBeVisible({ timeout: 20_000 });
    const metrics = () =>
      scroller.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowX: getComputedStyle(el).overflowX,
        mask: getComputedStyle(el).maskImage,
        fade: getComputedStyle(el).getPropertyValue("--kb-table-fade"),
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
    const start = await metrics();
    expect(start.scrollWidth, "precondition: the formula is wider than the block").toBeGreaterThan(start.clientWidth + 100);
    expect(start.overflowX).toBe("auto");
    expect(start.mask).toContain("linear-gradient");
    expect(start.fade, "the edge fades while there is more to the right").toBe("24px");
    expect(start.pageOverflow, "the page must not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "math-phone-390.png");

    await scroller.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
    await expect.poll(async () => (await metrics()).fade, { message: "the fade goes away at the right end" }).toBe("0px");
    expect(await scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  });
});

test("desktop width: a formula that fits has no fading edge", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const note = await createNoteViaApi(page, `E2E math desktop ${Date.now()}`, ["```math", "a + b", "```", ""].join("\n"));
  await openNote(page, note);
  const scroller = mathBlocks(page).first().locator("[data-kb-math-scroll]");
  await expect(scroller.locator(".katex-html")).toBeVisible({ timeout: 20_000 });
  expect(await scroller.evaluate((el) => getComputedStyle(el).maskImage)).toBe("none");
});

/**
 * KaTeX's maxSize caps only positive sizes, so a negative \raisebox or \rule depth makes the block
 * about 1.9 million px (\raisebox{-100000em}) or 9,700 px (\rule[-500em]) tall. The scroller's max-height keeps it on screen and what
 * follows it reachable. Measured in the browser: unit tests see only the class and the CSS rule.
 */
const TALL_FORMULAS = [String.raw`\raisebox{-100000em}{x}`, String.raw`\rule[-500em]{1em}{1em}`];
const TALL_NOTE = ["Before the formulas", "", ...TALL_FORMULAS.flatMap((tex) => ["```math", tex, "```", ""]), "After the formulas", ""].join("\n");

/** Each formula scroller holds far more than it shows, is at most 75% of the viewport tall, and scrolls up and down. */
async function expectCappedScrollers(page: Page, scrollers: Locator): Promise<void> {
  await expect(scrollers).toHaveCount(TALL_FORMULAS.length);
  for (const scroller of await scrollers.all()) {
    await expect(scroller.locator(".katex-html")).toBeAttached({ timeout: 20_000 });
    const m = await scroller.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      scrollHeight: el.scrollHeight,
      overflowY: getComputedStyle(el).overflowY,
      viewport: window.innerHeight,
    }));
    expect(m.scrollHeight, `precondition: the formula is far taller than the screen ${JSON.stringify(m)}`).toBeGreaterThan(m.viewport * 5);
    expect(m.height, `the block is at most 75vh tall ${JSON.stringify(m)}`).toBeLessThanOrEqual(m.viewport * 0.75 + 1);
    expect(m.overflowY).toBe("auto");
    await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    expect(await scroller.evaluate((el) => el.scrollTop), "the formula scrolls up and down inside its block").toBeGreaterThan(m.height);
  }
}

/** The paragraph after the formulas sits right below them (not millions of px down), and a click lands in it. */
async function expectReachableAfter(page: Page, scrollers: Locator, after: Locator): Promise<void> {
  const firstTop = await scrollers.first().evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
  const afterTop = await after.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
  const viewport = await page.evaluate(() => window.innerHeight);
  expect(afterTop - firstTop, "what follows the formulas is no further than their capped height").toBeLessThanOrEqual(TALL_FORMULAS.length * viewport * 0.75 + 300);
  await after.scrollIntoViewIfNeeded();
  await expect(after).toBeInViewport();
}

test("a formula drawn far below its line (negative \\raisebox or \\rule depth) is capped at 75vh and scrolls; the paragraph after it can be reached and edited", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const note = await createNoteViaApi(page, `E2E math tall ${Date.now()}`, TALL_NOTE);
  await openNote(page, note);
  const scrollers = page.locator('[data-testid="note-editor"] [data-content-type="math"] [data-kb-math-scroll]');
  await expectCappedScrollers(page, scrollers);
  const after = editorLocator(page).getByText("After the formulas", { exact: true });
  await expectReachableAfter(page, scrollers, after);
  await after.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and more");
  await expect(editorLocator(page).getByText("After the formulas and more", { exact: true })).toBeVisible();
});

test("public page: a tall formula is capped at 75vh too, and the paragraph after it can be reached", async ({ browser }) => {
  test.setTimeout(120_000);
  // A fresh account: admin's public-link allowance is used up by other specs (helpers.ts).
  const owner = { email: randomEmail(), password: "e2e-math-tall-password" };
  const admin = await browser.newContext();
  try {
    const page = await admin.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await createUserViaInvite(page, owner);
  } finally {
    await admin.close();
  }
  const ownerContext = await browser.newContext();
  let token: string;
  try {
    const page = await ownerContext.newPage();
    await loginAs(page, owner.email, owner.password);
    const note = await createNoteViaApi(page, `E2E math tall public ${Date.now()}`, TALL_NOTE);
    const res = await page.request.put(`/api/notes/${note.id}/public-link`);
    expect(res.status(), await res.text()).toBe(200);
    token = ((await res.json()) as { token: string }).token;
  } finally {
    await ownerContext.close();
  }
  const anon = await browser.newContext();
  try {
    const page = await anon.newPage();
    await page.goto(`/p/${token}`);
    const root = page.locator('[data-testid="public-note-editor"]');
    await expect(root).toBeVisible({ timeout: 15_000 });
    const scrollers = root.locator("[data-kb-math-scroll]");
    await expectCappedScrollers(page, scrollers);
    await expectReachableAfter(page, scrollers, root.getByText("After the formulas", { exact: true }));
  } finally {
    await anon.close();
  }
});

/**
 * Puts a word only in a formula's source, under a "Formula" heading with filler around it, searches for it from the sidebar and
 * clicks the result. Returns the formula block and the ids of the blocks the jump highlighted (`.kn-anchor-flash`, recorded by an
 * init script because the highlight lasts only 2 s).
 */
async function searchFormulaWord(page: Page): Promise<{ formula: Locator; heading: Locator; flashes: () => Promise<string[]> }> {
  await page.addInitScript(() => {
    const flashes: string[] = [];
    (window as unknown as { __flashes: string[] }).__flashes = flashes;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof HTMLElement && node.classList.contains("kn-anchor-flash")) flashes.push(node.getAttribute("data-anchor-flash") ?? "");
    }).observe(document, { childList: true, subtree: true });
  });
  await loginAs(page, ADMIN.email, ADMIN.password);
  const kw = `kw${Date.now()}`;
  const filler = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} filler ${i + 1}`).join("\n\n");
  const note = await createNoteViaApi(
    page,
    `E2E math search ${Date.now()}`,
    ["## Intro", "", filler("intro", 30), "", "## Formula", "", "```math", String.raw`\text{${kw}} = 1`, "```", "", filler("tail", 30), ""].join("\n"),
  );
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/search?q=${encodeURIComponent(kw)}&match=body`);
        if (res.status() !== 200) return false;
        return ((await res.json()) as { hits: Array<{ note: { id: string } }> }).hits.some((h) => h.note.id === note.id);
      },
      { intervals: [500, 1000], timeout: 20_000 },
    )
    .toBe(true);

  await page.goto("/");
  const search = page.getByRole("complementary").getByRole("textbox", { name: "Search notes" });
  await expect(search).toBeVisible();
  await search.fill(kw);
  const results = page.getByRole("complementary").getByRole("region", { name: "Search results" });
  const snippet = results.locator(`a[href^="${pathOf(note)}#b-"]`);
  await expect(snippet).toHaveCount(1, { timeout: 15_000 });
  await expect(snippet.locator("mark")).toHaveText(kw);
  await snippet.click();
  await page.waitForURL((u) => u.pathname === pathOf(note), { timeout: 15_000 });

  const formula = mathBlocks(page).first();
  await expect(drawn(formula)).toBeVisible({ timeout: 20_000 });
  const heading = page.locator(".bn-block-outer", { has: page.getByRole("heading", { name: "Formula" }) }).last();
  return { formula, heading, flashes: () => page.evaluate(() => (window as unknown as { __flashes: string[] }).__flashes) };
}

test("search finds a word that is only in a formula's source, and the result opens that section of the note", async ({ page }) => {
  test.setTimeout(120_000);
  const { formula, heading, flashes } = await searchFormulaWord(page);
  const headingId = await heading.getAttribute("data-id");
  expect(new URL(page.url()).hash, "the result links to the section holding the formula").toBe(`#b-${headingId}`);
  await expect.poll(flashes, { timeout: 15_000 }).not.toEqual([]);
  await expect(formula).toBeInViewport();
});

// The heading appears before the formula's React node view renders its source, so the jump has to wait for the formula.
test("search result for a formula's word highlights the formula block, not the section heading", async ({ page }) => {
  test.setTimeout(120_000);
  const { formula, flashes } = await searchFormulaWord(page);
  const formulaId = await formula.evaluate((el) => el.closest(".bn-block-outer")!.getAttribute("data-id"));
  await expect.poll(flashes, { timeout: 15_000 }).toContain(formulaId);
});

test("editor: KaTeX's stylesheet and fonts (one inlined as data:) load with zero CSP violations (with positive control)", async ({ page }) => {
  await collectCspViolations(page);
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E math csp ${Date.now()}`);
  const block = await typeIntoNewFormula(page, FONT_HEAVY_TEX);
  await expect(drawn(block)).toBeVisible({ timeout: 20_000 });
  // `document.fonts.load` resolves to the faces that loaded; Size3 is the one Vite inlined as a data: URI.
  for (const family of ["KaTeX_Main", "KaTeX_Size3", "KaTeX_Size4", "KaTeX_Fraktur", "KaTeX_AMS"]) {
    const loaded = await page.evaluate((f) => document.fonts.load(`16px ${f}`).then((faces) => faces.length), family);
    expect(loaded, `${family} loaded`).toBeGreaterThan(0);
  }
  expect(await cspViolations(page)).toEqual([]);
  await expectCspInForce(page);
});

test("presentation mode draws formulas with zero CSP violations (with positive control)", async ({ page }) => {
  test.setTimeout(120_000);
  await collectCspViolations(page);
  await loginAs(page, ADMIN.email, ADMIN.password);
  const title = `E2E math present ${Date.now()}`;
  await createNote(page, title);
  await pasteText(page, ["## Formula slide", "", "```math", FONT_HEAVY_TEX, "```", "", "```math", String.raw`v = \text{速度}`, "```", ""].join("\n"));
  await expect(mathBlocks(page)).toHaveCount(2, { timeout: 15_000 });

  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Present" }).click();
  await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 15_000 });

  const formulas = page.locator(".reveal .slides .kn-present-math");
  await expect(formulas).toHaveCount(2);
  await expect(formulas.first().locator(".katex-display .katex-html")).toBeAttached({ timeout: 20_000 });
  await expect(formulas.nth(1).locator(".katex-display .katex-html")).toBeAttached();
  await expect(formulas.nth(1).locator(".katex-mathml annotation")).toHaveText(String.raw`v = \text{速度}`);
  // The title slide comes first: move to the slide with the formulas so the screenshot shows them.
  await page.keyboard.press("ArrowRight");
  await expect(formulas.first()).toBeVisible();
  await page.waitForTimeout(500); // let the font requests happen before collecting violations
  await shot(page, "math-present-light.png");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  await shot(page, "math-present-dark.png");

  expect(await cspViolations(page)).toEqual([]);
  await expectCspInForce(page);
});

test("presentation mode: a tall formula is capped at 75vh, as in the editor, and scrolls; a formula that fits does not scroll; what follows stays reachable", async ({ page }) => {
  test.setTimeout(120_000);
  await loginAs(page, ADMIN.email, ADMIN.password);
  const content = ["## Tall formula slide", "", "```math", String.raw`\sum_{i=1}^{n} \frac{a_i}{b_i}`, "```", "", "```math", TALL_FORMULAS[0], "```", "", "After the formulas", ""].join("\n");
  const note = await createNoteViaApi(page, `E2E math tall present ${Date.now()}`, content);
  await openNote(page, note);
  await expect(mathBlocks(page)).toHaveCount(2, { timeout: 15_000 });

  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Present" }).click();
  await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("ArrowRight");

  const formulas = page.locator(".reveal .slides .kn-present-math");
  await expect(formulas).toHaveCount(2);
  await expect(formulas.nth(1).locator(".katex-display .katex-html")).toBeAttached({ timeout: 20_000 });
  await expect(formulas.nth(1)).toBeVisible();
  const m = await formulas.nth(1).evaluate((el) => {
    const section = el.closest("section")!;
    return {
      height: el.getBoundingClientRect().height,
      scrollHeight: el.scrollHeight,
      overflowY: getComputedStyle(el).overflowY,
      slideHeight: section.clientHeight,
      slideScrollHeight: section.scrollHeight,
      viewport: window.innerHeight,
    };
  });
  expect(m.scrollHeight, `precondition: the formula is far taller than the slide ${JSON.stringify(m)}`).toBeGreaterThan(m.slideHeight * 5);
  expect(m.height, `the formula is at most 75vh tall ${JSON.stringify(m)}`).toBeLessThanOrEqual(m.viewport * 0.75 + 1);
  expect(m.overflowY).toBe("auto");
  expect(m.slideScrollHeight, `the slide itself is not stretched by the formula ${JSON.stringify(m)}`).toBeLessThanOrEqual(m.slideHeight * 3);
  await formulas.nth(1).evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  expect(await formulas.nth(1).evaluate((el) => el.scrollTop), "the formula scrolls up and down inside its block").toBeGreaterThan(m.height);
  // A swipe on a formula taller than its block must scroll it, not change slides.
  await expect(formulas.nth(1)).toHaveAttribute("data-prevent-swipe", "");

  // overflow-y:auto must not give an ordinary formula a vertical scrollbar.
  const fits = await formulas.first().evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
  expect(fits.scrollHeight, JSON.stringify(fits)).toBeLessThanOrEqual(fits.clientHeight);
  await expect(formulas.first()).not.toHaveAttribute("data-prevent-swipe");

  const after = page.locator(".reveal .slides section.present").getByText("After the formulas", { exact: true });
  await after.scrollIntoViewIfNeeded();
  await expect(after).toBeInViewport();
});

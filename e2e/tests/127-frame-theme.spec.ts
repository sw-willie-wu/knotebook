import { readFile } from "node:fs/promises";
import { expect, test, type Browser, type BrowserContext, type Frame, type Locator, type Page } from "@playwright/test";
import { editorLocator, loginAs } from "./helpers.js";
import { apiCreateNote, createAccount, openNote, PASSWORD } from "./knowledge-helpers.js";

/**
 * HTML frames (#695) and the light and dark themes: what shows behind a frame, its default colors, and a theme change
 * while frames are open. Backgrounds are read from screenshots: the ground a browser paints behind an iframe is in no
 * computed style.
 *
 * Every page here has `colorScheme: null`. Playwright's emulation (on by default, "light") answers
 * prefers-color-scheme inside iframes too in Chromium, in place of the value the iframe takes from the page.
 */

type Rgb = [number, number, number];

const WHITE: Rgb = [255, 255, 255];
const CARD: Rgb = [238, 242, 255];
const CARD_TEXT: Rgb = [28, 25, 23];
const DARK_ONLY: Rgb = [0, 60, 0];

const BODY = '<p id="t">text <a id="a" href="#t">link</a></p><input id="i" value="field">';
const PLAIN = BODY;
const CARD_SOURCE = `<body style="margin:0;background:rgb(${CARD});color:rgb(${CARD_TEXT})">${BODY}`;
const FULL_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>page</title></head><body>${BODY}</body></html>`;
const OWN_SCHEME = `<style>@layer base { :root { color-scheme: light } }</style>${BODY}`;
const MEDIA_QUERY = `<style>@media (prefers-color-scheme: dark) { body { background: rgb(${DARK_ONLY}) } }</style>${BODY}`;
const RUNNING = `${BODY}<script>window.ticks = 0; setInterval(() => { window.ticks += 1 }, 50)</script>`;

function fence(html: string): string {
  return ["```frame", "<!-- height: 120 -->", html, "```", ""].join("\n");
}

const near = (a: Rgb, b: Rgb): boolean => a.every((v, i) => Math.abs(v - b[i]!) <= 2);
const luminance = ([r, g, b]: Rgb): number => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/** The color on screen at a point, decoded in a blank page so the app's policy has no say in it. */
async function pixel(page: Page, x: number, y: number): Promise<Rgb> {
  const png = await page.screenshot({ clip: { x: Math.round(x), y: Math.round(y), width: 1, height: 1 } });
  const helper = await page.context().newPage();
  try {
    return await helper.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!] as [number, number, number];
    }, png.toString("base64"));
  } finally {
    await helper.close();
  }
}

/** Inside the frame's bottom right corner, clear of its content, and just left of the block that holds it. */
async function grounds(page: Page, iframe: Locator): Promise<{ inside: Rgb; outside: Rgb }> {
  await iframe.scrollIntoViewIfNeeded();
  const box = (await iframe.boundingBox())!;
  return { inside: await pixel(page, box.x + box.width - 12, box.y + box.height - 12), outside: await pixel(page, box.x - 6, box.y + box.height / 2) };
}

async function expectGround(page: Page, iframe: Locator, expected: Rgb | "note"): Promise<void> {
  await expect(async () => {
    const { inside, outside } = await grounds(page, iframe);
    const want = expected === "note" ? outside : expected;
    expect(near(inside, want), `inside ${inside}, wanted ${want}`).toBe(true);
  }).toPass({ timeout: 10_000 });
}

async function frameOf(iframe: Locator): Promise<Frame> {
  return (await (await iframe.elementHandle())!.contentFrame())!;
}

async function colorsIn(iframe: Locator): Promise<{ text: Rgb; link: Rgb; field: Rgb; fieldGround: Rgb }> {
  return (await frameOf(iframe)).evaluate(() => {
    const rgb = (value: string) => value.match(/\d+/g)!.slice(0, 3).map(Number) as [number, number, number];
    const of = (id: string) => getComputedStyle(document.getElementById(id)!);
    return { text: rgb(of("t").color), link: rgb(of("a").color), field: rgb(of("i").color), fieldGround: rgb(of("i").backgroundColor) };
  });
}

/** Default colors, readable on the ground of the theme. */
async function expectDefaults(iframe: Locator, theme: "light" | "dark"): Promise<void> {
  await expect(async () => {
    const colors = await colorsIn(iframe);
    if (theme === "light") {
      expect(colors.text).toEqual([0, 0, 0]);
      expect(luminance(colors.link)).toBeLessThan(0.4);
      expect(colors.fieldGround).toEqual(WHITE);
    } else {
      expect(luminance(colors.text)).toBeGreaterThan(0.9);
      expect(luminance(colors.link)).toBeGreaterThan(0.5);
      expect(luminance(colors.field)).toBeGreaterThan(0.9);
      expect(luminance(colors.fieldGround)).toBeLessThan(0.3);
    }
  }).toPass({ timeout: 10_000 });
}

async function themedContext(browser: Browser, theme: "light" | "dark"): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, colorScheme: null });
  await context.addInitScript((value) => {
    if (window.top === window && window.localStorage.getItem("knotebook:theme") === null) window.localStorage.setItem("knotebook:theme", value);
  }, theme);
  return context;
}

async function openFrames(browser: Browser, theme: "light" | "dark", label: string, sources: string[]) {
  const account = await createAccount(browser, "Alice");
  const context = await themedContext(browser, theme);
  const page = await context.newPage();
  await loginAs(page, account.email, PASSWORD);
  const title = `E2E frame theme ${label} ${Date.now()}`;
  const note = await apiCreateNote(page, title, ["top", "", ...sources.map(fence)].join("\n"));
  await openNote(page, note, title);
  const iframes = page.locator('[data-testid="note-editor"] [data-content-type="frame"] iframe');
  await waitShown(iframes, sources.length);
  return { context, page, note, title, iframes };
}

async function waitShown(iframes: Locator, count: number): Promise<void> {
  await expect(iframes).toHaveCount(count, { timeout: 15_000 });
  for (let i = 0; i < count; i++) await expect(iframes.nth(i).contentFrame().locator("#t")).toContainText("text", { timeout: 15_000 });
}

async function chooseTheme(page: Page, name: "Light" | "Dark"): Promise<void> {
  await page.getByRole("button", { name: "Alice" }).first().click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  await expect(page.locator("html")).toHaveClass(name === "Dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByRole("menu")).toHaveCount(0);
}

test("127-1 in the dark theme a frame without colors shows the note's background with light text, its own colors stay, and prefers-color-scheme follows the app", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page, iframes } = await openFrames(browser, "dark", "dark", [PLAIN, FULL_PAGE, CARD_SOURCE, OWN_SCHEME, MEDIA_QUERY]);
  try {
    expect(luminance((await grounds(page, iframes.nth(0))).outside), "the note itself is dark").toBeLessThan(0.2);
    for (const i of [0, 1]) {
      await expectGround(page, iframes.nth(i), "note");
      await expectDefaults(iframes.nth(i), "dark");
    }
    await expectGround(page, iframes.nth(2), CARD);
    expect((await colorsIn(iframes.nth(2))).text).toEqual(CARD_TEXT);
    await expectGround(page, iframes.nth(3), WHITE);
    await expectDefaults(iframes.nth(3), "light");
    await expectGround(page, iframes.nth(4), DARK_ONLY);
  } finally {
    await context.close();
  }
});

test("127-2 changing the theme recolors open frames at once, without reloading a static frame or restarting a running one", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page, iframes } = await openFrames(browser, "light", "switch", [PLAIN, MEDIA_QUERY, RUNNING]);
  try {
    await page.getByRole("button", { name: "Run the scripts in this frame" }).click();
    await expect(page.getByRole("button", { name: "Stop the scripts in this frame" })).toBeVisible();
    await waitShown(iframes, 3);
    for (const i of [0, 1, 2]) {
      await expectGround(page, iframes.nth(i), WHITE);
      await expectDefaults(iframes.nth(i), "light");
      await (await frameOf(iframes.nth(i))).evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
    }
    const running = await frameOf(iframes.nth(2));
    const ticks = () => running.evaluate(() => (window as unknown as { ticks: number }).ticks);
    let last = await ticks();
    for (const theme of ["Dark", "Light"] as const) {
      await chooseTheme(page, theme);
      const dark = theme === "Dark";
      for (const i of [0, 1, 2]) {
        await expectGround(page, iframes.nth(i), i === 1 && dark ? DARK_ONLY : "note");
        await expectDefaults(iframes.nth(i), dark ? "dark" : "light");
        expect(await (await frameOf(iframes.nth(i))).evaluate(() => (window as unknown as { kept?: boolean }).kept), "the same document").toBe(true);
      }
      const now = await ticks();
      expect(now).toBeGreaterThan(last);
      last = now;
    }
  } finally {
    await context.close();
  }
});

test("127-3 public pages, version previews and presentations show a frame on their own dark background", async ({ browser }) => {
  test.setTimeout(150_000);
  const { context, page, note, title } = await openFrames(browser, "dark", "views", [PLAIN, CARD_SOURCE]);
  const visitors = await themedContext(browser, "dark");
  try {
    const published = await page.request.put(`/api/notes/${note.id}/public-link`);
    expect(published.status(), await published.text()).toBe(200);
    const { token } = (await published.json()) as { token: string };
    const visitor = await visitors.newPage();
    await visitor.goto(`/p/${token}`);
    const publicFrames = visitor.locator('[data-testid="public-note-editor"] [data-content-type="frame"] iframe');
    await waitShown(publicFrames, 2);
    await expectGround(visitor, publicFrames.nth(0), "note");
    await expectDefaults(publicFrames.nth(0), "dark");
    await expectGround(visitor, publicFrames.nth(1), CARD);

    await page.keyboard.press("Control+s");
    const save = page.getByRole("dialog", { name: "Save current version" });
    await save.getByLabel("Version name (optional)").fill("themed");
    await save.getByRole("button", { name: "Save", exact: true }).click();
    await expect(save).not.toBeVisible();
    await editorLocator(page).getByText("top", { exact: true }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" edited");
    await page.getByTestId("versions-bubble").click();
    await page.getByTestId("versions-panel").getByRole("button", { name: /^themed \(/ }).click();
    const previewFrames = page.locator('[data-testid^="diff-"] [data-content-type="frame"] iframe');
    await waitShown(previewFrames, 2);
    await expectGround(page, previewFrames.nth(0), "note");
    await expectDefaults(previewFrames.nth(0), "dark");

    await openNote(page, note, title);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Present" }).click();
    await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 15_000 });
    const slideFrames = page.locator(".kn-present [data-kn-frame] iframe");
    await waitShown(slideFrames, 2);
    const slide = page.locator(".reveal .slides section.present[data-kn-slide-id]");
    await expect(async () => {
      if ((await slide.locator("iframe").count()) === 0) await page.keyboard.press("ArrowRight");
      await expect(slide.locator("iframe")).toHaveCount(2, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expectGround(page, slideFrames.nth(0), "note");
    await expectDefaults(slideFrames.nth(0), "dark");
    await expectGround(page, slideFrames.nth(1), CARD);
  } finally {
    await visitors.close();
    await context.close();
  }
});

for (const scheme of ["light", "dark"] as const) {
  test(`127-4 frames in an exported HTML file follow the reader's system (${scheme})`, async ({ browser }) => {
    test.setTimeout(120_000);
    // The app is in the other theme, which must not reach the file.
    const { context, page } = await openFrames(browser, scheme === "dark" ? "light" : "dark", `export ${scheme}`, [PLAIN, CARD_SOURCE, OWN_SCHEME, RUNNING]);
    const reader = await browser.newContext({ viewport: { width: 1280, height: 1000 }, colorScheme: scheme });
    try {
      await page.getByRole("button", { name: "More", exact: true }).click();
      const exportItem = page.getByRole("menuitem", { name: "Export", exact: true });
      // A disabled placeholder without a submenu holds its place until the export menu has loaded.
      await expect(exportItem).toHaveAttribute("aria-haspopup", "menu");
      // By keyboard: the mouse jumping from the item to a submenu that is still being placed closes the submenu.
      await exportItem.press("ArrowRight");
      const htmlItem = page.getByRole("menuitem", { name: "HTML (standalone)" });
      const download = page.waitForEvent("download");
      await htmlItem.press("Enter");
      const file = await reader.newPage();
      await file.setContent(await readFile(await (await download).path(), "utf8"));
      const iframes = file.locator("iframe.kn-frame");
      await waitShown(iframes, 4);
      await expectGround(file, iframes.nth(0), "note");
      await expectDefaults(iframes.nth(0), scheme);
      await expectGround(file, iframes.nth(1), CARD);
      await expectGround(file, iframes.nth(2), WHITE);
      await file.getByRole("button", { name: "Run" }).click();
      await expect.poll(async () => (await frameOf(iframes.nth(3))).evaluate(() => (window as unknown as { ticks?: number }).ticks ?? 0)).toBeGreaterThan(0);
      await expectGround(file, iframes.nth(3), "note");
      await expectDefaults(iframes.nth(3), scheme);
    } finally {
      await reader.close();
      await context.close();
    }
  });
}

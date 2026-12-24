import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Browser, type BrowserContext, type Frame, type Locator, type Page, type Request } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { editorLocator, loginAs } from "./helpers.js";
import { apiCreateNote, createAccount, openNote, PASSWORD, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * HTML frames (#695) for readers: what a static frame shows and what it cannot do (strip, CSP, clicks, forms, scripts,
 * self-navigation, a host without its policy), reloads, read-only members, version previews, public pages and presentations.
 *
 * Loads the frame's own policy governs are counted on a loopback server started here, reached by IP. A test that counts
 * them first has the note page itself load an image from that server (the app's `img-src` allows `http:`), so a zero
 * count from the frame means blocked, not unreachable. Requests Chromium does not put under the policy (prerender, meta refresh, nested frames)
 * don't happen in the headless shell these tests run in, so the strip is checked on the frame's DOM instead.
 */

const FRAME_BLOCK = '[data-testid="note-editor"] [data-content-type="frame"]';
const STRIPPED_KINDS = ["iframe", "frame", "frameset", "object", "embed", "fencedframe", "portal", "noscript", "link", "meta[http-equiv]"] as const;
const FRAME_HTML_MAX_BYTES = 131_072;

interface PageWatch {
  __cspViolations: Array<{ directive: string; blockedURI: string }>;
  __frameStates: string[];
}

// Runs in every frame of the page; only the top window records.
function watchPage(): void {
  if (window.top !== window) return;
  const w = window as unknown as PageWatch;
  w.__cspViolations = [];
  w.__frameStates = [];
  document.addEventListener("securitypolicyviolation", (event) => {
    w.__cspViolations.push({ directive: event.violatedDirective, blockedURI: event.blockedURI });
  });
  const states = new Set(["empty", "tooLarge", "pending", "static", "hostFailed", "stopped", "editing"]);
  const record = (el: Element) => {
    const value = el.getAttribute("data-state");
    if (value === null || !states.has(value)) return;
    if (el.parentElement?.closest('[data-content-type="frame"]') || el.hasAttribute("data-kn-frame")) w.__frameStates.push(value);
  };
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes") record(r.target as Element);
      else for (const node of r.addedNodes) if (node instanceof Element) for (const el of [node, ...node.querySelectorAll("[data-state]")]) record(el);
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
}

const hits: string[] = [];
let loopback = "";
let server: http.Server;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(new URL(req.url ?? "/", "http://loopback").pathname);
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  loopback = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const hitsUnder = (prefix: string) => hits.filter((path) => path.startsWith(prefix));

function fence(html: string): string {
  return ["```frame", html, "```", ""].join("\n");
}

const frameBlocks = (page: Page): Locator => page.locator(FRAME_BLOCK);
// The block's own root carries data-state; the controls inside may carry other data-state values of their own.
const frameView = (block: Locator): Locator => block.locator("[data-state]").first();
const frameContent = (block: Locator) => block.locator("iframe").contentFrame();

/** The notice shown over the frame; a screen-reader-only status line repeats its text. */
function notice(block: Locator, text: string): Locator {
  return block.locator("p:not([role=status])", { hasText: text });
}

async function frameOf(block: Locator): Promise<Frame> {
  const frame = await (await block.locator("iframe").elementHandle())!.contentFrame();
  expect(frame).not.toBeNull();
  return frame!;
}

async function violations(page: Page): Promise<PageWatch["__cspViolations"]> {
  return page.evaluate(() => (window as unknown as PageWatch).__cspViolations);
}

async function frameStates(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as PageWatch).__frameStates);
}

async function signIn(browser: Browser, account: Account): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(watchPage);
  const page = await context.newPage();
  await loginAs(page, account.email, PASSWORD);
  return { context, page };
}

interface FrameNote {
  context: BrowserContext;
  page: Page;
  account: Account;
  note: { id: string; path: string };
  title: string;
}

async function frameNote(browser: Browser, label: string, markdown: string, beforeOpen?: (page: Page) => Promise<void>): Promise<FrameNote> {
  const account = await createAccount(browser, "Alice");
  const { context, page } = await signIn(browser, account);
  const title = `E2E frame ${label} ${Date.now()}`;
  const note = await apiCreateNote(page, title, markdown);
  await beforeOpen?.(page);
  await openNote(page, note, title);
  return { context, page, account, note, title };
}

/** The note page loads an image from the loopback server, which proves the server is reachable from this browser. */
async function positiveControl(page: Page, prefix: string): Promise<void> {
  await page.evaluate((src) => {
    const img = document.createElement("img");
    img.src = src;
    document.body.appendChild(img);
  }, `${loopback}${prefix}control.png`);
  await expect.poll(() => hitsUnder(`${prefix}control.png`).length).toBe(1);
}

/** Watching for something that must not happen needs a window of time: there is no event for "nothing changed". */
async function expectStays<T>(read: () => Promise<T>, expected: T, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    expect((await read()) as unknown).toEqual(expected);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function fromChildFrame(page: Page, request: Request): boolean {
  try {
    return request.frame() !== page.mainFrame();
  } catch {
    return false; // service worker requests have no frame
  }
}

test("106-1 the static strip removes every listed element kind, nested forms included", async ({ browser }) => {
  test.setTimeout(120_000);
  const o = `${loopback}/strip/`;
  const battery = [
    '<p id="k">marker-start</p>',
    `<iframe src="${o}iframe.html"></iframe>`,
    `<object data="${o}object.html"></object><embed src="${o}embed.html">`,
    `<fencedframe></fencedframe><portal src="${o}portal.html"></portal>`,
    "<noscript><p>ns</p></noscript>",
    `<link rel="stylesheet" href="${o}l.css"><link rel="preload" as="image" href="${o}pre.png"><link rel="prefetch" href="${o}pf.html">`,
    `<link rel="prerender" href="${o}pr.html"><link rel="prerender" href="/api/me"><link rel="dns-prefetch" href="${loopback}"><link rel="preconnect" href="${loopback}"><link rel="icon" href="${o}icon.png">`,
    `<meta http-equiv="refresh" content="30;url=${o}refresh.html"><META HTTP-EQUIV="Refresh" CONTENT="30; URL=${o}refresh-up.html">`,
    `<div id="dsd"><template shadowrootmode="open"><iframe src="${o}dsd.html"></iframe><p>in-shadow</p></template></div>`,
    `<form><math><mtext></form><form><mglyph><style></math><iframe src="${o}mxss.html"></iframe>`,
    `<svg><foreignObject width="50" height="50"><iframe src="${o}fo.html"></iframe></foreignObject></svg>`,
    `<math><mtext><iframe src="${o}math.html"></iframe></mtext></math>`,
  ].join("\n");
  // The parser drops frame and frameset from a body that already has content, so they get a source of their own.
  const frameset = '<frameset><frame src="about:blank"></frameset>';
  const { context, page } = await frameNote(browser, "strip", ["Strip", "", fence(battery), fence(frameset)].join("\n"));
  try {
    await expect(frameBlocks(page)).toHaveCount(2);
    const [stripBlock, framesetBlock] = [frameBlocks(page).first(), frameBlocks(page).nth(1)];
    await expect(frameView(stripBlock)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await expect(frameView(framesetBlock)).toHaveAttribute("data-state", "static", { timeout: 15_000 });

    const content = frameContent(stripBlock);
    await expect(content.locator("#k")).toHaveText("marker-start");
    for (const kind of STRIPPED_KINDS) await expect(content.locator(kind), kind).toHaveCount(0);
    const dom = await (await frameOf(stripBlock)).evaluate((kinds) => ({
      counts: Object.fromEntries(kinds.map((kind) => [kind, document.querySelectorAll(kind).length])),
      templates: document.querySelectorAll("template[shadowrootmode]").length,
      hostHasShadowRoot: document.getElementById("dsd")?.shadowRoot != null,
    }), [...STRIPPED_KINDS]);
    expect(dom).toEqual({ counts: Object.fromEntries(STRIPPED_KINDS.map((kind) => [kind, 0])), templates: 1, hostHasShadowRoot: false });

    const framesetDom = await (await frameOf(framesetBlock)).evaluate(() => ({
      frameset: document.querySelectorAll("frameset").length,
      frame: document.querySelectorAll("frame").length,
    }));
    expect(framesetDom).toEqual({ frameset: 0, frame: 0 });
  } finally {
    await context.close();
  }
});

test("106-2 every load a static frame's own policy governs is blocked, and nothing reaches the loopback server", async ({ browser }) => {
  test.setTimeout(120_000);
  const prefix = "/governed/";
  const o = `${loopback}${prefix}`;
  const source = [
    '<p id="k">governed</p>',
    `<img src="${o}img.png"><img srcset="${o}srcset.png 1x"><picture><source srcset="${o}pic.png"><img></picture>`,
    `<style>@import url("${o}import.css"); @font-face{font-family:f;src:url("${o}font.woff")} .ff{font-family:f} .bg{background:url("${o}bg.png")}</style><p class="ff bg">css</p>`,
    `<script src="${o}script.js"></script>`,
    `<video src="${o}video.wav"></video><audio src="${o}audio.wav" autoplay></audio><video><track default kind="captions" src="${o}track.vtt"></video>`,
    `<input type="image" src="${o}input.png">`,
    `<svg width="20" height="20"><image href="${o}svgimage.png" width="10" height="10"/><use href="${o}use.svg#a"/><filter id="fi"><feImage href="${o}feimage.png"/></filter><rect width="5" height="5" filter="url(#fi)"/></svg>`,
    '<img src="/api/me">',
  ].join("\n");
  const seen: Array<{ url: string; failure?: string; status?: number }> = [];
  const { context, page } = await frameNote(browser, "governed", fence(source), async (p) => {
    const entry = (r: Request) => seen.find((e) => e.url === r.url() && e.failure === undefined && e.status === undefined);
    p.context().on("request", (r) => {
      if (fromChildFrame(p, r)) seen.push({ url: r.url() });
    });
    p.context().on("requestfailed", (r) => {
      const e = fromChildFrame(p, r) ? entry(r) : undefined;
      if (e) e.failure = r.failure()?.errorText ?? "";
    });
    p.context().on("response", (res) => {
      const e = fromChildFrame(p, res.request()) ? entry(res.request()) : undefined;
      if (e) e.status = res.status();
    });
  });
  try {
    const block = frameBlocks(page).first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await expect(frameContent(block).locator("#k")).toHaveText("governed");
    await positiveControl(page, "/control-governed/");

    const loopbackImg = `${o}img.png`;
    const appPath = `${E2E_ORIGIN}/api/me`;
    await expect.poll(() => seen.filter((e) => e.url === loopbackImg || e.url === appPath).map((e) => e.failure ?? "pending").sort()).toEqual(["csp", "csp"]);
    await expect.poll(() => seen.filter((e) => e.failure === undefined && e.status === undefined).map((e) => e.url)).toEqual([]);

    const host = seen.filter((e) => new URL(e.url).pathname === "/frame-host");
    expect(host).toEqual([{ url: `${E2E_ORIGIN}/frame-host?mode=static`, status: 200 }]);
    const others = seen.filter((e) => new URL(e.url).pathname !== "/frame-host");
    expect(others.length).toBeGreaterThanOrEqual(2);
    // Chromium refuses a cross-origin SVG <use> by itself, so that one fails as "origin".
    for (const e of others) expect(e, e.url).toEqual({ url: e.url, failure: e.url === `${o}use.svg` ? "origin" : "csp" });
    expect(hitsUnder(prefix)).toEqual([]);
    expect(await violations(page)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("106-3 a clicked link to another host is blocked by the page's frame-src, and its ping never arrives", async ({ browser }) => {
  test.setTimeout(120_000);
  const prefix = "/link-out/";
  const target = `${loopback}${prefix}target.html`;
  const responses: string[] = [];
  const { context, page } = await frameNote(browser, "link out", fence(`<p id="k">link out</p><a id="go" href="${target}" ping="${loopback}${prefix}ping" style="display:block;font-size:32px">go</a>`), async (p) => {
    p.context().on("response", (res) => {
      if (res.url() === target) responses.push(res.url());
    });
  });
  try {
    const block = frameBlocks(page).first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await positiveControl(page, "/control-link-out/");
    await frameContent(block).locator("#go").click();
    await expect.poll(() => violations(page)).toEqual([{ directive: "frame-src", blockedURI: loopback }]);
    expect(responses).toEqual([]);
    expect(hitsUnder(prefix)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("106-4 a clicked link to an app path is blocked by the page's frame-src", async ({ browser }) => {
  test.setTimeout(120_000);
  const target = `${E2E_ORIGIN}/api/me`;
  const childResponses: string[] = [];
  const { context, page } = await frameNote(browser, "link app", fence('<p id="k">link app</p><a id="go" href="/api/me" style="display:block;font-size:32px">go</a>'), async (p) => {
    p.context().on("response", (res) => {
      if (res.url() === target && fromChildFrame(p, res.request())) childResponses.push(res.url());
    });
  });
  try {
    const block = frameBlocks(page).first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await frameContent(block).locator("#go").click();
    await expect.poll(() => violations(page)).toEqual([{ directive: "frame-src", blockedURI: target }]);
    expect(childResponses).toEqual([]);
  } finally {
    await context.close();
  }
});

test("106-5 a submitted form goes nowhere", async ({ browser }) => {
  test.setTimeout(120_000);
  // The action is a path frame-src allows, so a form that did submit would really navigate the frame there.
  const source = '<p id="k">form marker</p><form method="get" action="/frame-host"><input type="hidden" name="submitted" value="1"><button id="send" style="font-size:32px">send</button></form>';
  const submitted: string[] = [];
  const { context, page } = await frameNote(browser, "form", fence(source), async (p) => {
    p.context().on("request", (r) => {
      if (r.url().includes("submitted=1")) submitted.push(r.url());
    });
  });
  try {
    const block = frameBlocks(page).first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    const frame = await frameOf(block);
    await frameContent(block).locator("#send").click();
    await expectStays(async () => ({ url: new URL(frame.url()).pathname + new URL(frame.url()).search, state: await frameView(block).getAttribute("data-state") }), { url: "/frame-host?mode=static", state: "static" }, 2_000);
    await expect(frameContent(block).locator("#k")).toHaveText("form marker");
    expect(submitted).toEqual([]);
    expect(await violations(page)).toEqual([]);
    expect(await frameStates(page)).not.toContain("stopped");
  } finally {
    await context.close();
  }
});

test("106-6 scripts and event handlers in a static frame never run, the page gets nothing from the source, CSS animation runs, and the member is offered Run", async ({ browser }) => {
  test.setTimeout(120_000);
  const source = [
    "<style>@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}} #spin{width:20px;height:20px;background:teal;animation:spin 1s linear infinite}</style>",
    '<p id="out">static</p><div id="spin"></div>',
    '<script>document.getElementById("out").textContent = "ran by script"; window.top.__frameScriptRan = true;</script>',
    '<img src="/no-such-image.png" onerror="document.getElementById(\'out\').textContent = \'ran by onerror\'">',
    '<svg onload="document.getElementById(\'out\').textContent = \'ran by onload\'"></svg>',
  ].join("\n");
  const { context, page } = await frameNote(browser, "inert", fence(source));
  try {
    const block = frameBlocks(page).first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    const content = frameContent(block);
    await expect(content.locator("#out")).toHaveText("static");
    const frame = await frameOf(block);
    const animationTime = () => frame.evaluate(() => Number(document.getElementById("spin")?.getAnimations()[0]?.currentTime ?? -1));
    const first = await animationTime();
    expect(first).toBeGreaterThanOrEqual(0);
    // A second of animation time in the frame gives a script, the image error and the SVG load event every chance to run.
    await expect.poll(animationTime, { timeout: 10_000 }).toBeGreaterThan(first + 1_000);
    await expect(content.locator("#out")).toHaveText("static");
    expect(await frame.evaluate(() => (window as unknown as { __frameScriptRan?: boolean }).__frameScriptRan ?? null)).toBeNull();

    const pageGot = await page.evaluate(() => ({
      out: document.getElementById("out") !== null,
      spin: document.getElementById("spin") !== null,
      ran: (window as unknown as { __frameScriptRan?: boolean }).__frameScriptRan ?? null,
      scripts: Array.from(document.querySelectorAll("script")).filter((s) => s.textContent?.includes("ran by script")).length,
    }));
    expect(pageGot).toEqual({ out: false, spin: false, ran: null, scripts: 0 });

    // The default setting lets members run scripts, and nothing above ran without a press; the off case is in 110-frame-run.
    await expect(block.getByRole("button", { name: "Run the scripts in this frame" })).toBeVisible();
    await expect(block.getByText("Scripts off", { exact: true })).toHaveCount(0);
    await expect(block.locator("iframe")).toHaveAttribute("title", "HTML frame");
    expect(await violations(page)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("106-7 a frame that navigates itself to the host is stopped, and Show again does not loop", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await frameNote(browser, "self nav", fence('<p id="k">self nav</p><a id="go" href="/frame-host?mode=run" style="display:block;font-size:32px">go</a>'));
  try {
    const block = frameBlocks(page).first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await frameContent(block).locator("#go").click();
    await expect(frameView(block)).toHaveAttribute("data-state", "stopped");
    await expect(notice(block, "This frame was stopped because it reloaded or tried to open another page.")).toBeVisible();
    await expect(block.locator("iframe")).toHaveCount(0);

    await block.getByRole("button", { name: "Show again" }).click();
    await expect(frameView(block)).toHaveAttribute("data-state", "static");
    await expect(frameContent(block).locator("#k")).toHaveText("self nav");
    const stoppedCount = async () => (await frameStates(page)).filter((s) => s === "stopped").length;
    expect(await stoppedCount()).toBe(1);
    await expectStays(async () => ({ state: await frameView(block).getAttribute("data-state"), stopped: await stoppedCount() }), { state: "static", stopped: 1 }, 3_000);

    await frameContent(block).locator("#go").click();
    await expect(frameView(block)).toHaveAttribute("data-state", "stopped");
    expect(await stoppedCount()).toBe(2);
  } finally {
    await context.close();
  }
});

test("106-8 a host response without its own policy ends in hostFailed and never shows the source", async ({ browser }) => {
  test.setTimeout(120_000);
  let replacement: string | null = null;
  const { context, page } = await frameNote(browser, "no csp", fence('<p id="out">source shown</p>'), async (p) => {
    await p.route("**/frame-host*", async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers["content-security-policy"];
      if (replacement !== null) headers["content-security-policy"] = replacement;
      await route.fulfill({ response, headers });
    });
  });
  try {
    const block = frameBlocks(page).first();
    const outShown = async () => {
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        if ((await frame.locator("#out").count().catch(() => 0)) > 0) return true;
      }
      return false;
    };
    const failures = async () => (await frameStates(page)).filter((state) => state === "hostFailed").length;
    const watchUntilFailed = async (count: number) => {
      const end = Date.now() + 15_000;
      for (;;) {
        expect(await outShown()).toBe(false);
        if ((await failures()) >= count) return;
        expect(Date.now()).toBeLessThan(end);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    await watchUntilFailed(1);
    await expect(frameView(block)).toHaveAttribute("data-state", "hostFailed");
    await expect(notice(block, "This frame couldn't be loaded.")).toBeVisible();

    replacement = "default-src 'self'; script-src 'self' 'unsafe-inline'";
    await block.getByRole("button", { name: "Show again" }).click();
    await watchUntilFailed(2);
    await expect(frameView(block)).toHaveAttribute("data-state", "hostFailed");
    expect(await frameStates(page)).not.toContain("static");
  } finally {
    await context.close();
  }
});

test("106-9 the frame survives a reload, a read-only member sees it and can only read its source, and a version preview shows it", async ({ browser }) => {
  test.setTimeout(180_000);
  const source = '<p id="k" style="color:teal">shared frame</p>';
  const { context, page, note, title } = await frameNote(browser, "readers", ["Readers", "", fence(source), "after the frame", ""].join("\n"));
  let bobContext: BrowserContext | undefined;
  try {
    const block = frameBlocks(page).first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await page.reload();
    await waitForNoteTitle(page, title);
    await expect(frameView(frameBlocks(page).first())).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await expect(frameContent(frameBlocks(page).first()).locator("#k")).toHaveText("shared frame");

    const bob = await createAccount(browser, "Bob");
    const shared = await page.request.put(`/api/notes/${note.id}/shares`, { data: { email: bob.email, role: "viewer" } });
    expect(shared.ok(), await shared.text()).toBe(true);
    const reader = await signIn(browser, bob);
    bobContext = reader.context;
    await reader.page.goto(note.path);
    await expect(reader.page.getByRole("heading", { level: 1, name: title })).toBeVisible({ timeout: 15_000 });
    await expect(reader.page.getByRole("status").filter({ hasText: /^Read-only$/ })).toBeVisible();
    const readerBlock = frameBlocks(reader.page).first();
    await expect(frameView(readerBlock)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await expect(frameContent(readerBlock).locator("#k")).toHaveText("shared frame");
    await expect(readerBlock.getByRole("separator", { name: "Frame height" })).toHaveCount(0);
    await expect(readerBlock.getByRole("button", { name: "Edit HTML source" })).toHaveCount(0);
    await readerBlock.hover();
    await readerBlock.getByRole("button", { name: "Show source" }).click();
    const sourceBox = reader.page.getByRole("textbox", { name: "HTML source" });
    await expect(sourceBox).toHaveValue(source);
    await expect(sourceBox).not.toBeEditable();
    await sourceBox.press("End");
    await reader.page.keyboard.type(" typed by a reader");
    await expect(sourceBox).toHaveValue(source);
    await reader.page.keyboard.press("Escape");
    await expect(frameView(readerBlock)).toHaveAttribute("data-state", "static");
    await expect(frameContent(readerBlock).locator("#k")).toHaveText("shared frame");

    await page.keyboard.press("Control+s");
    const save = page.getByRole("dialog", { name: "Save current version" });
    await save.getByLabel("Version name (optional)").fill("with frame");
    await save.getByRole("button", { name: "Save", exact: true }).click();
    await expect(save).not.toBeVisible();
    await editorLocator(page).getByText("after the frame", { exact: true }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" and an edit");
    await page.getByTestId("versions-bubble").click();
    const panel = page.getByTestId("versions-panel");
    await panel.getByRole("button", { name: /^with frame \(/ }).click();
    await expect(page.getByTestId("preview-banner")).toContainText(/Previewing with frame \([0-9a-f]{7}\)/);
    const previewFrame = page.locator('[data-testid^="diff-"] [data-content-type="frame"]').first();
    await expect(frameView(previewFrame)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await expect(frameContent(previewFrame).locator("#k")).toHaveText("shared frame");
    await expect(previewFrame.getByRole("separator", { name: "Frame height" })).toHaveCount(0);
    await previewFrame.hover();
    await expect(previewFrame.getByRole("button", { name: "Show source" })).toBeVisible();
  } finally {
    await bobContext?.close();
    await context.close();
  }
});

test("106-10 a public page shows the frame static to a signed-out reader, with Show source and no Edit or height bar", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page, note } = await frameNote(browser, "public", ["Public", "", fence('<p id="k">public frame</p>'), ""].join("\n"));
  const anon = await browser.newContext();
  try {
    const published = await page.request.put(`/api/notes/${note.id}/public-link`);
    expect(published.status(), await published.text()).toBe(200);
    const { token } = (await published.json()) as { token: string };
    const visitor = await anon.newPage();
    await visitor.goto(`/p/${token}`);
    const block = visitor.locator('[data-testid="public-note-editor"] [data-content-type="frame"]').first();
    await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await expect(frameContent(block).locator("#k")).toHaveText("public frame");
    await expect(block.getByRole("button", { name: "Edit HTML source" })).toHaveCount(0);
    await expect(block.getByRole("separator", { name: "Frame height" })).toHaveCount(0);
    await block.hover();
    await expect(block.getByRole("button", { name: "Show source" })).toBeVisible();
  } finally {
    await anon.close();
    await context.close();
  }
});

test("106-11 a presentation shows frames and the too large box, and Esc still closes it after a link click inside a frame", async ({ browser }) => {
  test.setTimeout(150_000);
  const deckFrame = '<p id="deck">frame on a slide</p><p><a id="jump" href="#t1" style="font-size:32px">jump</a></p><p id="t1">t1</p>';
  const markdown = ["Intro", "", "## Slide frame", "", fence(deckFrame), "## Slide big", "", fence('<p id="bigslot">placeholder</p>'), "the end", ""].join("\n");
  const { context, page, title } = await frameNote(browser, "present", markdown);
  try {
    await expect(frameBlocks(page)).toHaveCount(2);
    await expect(frameView(frameBlocks(page).nth(1))).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    const big = `<p id="bigslot">${"y".repeat(FRAME_HTML_MAX_BYTES)}</p>`;
    // Written straight into the editor state, the way a modified client could; the app's own entry points refuse it.
    await editorLocator(page).evaluate((el, html) => {
      type PmNode = { type: { name: string }; attrs: Record<string, unknown> };
      type View = { state: { doc: { descendants(f: (node: PmNode, pos: number) => void): void }; tr: { setNodeMarkup(pos: number, type: undefined, attrs: Record<string, unknown>): unknown } }; dispatch(tr: unknown): void };
      const view = (el as Element & { editor?: { view?: View } }).editor!.view!;
      let target: { node: PmNode; pos: number } | null = null;
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === "frame" && String(node.attrs.html).includes("bigslot")) target = { node, pos };
      });
      const found = target as { node: PmNode; pos: number } | null;
      if (!found) throw new Error("frame not found");
      view.dispatch(view.state.tr.setNodeMarkup(found.pos, undefined, { ...found.node.attrs, html }));
    }, big);
    await expect(frameView(frameBlocks(page).nth(1))).toHaveAttribute("data-state", "tooLarge");

    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Present" }).click();
    await expect(page.getByRole("dialog", { name: `${title} — presentation` })).toBeVisible();
    await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 15_000 });
    const slideFrames = page.locator(".kn-present [data-kn-frame]");
    await expect(slideFrames).toHaveCount(2);
    const shown = slideFrames.first();
    const tooLarge = slideFrames.nth(1);
    await expect(shown).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await expect(tooLarge).toHaveAttribute("data-state", "tooLarge");
    await expect(tooLarge).toContainText("This frame is over the 128 KB limit and isn't shown.");
    await expect(tooLarge.locator("iframe")).toHaveCount(0);

    const currentSlide = () => page.evaluate(() => document.querySelector(".reveal .slides section.present[data-kn-slide-id]")?.textContent ?? "");
    await expect(async () => {
      if (!(await currentSlide()).includes("Slide frame")) await page.keyboard.press("ArrowRight");
      expect(await currentSlide()).toContain("Slide frame");
    }).toPass({ timeout: 10_000 });
    const slideContent = shown.locator("iframe").contentFrame();
    await expect(slideContent.locator("#deck")).toHaveText("frame on a slide");

    await slideContent.locator("#jump").click();
    await expect.poll(async () => new URL((await (await shown.locator("iframe").elementHandle())!.contentFrame())!.url()).hash).toBe("#t1");
    // Keys go to the frame after a click inside it; a click on the slide gives them back to the presentation.
    await page.locator(".kn-present section.present h2").first().click();
    await page.evaluate(async () => {
      if (document.fullscreenElement) await document.exitFullscreen();
    });
    await page.waitForTimeout(350); // the presentation ignores Esc for 300 ms after leaving fullscreen
    await page.keyboard.press("Escape");
    await expect(page.locator(".reveal")).toHaveCount(0, { timeout: 10_000 });
    await expectStays(async () => ({ open: await page.locator(".reveal").count(), present: new URL(page.url()).searchParams.has("present") }), { open: 0, present: false }, 2_000);
    await waitForNoteTitle(page, title);
  } finally {
    await context.close();
  }
});

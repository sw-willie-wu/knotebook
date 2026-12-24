import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, request as pwRequest, test, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page, type Request, type Route } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, adminNav, editorLocator, loginAs, openSiteAdmin, solidPng, waitForEditorSelection } from "./helpers.js";
import { apiCreateNote, createAccount, openNote, PASSWORD, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * Running scripts in HTML frames (#695): Run and Stop, what a running frame can and cannot reach, what ends a run, the
 * site setting (Content admin page, the host's answer, public pages), a self-navigation that must never run anything, and
 * Run in presentations (keys, overview, leaving a slide, closing, touch).
 *
 * Several tests change the site-wide setting, and later specs expect the default `members`: every test puts it back in
 * `afterEach`, and the file keeps its tests in order on one worker so no two of them hold the setting at once.
 * What a running frame reaches is counted on a loopback server started here; a test that counts first has the note page
 * load an image from it, so a zero count from the frame means blocked, not unreachable. Chromium lets a running script
 * reach other hosts through WebRTC, `<link rel=prerender>` and a script-made `<iframe>`; nothing here claims otherwise.
 */

test.describe.configure({ mode: "default" });

const FRAME_BLOCK = '[data-testid="note-editor"] [data-content-type="frame"]';
const PUBLIC_FRAME_BLOCK = '[data-testid="public-note-editor"] [data-content-type="frame"]';
const RUN_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; frame-ancestors 'self'; sandbox allow-scripts";
const STATIC_CSP =
  /^default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; script-src 'sha256-[A-Za-z0-9+/]+=*'; frame-ancestors 'self'; sandbox allow-scripts$/;
const SITE_OFF = "Scripts are turned off on this site.";

type Policy = "off" | "members" | "everyone";

interface PageWatch {
  __frameStates: string[];
  __deckStates: string[];
}

// Runs in every frame of the page; only the top window records.
function watchPage(): void {
  if (window.top !== window) return;
  const w = window as unknown as PageWatch;
  w.__frameStates = [];
  w.__deckStates = [];
  const states = new Set(["empty", "tooLarge", "pending", "static", "running", "hostFailed", "stopped", "editing"]);
  const record = (el: Element) => {
    const value = el.getAttribute("data-state");
    if (value === null || !states.has(value)) return;
    if (el.hasAttribute("data-kn-frame")) w.__deckStates.push(`${el.closest("[data-kn-slide-id]")?.getAttribute("data-kn-slide-id") ?? ""}:${value}`);
    else if (el.parentElement?.closest('[data-content-type="frame"]')) w.__frameStates.push(value);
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
let adminApi: APIRequestContext;
const PNG = solidPng(1, 1);

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://loopback").pathname;
    hits.push(path);
    // Permissive on purpose: if a frame's policy ever let a request out, the frame would see it succeed.
    const headers = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    if (path.endsWith(".png")) {
      res.writeHead(200, { ...headers, "content-type": "image/png" });
      res.end(PNG);
    } else {
      res.writeHead(200, { ...headers, "content-type": "text/plain" });
      res.end("ok");
    }
  });
  server.on("upgrade", (req, socket) => {
    hits.push(new URL(req.url ?? "/", "http://loopback").pathname);
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  loopback = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  adminApi = await pwRequest.newContext({ baseURL: E2E_ORIGIN });
  const login = await adminApi.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } });
  expect(login.status(), await login.text()).toBe(200);
});

test.afterEach(async () => {
  await setPolicy("members");
});

test.afterAll(async () => {
  await adminApi.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function setPolicy(frameScripts: Policy): Promise<void> {
  const res = await adminApi.patch("/api/admin/content-settings", { data: { frameScripts } });
  expect(res.status(), await res.text()).toBe(200);
  expect(await res.json()).toEqual({ frameScripts });
}

async function storedPolicy(): Promise<Policy> {
  const res = await adminApi.get("/api/admin/content-settings");
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { frameScripts: Policy }).frameScripts;
}

const hitsUnder = (prefix: string) => hits.filter((path) => path.startsWith(prefix));

function fence(html: string): string {
  return ["```frame", html, "```", ""].join("\n");
}

const frameBlocks = (page: Page): Locator => page.locator(FRAME_BLOCK);
// The block's own root carries data-state; the controls inside may carry other data-state values of their own.
const frameView = (block: Locator): Locator => block.locator("[data-state]").first();
const frameContent = (block: Locator) => block.locator("iframe").contentFrame();
const runButton = (block: Locator): Locator => block.getByRole("button", { name: "Run the scripts in this frame" });
const stopButton = (block: Locator): Locator => block.getByRole("button", { name: "Stop the scripts in this frame" });
const scriptsOffLabel = (block: Locator): Locator => block.getByText("Scripts off", { exact: true });
// A screen-reader-only status line repeats the text, so the visible label is the span.
const siteOffLabel = (block: Locator): Locator => block.locator("span").filter({ hasText: new RegExp(`^${SITE_OFF.replace(/\./g, "\\.")}$`) });

// The site admin modal hides the rest of the page from assistive technology, the toast region included, so role queries miss it.
function adminToast(page: Page, title: string): Locator {
  return page.getByText(title, { exact: true }).last();
}

// A request the page gave up on meanwhile (an element connected again, a cancelled query) can no longer be continued.
async function continueHeld(route: Route): Promise<void> {
  await route.continue().catch(() => undefined);
}

function notice(block: Locator, text: string): Locator {
  return block.locator("p:not([role=status])", { hasText: text });
}

async function frameStates(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as PageWatch).__frameStates);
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
  const title = `E2E frame run ${label} ${Date.now()}`;
  const note = await apiCreateNote(page, title, markdown);
  await beforeOpen?.(page);
  await openNote(page, note, title);
  return { context, page, account, note, title };
}

// With the setting not read yet, a frame also shows "Scripts off" and no Run, so negative checks wait for the answer first.
const configRead = (p: Page) => p.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/config" && r.ok());

async function expectStatic(block: Locator): Promise<void> {
  await expect(frameView(block)).toHaveAttribute("data-state", "static", { timeout: 30_000 });
}

/** Presses Run on a frame shown static and waits until its scripts run. */
async function run(block: Locator): Promise<void> {
  await expectStatic(block);
  await runButton(block).click();
  await expect(frameView(block)).toHaveAttribute("data-state", "running", { timeout: 30_000 });
}

/** The note page loads an image from the loopback server, which proves the server is reachable from this browser. */
async function positiveControl(page: Page, prefix: string): Promise<void> {
  await page.evaluate((src) => {
    const img = document.createElement("img");
    img.src = src;
    document.body.appendChild(img);
  }, `${loopback}${prefix}control.png`);
  await expect.poll(() => hitsUnder(`${prefix}control.png`).length, { timeout: 15_000 }).toBe(1);
}

function paragraph(page: Page, text: string): Locator {
  return editorLocator(page).locator(".bn-block-outer", { has: page.locator(".bn-inline-content", { hasText: new RegExp(`^${text}`) }) }).last();
}

async function typeAtEndOf(page: Page, text: string, typed: string): Promise<void> {
  await paragraph(page, text).locator(".bn-inline-content").click();
  await page.keyboard.press("End");
  await waitForEditorSelection(page);
  await page.keyboard.type(typed);
}

/** An executable source whose script and image error handler each write "ran" over the text they start with. */
const RAN_SOURCE = [
  '<p id="out">static</p><p id="ev">static</p>',
  '<script>document.getElementById("out").textContent = "ran"; console.log("frame-console-check");</script>',
  '<img src="data:," onerror="document.getElementById(\'ev\').textContent = \'ran\'">',
].join("");

test("110-1 Run appears only for executable source and only once the frame is shown; Run runs the script and the event handler, Stop returns to static", async ({ browser }) => {
  test.setTimeout(120_000);
  const held: Route[] = [];
  let holding = true;
  let configAnswers = 0;
  const consoleTexts: string[] = [];
  const markdown = ["Run and stop", "", fence('<p id="plain">plain frame</p>'), fence(RAN_SOURCE)].join("\n");
  const { context, page } = await frameNote(browser, "run stop", markdown, async (p) => {
    p.on("console", (message) => consoleTexts.push(message.text()));
    p.on("response", (res) => {
      if (new URL(res.url()).pathname === "/api/auth/config" && res.ok()) configAnswers += 1;
    });
    await p.route("**/frame-host?mode=static*", async (route) => {
      if (holding) held.push(route);
      else await route.continue();
    });
  });
  try {
    await expect(frameBlocks(page)).toHaveCount(2);
    const [plain, executable] = [frameBlocks(page).first(), frameBlocks(page).nth(1)];
    // Both frames' documents are held, and the setting is known, before either frame is shown.
    await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => configAnswers, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(frameView(executable)).toHaveAttribute("data-state", "pending");
    await expect(scriptsOffLabel(executable)).toHaveCount(0);
    await expectStays(async () => ({ state: await frameView(executable).getAttribute("data-state"), run: await runButton(executable).count() }), { state: "pending", run: 0 }, 1_500);
    holding = false;
    for (const route of held.splice(0)) await continueHeld(route);

    await expectStatic(plain);
    await expectStatic(executable);
    await expect(runButton(executable)).toBeVisible();
    await expect(runButton(plain)).toHaveCount(0);
    await expect(scriptsOffLabel(plain)).toHaveCount(0);
    await expect(frameContent(plain).locator("#plain")).toHaveText("plain frame");
    const content = frameContent(executable);
    await expect(content.locator("#out")).toHaveText("static");
    await expect(content.locator("#ev")).toHaveText("static");
    expect(consoleTexts).not.toContain("frame-console-check");

    await runButton(executable).click();
    await expect(frameView(executable)).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    await expect(content.locator("#out")).toHaveText("ran");
    await expect(content.locator("#ev")).toHaveText("ran");
    await expect.poll(() => consoleTexts.filter((text) => text === "frame-console-check").length).toBe(1);
    const iframe = executable.locator("iframe");
    await expect(iframe).toHaveAttribute("src", "/frame-host?mode=run");
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    await expect(iframe).toHaveAttribute("title", "HTML frame");
    await expect(runButton(executable)).toHaveCount(0);
    await expect(executable.getByRole("status")).toHaveText("Scripts running");

    await stopButton(executable).click();
    await expectStatic(executable);
    await expect(content.locator("#out")).toHaveText("static");
    await expect(content.locator("#ev")).toHaveText("static");
    await expect(iframe).toHaveAttribute("src", "/frame-host?mode=static");
    await expect(stopButton(executable)).toHaveCount(0);
    await expect(runButton(executable)).toBeVisible();
    await expect(executable.getByRole("status")).toHaveText("Scripts stopped");
    expect(await frameStates(page)).not.toContain("stopped");
  } finally {
    await context.close();
  }
});

test("110-2 a running frame's fetch, XHR, image and WebSocket requests and its call to the app's API are all refused", async ({ browser }) => {
  test.setTimeout(120_000);
  const prefix = "/run-net/";
  const o = `${loopback}${prefix}`;
  const ws = `${loopback.replace(/^http/, "ws")}${prefix}`;
  const source = [
    '<p id="out">pending</p>',
    "<script>",
    "(async () => {",
    "  const results = {};",
    "  const settle = async (name, attempt) => { try { await attempt(); results[name] = \"ok\"; } catch (e) { results[name] = \"err\"; } };",
    `  await settle("fetch", () => fetch("${o}r-fetch"));`,
    `  await settle("xhr", () => new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open("GET", "${o}r-xhr"); x.onload = resolve; x.onerror = reject; x.send(); }));`,
    `  await settle("image", () => new Promise((resolve, reject) => { const i = new Image(); i.onload = resolve; i.onerror = reject; i.src = "${o}r-image.png"; }));`,
    `  await settle("webSocket", () => new Promise((resolve, reject) => { const s = new WebSocket("${ws}r-ws"); s.onopen = resolve; s.onerror = reject; }));`,
    '  await settle("appApi", () => fetch("/api/me").then((r) => { if (!r.ok) throw new Error(String(r.status)); }));',
    "  document.getElementById(\"out\").textContent = JSON.stringify(results);",
    "})();",
    "</script>",
  ].join("\n");
  const appApi = `${E2E_ORIGIN}/api/me`;
  const appApiSeen: Array<{ failure?: string; status?: number }> = [];
  const { context, page } = await frameNote(browser, "network", fence(source), async (p) => {
    const pending = new Map<Request, { failure?: string; status?: number }>();
    p.context().on("request", (r) => {
      if (r.url() !== appApi || !fromChildFrame(p, r)) return;
      const entry = {};
      pending.set(r, entry);
      appApiSeen.push(entry);
    });
    p.context().on("requestfailed", (r) => {
      const entry = pending.get(r);
      if (entry) entry.failure = r.failure()?.errorText ?? "";
    });
    p.context().on("response", (res) => {
      const entry = pending.get(res.request());
      if (entry) entry.status = res.status();
    });
  });
  try {
    const block = frameBlocks(page).first();
    await run(block);
    await expect(frameContent(block).locator("#out")).not.toHaveText("pending", { timeout: 15_000 });
    const results = JSON.parse((await frameContent(block).locator("#out").textContent()) ?? "{}") as Record<string, string>;
    expect(results).toEqual({ fetch: "err", xhr: "err", image: "err", webSocket: "err", appApi: "err" });

    await positiveControl(page, "/control-run-net/");
    // The policy refuses /api/me before a request exists, so there may be none at all; any there is must end refused.
    await expect.poll(() => appApiSeen.filter((e) => e.failure === undefined && e.status === undefined).length).toBe(0);
    for (const entry of appApiSeen) expect(entry).toEqual({ failure: "csp" });
    expect(hitsUnder(prefix)).toEqual([]);
    await expect(frameView(block)).toHaveAttribute("data-state", "running");
  } finally {
    await context.close();
  }
});

test("110-2b a running frame cannot read the app's cookies, storage or page, navigate the page or open popups", async ({ browser }) => {
  test.setTimeout(120_000);
  const source = [
    '<p id="out">pending</p>',
    "<script>",
    "const results = {};",
    "const attempt = (name, read) => { try { results[name] = \"value:\" + String(read()); } catch (e) { results[name] = e && e.name; } };",
    'attempt("cookie", () => document.cookie);',
    'attempt("localStorage", () => window.localStorage.length);',
    'attempt("parentDocument", () => window.parent.document.title);',
    "results.origin = self.origin;",
    `attempt("topNavigation", () => { window.top.location = "${E2E_ORIGIN}/"; return "assigned"; });`,
    `attempt("popup", () => window.open("${E2E_ORIGIN}/") === null ? "null" : "window");`,
    "document.getElementById(\"out\").textContent = JSON.stringify(results);",
    "</script>",
  ].join("\n");
  const popups: string[] = [];
  const { context, page } = await frameNote(browser, "isolation", fence(source));
  context.on("page", (p) => popups.push(p.url()));
  try {
    const block = frameBlocks(page).first();
    const url = page.url();
    const pages = context.pages().length;
    await run(block);
    await expect(frameContent(block).locator("#out")).not.toHaveText("pending", { timeout: 15_000 });
    const results = JSON.parse((await frameContent(block).locator("#out").textContent()) ?? "{}") as Record<string, string>;
    expect(results).toEqual({
      cookie: "SecurityError",
      localStorage: "SecurityError",
      parentDocument: "SecurityError",
      origin: "null",
      topNavigation: "SecurityError",
      popup: "value:null",
    });
    await expectStays(async () => ({ url: page.url(), pages: context.pages().length, popups: popups.length }), { url, pages, popups: 0 }, 1_000);
    await expect(frameView(block)).toHaveAttribute("data-state", "running");
  } finally {
    await context.close();
  }
});

test("110-3 a second context editing the source returns the running frame to static, loads nothing in run mode, and the new script does not run", async ({ browser }) => {
  test.setTimeout(150_000);
  const second = '<p id="out">second source</p><script>document.getElementById("out").textContent = "second ran";</script>';
  const runRequests: Array<{ url: string; at: number }> = [];
  const { context, page, account } = await frameNote(browser, "remote edit", ["Remote edit", "", fence(RAN_SOURCE)].join("\n"), async (p) => {
    p.on("request", (r) => {
      if (r.url().includes("/frame-host?mode=run")) runRequests.push({ url: r.url(), at: Date.now() });
    });
  });
  let other: BrowserContext | undefined;
  try {
    const block = frameBlocks(page).first();
    await run(block);
    await expect(frameContent(block).locator("#out")).toHaveText("ran");
    expect(runRequests.length).toBeGreaterThanOrEqual(1);

    const editor = await signIn(browser, account);
    other = editor.context;
    await editor.page.goto(page.url());
    await waitForNoteTitle(editor.page, await page.getByLabel("Note title").inputValue());
    const otherBlock = frameBlocks(editor.page).first();
    await expectStatic(otherBlock);
    await otherBlock.hover();
    await otherBlock.getByRole("button", { name: "Edit HTML source" }).click();
    const sourceBox = editor.page.getByRole("textbox", { name: "HTML source" });
    await sourceBox.fill(second);
    const editedAt = Date.now();
    await editor.page.keyboard.press("Escape");

    await expect(frameContent(block).locator("#out")).toHaveText("second source", { timeout: 15_000 });
    await expectStatic(block);
    await expectStays(
      async () => ({ state: await frameView(block).getAttribute("data-state"), out: await frameContent(block).locator("#out").textContent() }),
      { state: "static", out: "second source" },
      2_000,
    );
    expect(runRequests.filter((r) => r.at >= editedAt)).toEqual([]);
    expect(await frameStates(page)).not.toContain("stopped");
    await expect(runButton(block)).toBeVisible();
  } finally {
    await other?.close();
    await context.close();
  }
});

test("110-4 a running frame that navigates itself to the host is stopped", async ({ browser }) => {
  test.setTimeout(120_000);
  const source = '<p id="out">static</p><script>document.getElementById("out").textContent = "ran";</script><button id="go" style="font-size:32px" onclick="location.href = \'/frame-host?mode=run\'">go</button>';
  const { context, page } = await frameNote(browser, "run self nav", fence(source));
  try {
    const block = frameBlocks(page).first();
    await run(block);
    await expect(frameContent(block).locator("#out")).toHaveText("ran");
    await frameContent(block).locator("#go").click();
    await expect(frameView(block)).toHaveAttribute("data-state", "stopped", { timeout: 15_000 });
    await expect(notice(block, "This frame was stopped because it reloaded or tried to open another page.")).toBeVisible();
    await expect(block.locator("iframe")).toHaveCount(0);
    await expect(stopButton(block)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("110-5 a running frame keeps running while the reader and a second context type above it and while its height changes", async ({ browser }) => {
  test.setTimeout(150_000);
  const source = [
    '<p id="boot"></p><p id="count">0</p>',
    '<script>document.getElementById("boot").textContent = String(Math.random()); let n = 0; setInterval(() => { document.getElementById("count").textContent = String(++n); }, 50);</script>',
  ].join("");
  const { context, page, account } = await frameNote(browser, "keeps running", ["above", "", fence(source), "below", ""].join("\n"));
  let other: BrowserContext | undefined;
  try {
    const block = frameBlocks(page).first();
    await run(block);
    const content = frameContent(block);
    await expect(content.locator("#boot")).not.toHaveText("");
    const boot = await content.locator("#boot").textContent();
    const statesAtRun = (await frameStates(page)).length;
    const count = async () => Number(await content.locator("#count").textContent());
    let last = await count();
    const check = async (step: string) => {
      await expect(frameView(block), step).toHaveAttribute("data-state", "running");
      await expect(content.locator("#boot"), step).toHaveText(boot!);
      const before = last;
      await expect.poll(count, { message: step }).toBeGreaterThan(before);
      last = await count();
      expect((await frameStates(page)).slice(statesAtRun).filter((s) => s !== "running"), step).toEqual([]);
    };

    await typeAtEndOf(page, "above", " typed by the reader");
    await expect(paragraph(page, "above")).toContainText("above typed by the reader");
    await check("the reader typing above");

    const editor = await signIn(browser, account);
    other = editor.context;
    await editor.page.goto(page.url());
    await waitForNoteTitle(editor.page, await page.getByLabel("Note title").inputValue());
    await typeAtEndOf(editor.page, "above typed by the reader", " and by another tab");
    await expect(paragraph(page, "above")).toContainText("above typed by the reader and by another tab", { timeout: 15_000 });
    await check("a second context typing above");

    const bar = block.getByRole("separator", { name: "Frame height" });
    await expect(bar).toHaveAttribute("aria-valuenow", "320");
    await bar.focus();
    await page.keyboard.press("ArrowUp");
    await expect(bar).toHaveAttribute("aria-valuenow", "336");
    await expect(block.locator("[data-frame-box]")).toHaveCSS("height", "336px");
    await check("a height change");
  } finally {
    await other?.close();
    await context.close();
  }
});

test("110-6 dragging a neighbouring block above a running frame returns it to static, not stopped", async ({ browser }) => {
  test.setTimeout(150_000);
  const { context, page } = await frameNote(browser, "drag", ["above", "", fence(RAN_SOURCE), "below", "", "neighbour", ""].join("\n"));
  try {
    const block = frameBlocks(page).first();
    await run(block);
    await expect(frameContent(block).locator("#out")).toHaveText("ran");
    await dragBlock(page, paragraph(page, "neighbour"), paragraph(page, "above"));
    await expect.poll(() => blockOrder(page)).toEqual(["above", "neighbour", "frame", "below"]);
    await expectStatic(block);
    await expect(frameContent(block).locator("#out")).toHaveText("static", { timeout: 15_000 });
    await expect(runButton(block)).toBeVisible();
    expect(await frameStates(page)).not.toContain("stopped");
  } finally {
    await context.close();
  }
});

test("110-7 setting off before Run's own request is answered gives no run frame", async ({ browser }) => {
  test.setTimeout(120_000);
  const held: Route[] = [];
  const runRequests: string[] = [];
  const { context, page } = await frameNote(browser, "race", fence(RAN_SOURCE), async (p) => {
    p.on("request", (r) => {
      if (r.url().includes("/frame-host?mode=run")) runRequests.push(r.url());
    });
  });
  try {
    const block = frameBlocks(page).first();
    await expectStatic(block);
    await expect(runButton(block)).toBeVisible();
    await page.route("**/api/auth/config", (route) => {
      held.push(route);
    });
    await runButton(block).click();
    await expect.poll(() => held.length, { message: "Run asks for the setting again", timeout: 10_000 }).toBeGreaterThan(0);
    await setPolicy("off");
    for (const route of held.splice(0)) await continueHeld(route);
    await page.unroute("**/api/auth/config");

    await expect(runButton(block)).toHaveCount(0, { timeout: 10_000 });
    await expect(scriptsOffLabel(block)).toBeVisible();
    await expectStays(async () => ({ state: await frameView(block).getAttribute("data-state"), out: await frameContent(block).locator("#out").textContent() }), { state: "static", out: "static" }, 1_500);
    expect(runRequests).toEqual([]);
    expect(await frameStates(page)).not.toContain("running");
  } finally {
    await context.close();
  }
});

test("110-8 a run request the host answers static shows the site-off note and no Run", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await frameNote(browser, "host static", fence(RAN_SOURCE), async (p) => {
    await p.route("**/frame-host?mode=run*", async (route) => {
      const response = await route.fetch({ url: route.request().url().replace("mode=run", "mode=static") });
      await route.fulfill({ response });
    });
  });
  try {
    const block = frameBlocks(page).first();
    await expectStatic(block);
    await runButton(block).click();
    await expect(siteOffLabel(block)).toBeVisible({ timeout: 15_000 });
    await expectStatic(block);
    await expect(block.getByRole("status")).toHaveText(SITE_OFF);
    await expect(runButton(block)).toHaveCount(0);
    await expect(stopButton(block)).toHaveCount(0);
    await expect(block.locator("iframe")).toHaveAttribute("src", "/frame-host?mode=run");
    await expectStays(async () => frameContent(block).locator("#out").textContent(), "static", 1_000);
    expect(await frameStates(page)).not.toContain("running");
  } finally {
    await context.close();
  }
});

test("110-9 setting off: no Run after a reload, and the host serves the static policy for mode=run", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page, title } = await frameNote(browser, "off", fence(RAN_SOURCE));
  try {
    const block = frameBlocks(page).first();
    await expectStatic(block);
    await expect(runButton(block)).toBeVisible();
    const runWhileMembers = await page.request.get("/frame-host?mode=run");
    expect(runWhileMembers.headers()["content-security-policy"]).toBe(RUN_CSP);

    await setPolicy("off");
    const offConfig = configRead(page);
    await page.reload();
    await offConfig;
    await waitForNoteTitle(page, title);
    const reloaded = frameBlocks(page).first();
    await expectStatic(reloaded);
    await expect(scriptsOffLabel(reloaded)).toBeVisible();
    await expect(scriptsOffLabel(reloaded)).toHaveAttribute("title", "Scripts in this frame don't run here.");
    await expect(reloaded.locator("iframe")).toHaveAttribute("title", "HTML frame — scripts don't run here");
    await expect(runButton(reloaded)).toHaveCount(0);
    await expect(frameContent(reloaded).locator("#out")).toHaveText("static");

    const staticAnswer = await page.request.get("/frame-host?mode=static");
    const runAnswer = await page.request.get("/frame-host?mode=run");
    expect(runAnswer.status()).toBe(200);
    const staticCsp = staticAnswer.headers()["content-security-policy"];
    expect(staticCsp).toMatch(STATIC_CSP);
    expect(runAnswer.headers()["content-security-policy"]).toBe(staticCsp);
    expect(await runAnswer.text()).toContain('<html data-mode="static">');
  } finally {
    await context.close();
  }
});

test("110-10 public page: a signed-out visitor and a signed-in one get no Run with members; with everyone a visitor can run the frame", async ({ browser }) => {
  test.setTimeout(150_000);
  const { context, page, note } = await frameNote(browser, "public", ["Public", "", fence(RAN_SOURCE)].join("\n"));
  const anon = await browser.newContext();
  let bobContext: BrowserContext | undefined;
  try {
    const published = await page.request.put(`/api/notes/${note.id}/public-link`);
    expect(published.status(), await published.text()).toBe(200);
    const { token } = (await published.json()) as { token: string };

    const visitor = await anon.newPage();
    const anonConfig = configRead(visitor);
    await visitor.goto(`/p/${token}`);
    await anonConfig;
    const anonBlock = visitor.locator(PUBLIC_FRAME_BLOCK).first();
    await expectStatic(anonBlock);
    await expect(scriptsOffLabel(anonBlock)).toBeVisible();
    await expect(runButton(anonBlock)).toHaveCount(0);

    const bob = await createAccount(browser, "Bob");
    const signedIn = await signIn(browser, bob);
    bobContext = signedIn.context;
    const bobConfig = configRead(signedIn.page);
    await signedIn.page.goto(`/p/${token}`);
    await bobConfig;
    const bobBlock = signedIn.page.locator(PUBLIC_FRAME_BLOCK).first();
    await expectStatic(bobBlock);
    await expect(scriptsOffLabel(bobBlock)).toBeVisible();
    await expect(runButton(bobBlock)).toHaveCount(0);

    await setPolicy("everyone");
    await visitor.reload();
    const everyoneBlock = visitor.locator(PUBLIC_FRAME_BLOCK).first();
    await expectStatic(everyoneBlock);
    await expect(runButton(everyoneBlock)).toBeVisible();
    await expect(frameContent(everyoneBlock).locator("#out")).toHaveText("static");
    await run(everyoneBlock);
    await expect(frameContent(everyoneBlock).locator("#out")).toHaveText("ran");
  } finally {
    await bobContext?.close();
    await anon.close();
    await context.close();
  }
});

test("110-11 the Content admin page switches the setting", async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    await openSiteAdmin(page);
    await adminNav(page, "Content");
    const group = page.getByRole("radiogroup", { name: "Scripts in HTML frames" });
    await expect(group.getByRole("radio", { name: "Signed-in members can run them" })).toBeChecked();
    const off = group.getByRole("radio", { name: "Never run" });
    // Not check(): the controlled radio shows the stored value again until the save is pending, which check() reads as a failed click.
    await off.click();
    await expect(off).toBeChecked();
    await expect(adminToast(page, "Content settings saved")).toBeVisible();
    const config = await page.request.get("/api/auth/config");
    expect(((await config.json()) as { frameScripts?: string }).frameScripts).toBe("off");
    expect(await storedPolicy()).toBe("off");
  } finally {
    await context.close();
  }
});

test("110-12 a static frame whose link loads the host in run mode is stopped and its script never runs", async ({ browser }) => {
  test.setTimeout(120_000);
  const consoleTexts: string[] = [];
  const source = '<p id="k">static link</p><script>console.log("frame-promoted-script-ran");</script><a id="go" href="/frame-host?mode=run" style="display:block;font-size:32px">go</a>';
  const { context, page } = await frameNote(browser, "static to run", fence(source), async (p) => {
    p.on("console", (message) => consoleTexts.push(message.text()));
  });
  try {
    const block = frameBlocks(page).first();
    await expectStatic(block);
    await expect(runButton(block)).toBeVisible();
    await frameContent(block).locator("#go").click();
    await expect(frameView(block)).toHaveAttribute("data-state", "stopped", { timeout: 15_000 });
    await expect(block.locator("iframe")).toHaveCount(0);
    await expectStays(async () => ({ state: await frameView(block).getAttribute("data-state"), ran: consoleTexts.includes("frame-promoted-script-ran") }), { state: "stopped", ran: false }, 1_500);
    expect(await frameStates(page)).not.toContain("running");
  } finally {
    await context.close();
  }
});

test("110-13 the Content page by keyboard: one tab stop that Tab leaves for the next control in the dialog, Esc closes it, arrow keys save and survive a reload, a held save keeps its choice, a failed save reverts, and an open note tab refuses Run once it asks again", async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(watchPage);
  try {
    // An admin's note tab opened while the setting is members, left open in the same browser.
    const noteTab = await context.newPage();
    await loginAs(noteTab, ADMIN.email, ADMIN.password);
    const title = `E2E frame run open tab ${Date.now()}`;
    const note = await apiCreateNote(noteTab, title, fence(RAN_SOURCE));
    await openNote(noteTab, note, title);
    const noteBlock = frameBlocks(noteTab).first();
    await expectStatic(noteBlock);
    await expect(runButton(noteBlock)).toBeVisible();

    const page = await context.newPage();
    await page.goto("/");
    await openSiteAdmin(page);
    await adminNav(page, "Content");
    await expect(page.getByRole("heading", { name: "Content", level: 1 })).toBeVisible();
    const group = page.getByRole("radiogroup", { name: "Scripts in HTML frames" });
    const off = group.getByRole("radio", { name: "Never run" });
    const members = group.getByRole("radio", { name: "Signed-in members can run them" });
    const everyone = group.getByRole("radio", { name: "Visitors of public pages can run them too" });
    await expect(members).toBeChecked();

    // A click on the group's label sets where Tab starts, without choosing anything. The first radio is skipped for the checked one.
    await page.getByText("Scripts in HTML frames", { exact: true }).click();
    await page.keyboard.press("Tab");
    await expect(members).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    for (const radio of [off, members, everyone]) await expect(radio).not.toBeFocused();
    await page.keyboard.press("Tab");
    await expect(members).toBeFocused();

    const dialog = page.getByRole("dialog", { name: "Site admin" });
    const focusedInDialog = () => dialog.evaluate((el) => el !== document.activeElement && el.contains(document.activeElement));
    await page.keyboard.press("Tab");
    for (const radio of [off, members, everyone]) await expect(radio).not.toBeFocused();
    await expect.poll(focusedInDialog).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await expect(members).toBeFocused();
    const close = dialog.getByRole("button", { name: "Close" });
    for (let i = 0; i < 15 && !(await close.evaluate((el) => el === document.activeElement)); i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await focusedInDialog()).toBe(true);
    }
    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.goto("/admin/content");
    await expect(members).toBeChecked({ timeout: 15_000 });
    await members.focus();

    await page.keyboard.press("ArrowDown");
    await expect(adminToast(page, "Content settings saved")).toBeVisible();
    await expect(everyone).toBeChecked();
    await expect.poll(storedPolicy).toBe("everyone");
    await page.reload();
    await expect(everyone).toBeChecked({ timeout: 15_000 });

    const heldPatches: Route[] = [];
    await page.route("**/api/admin/content-settings", async (route) => {
      if (route.request().method() === "PATCH") heldPatches.push(route);
      else await route.continue();
    });
    await everyone.focus();
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => heldPatches.length).toBe(1);
    await expect(members).toBeChecked();
    await expect(group).toHaveAttribute("aria-busy", "true");
    await page.keyboard.press("ArrowUp");
    await expect(members).toBeChecked();
    await expect(off).not.toBeChecked();
    expect(heldPatches).toHaveLength(1);
    await heldPatches[0]!.continue();
    await page.unroute("**/api/admin/content-settings");
    await expect(group).toHaveAttribute("aria-busy", "false");
    await expect(members).toBeChecked();
    await expect.poll(storedPolicy).toBe("members");

    await page.route("**/api/admin/content-settings", async (route) => {
      if (route.request().method() === "PATCH") await route.fulfill({ status: 500, json: { error: { code: "internal", message: "Internal server error." } } });
      else await route.continue();
    });
    await members.focus();
    await page.keyboard.press("ArrowUp");
    await expect(adminToast(page, "Something went wrong. Please try again.")).toBeVisible();
    await expect(members).toBeChecked();
    await expect(off).not.toBeChecked();
    expect(await storedPolicy()).toBe("members");
    await page.unroute("**/api/admin/content-settings");

    await off.click();
    await expect(off).toBeChecked();
    await expect.poll(storedPolicy).toBe("off");

    // The open tab still shows what it read when the note opened: it asks again when Run is pressed.
    await expect(runButton(noteBlock)).toBeVisible();
    await runButton(noteBlock).click();
    await expect(runButton(noteBlock)).toHaveCount(0, { timeout: 10_000 });
    await expect(scriptsOffLabel(noteBlock)).toBeVisible();
    await expectStays(async () => frameView(noteBlock).getAttribute("data-state"), "static", 1_000);
    await expect(frameContent(noteBlock).locator("#out")).toHaveText("static");
    expect(await frameStates(noteTab)).not.toContain("running");
  } finally {
    await context.close();
  }
});

/** Top-level blocks: a frame as "frame", any other block as its own text. */
async function blockOrder(page: Page): Promise<string[]> {
  return editorLocator(page).evaluate((root) =>
    Array.from(root.querySelectorAll(":scope > .bn-block-group > .bn-block-outer")).map((outer) => {
      const content = outer.querySelector(":scope > .bn-block > .bn-block-content, :scope > .bn-block > * > .bn-block-content");
      if (content?.getAttribute("data-content-type") === "frame") return "frame";
      return (content?.textContent ?? "").trim();
    }),
  );
}

/** Drags `source` by its side-menu handle and drops it below `target`. */
async function dragBlock(page: Page, source: Locator, target: Locator): Promise<void> {
  const handle = page.getByRole("button", { name: "Open block menu" });
  await expect(async () => {
    // The side menu follows pointer movement, so leave the block first.
    await page.mouse.move(0, 0);
    await source.hover();
    await expect(handle).toBeVisible({ timeout: 1_000 });
    const menu = (await page.locator(".bn-side-menu").boundingBox())!;
    const box = (await source.boundingBox())!;
    expect(menu.y < box.y + box.height && box.y < menu.y + menu.height).toBe(true);
  }).toPass({ timeout: 10_000 });
  const h = (await handle.boundingBox())!;
  const t = (await target.boundingBox())!;
  const end = { x: t.x + t.width / 2, y: t.y + t.height * 0.75 };
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 + 10, h.y + h.height / 2 + 10, { steps: 5 });
  await page.mouse.move(end.x, end.y, { steps: 15 });
  await page.mouse.move(end.x + 2, end.y);
  await page.mouse.up();
}

const DECK_RUN = 'button.kn-present-frame-run[aria-label="Run the scripts in this frame"]';
const DECK_STOP = 'button.kn-present-frame-run[aria-label="Stop the scripts in this frame"]';

/** Writes "ran" and counts up, logging each count, so a frame that keeps running is seen even after it leaves the screen. */
function countingSource(name: string): string {
  return `<p id="out">static</p><p id="count">0</p><script>document.getElementById("out").textContent = "ran"; let n = 0; setInterval(() => { document.getElementById("count").textContent = String(++n); console.log("${name}-tick"); }, 100);</script>`;
}

const DECK_MARKDOWN = ["Intro", "", "## Slide one", "", fence(countingSource("one")), "## Slide two", "", fence(countingSource("two")), "## Slide three", "", "third slide", ""].join("\n");

interface Deck extends FrameNote {
  runRequests: () => number;
  staticRequests: () => number;
  configRequests: () => number;
  ticks: (name: string) => number;
}

function watchDeck(page: Page): Omit<Deck, keyof FrameNote> {
  const requests: string[] = [];
  const consoleTexts: string[] = [];
  page.on("console", (message) => consoleTexts.push(message.text()));
  page.on("request", (r) => requests.push(r.url()));
  const count = (test: (url: URL) => boolean) => requests.filter((url) => test(new URL(url))).length;
  return {
    runRequests: () => count((url) => url.pathname === "/frame-host" && url.searchParams.get("mode") === "run"),
    staticRequests: () => count((url) => url.pathname === "/frame-host" && url.searchParams.get("mode") === "static"),
    configRequests: () => count((url) => url.pathname === "/api/auth/config"),
    ticks: (name: string) => consoleTexts.filter((text) => text === `${name}-tick`).length,
  };
}

async function deckNote(browser: Browser, label: string, markdown = DECK_MARKDOWN): Promise<Deck> {
  let watch: Omit<Deck, keyof FrameNote> | undefined;
  const note = await frameNote(browser, label, markdown, async (p) => {
    watch = watchDeck(p);
  });
  return { ...note, ...watch! };
}

async function openPresentation(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Present" }).click();
  await expect(page.getByRole("dialog", { name: `${title} — presentation` })).toBeVisible();
  await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 20_000 });
}

async function closePresentation(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
  });
  // Esc is ignored for a moment after leaving fullscreen, so press again until the deck goes.
  await expect(async () => {
    await page.keyboard.press("Escape");
    await expect(page.locator(".reveal")).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

async function currentSlideId(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector(".reveal .slides section.present[data-kn-slide-id]")?.getAttribute("data-kn-slide-id") ?? null);
}

async function slideIdContaining(page: Page, text: string): Promise<string> {
  const id = await page.evaluate(
    (needle) => Array.from(document.querySelectorAll(".reveal .slides section[data-kn-slide-id]")).find((s) => s.textContent?.includes(needle))?.getAttribute("data-kn-slide-id") ?? null,
    text,
  );
  expect(id, `no slide containing ${text}`).not.toBeNull();
  return id!;
}

async function showSlide(page: Page, id: string): Promise<void> {
  await expect(async () => {
    if ((await currentSlideId(page)) !== id) await page.keyboard.press("ArrowRight");
    expect(await currentSlideId(page)).toBe(id);
  }).toPass({ timeout: 10_000 });
}

const deckFrame = (page: Page, slideId: string): Locator => page.locator(`.kn-present section[data-kn-slide-id="${slideId}"] [data-kn-frame]`);
const deckContent = (frame: Locator) => frame.locator("iframe").contentFrame();

async function deckStates(page: Page, slideId: string): Promise<string[]> {
  const all = await page.evaluate(() => (window as unknown as PageWatch).__deckStates);
  return all.filter((entry) => entry.startsWith(`${slideId}:`)).map((entry) => entry.slice(slideId.length + 1));
}

/** Presses Tab until `target` has the focus; the order through the toolbar and the frames is the page's own. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  await expect(async () => {
    await page.keyboard.press("Tab");
    expect(await target.evaluate((el) => el === document.activeElement)).toBe(true);
  }).toPass({ timeout: 15_000, intervals: [0] });
}

async function deckOnSlideOne(browser: Browser, label: string): Promise<Deck & { one: string; two: string; frame: Locator }> {
  const deck = await deckNote(browser, label);
  await openPresentation(deck.page, deck.title);
  const one = await slideIdContaining(deck.page, "Slide one");
  const two = await slideIdContaining(deck.page, "Slide two");
  await showSlide(deck.page, one);
  const frame = deckFrame(deck.page, one);
  await expect(frame).toHaveAttribute("data-state", "static", { timeout: 15_000 });
  await expect(frame.locator(DECK_RUN)).toBeVisible();
  return { ...deck, one, two, frame };
}

test("110-14 presentation: Run on the shown slide runs its frame, Stop returns it to static", async ({ browser }) => {
  test.setTimeout(120_000);
  const deck = await deckOnSlideOne(browser, "present run");
  const { page, frame, two } = deck;
  try {
    const content = deckContent(frame);
    await expect(frame.locator(".kn-present-frame-label")).toBeHidden();
    await expect(frame.locator("iframe")).toHaveAttribute("title", "HTML frame");
    await expect(content.locator("#out")).toHaveText("static");
    expect(deck.runRequests()).toBe(0);
    expect(deck.ticks("one")).toBe(0);

    await frame.locator(DECK_RUN).click();
    await expect(frame).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    await expect(content.locator("#out")).toHaveText("ran");
    await expect.poll(() => deck.ticks("one")).toBeGreaterThan(0);
    await expect(frame.locator(DECK_RUN)).toBeHidden();
    await expect(frame.locator("[role=status]")).toHaveText("Scripts running");
    expect(deck.runRequests()).toBe(1);

    await frame.locator(DECK_STOP).click();
    await expect(frame).toHaveAttribute("data-state", "static");
    await expect(content.locator("#out")).toHaveText("static");
    await expect(frame.locator(DECK_RUN)).toBeVisible();
    await expect(frame.locator(DECK_STOP)).toBeHidden();
    await expect(frame.locator("[role=status]")).toHaveText("Scripts stopped");
    const stoppedAt = deck.ticks("one");
    await expectStays(async () => deck.ticks("one"), stoppedAt, 1_000);
    expect(deck.ticks("two")).toBe(0);
    expect(await deckStates(page, two)).not.toContain("running");
  } finally {
    await deck.context.close();
  }
});

test("110-15 presentation: Space on a focused Run goes to the next slide and runs nothing", async ({ browser }) => {
  test.setTimeout(120_000);
  const deck = await deckOnSlideOne(browser, "present space");
  const { page, frame, one, two } = deck;
  try {
    await tabTo(page, frame.locator(DECK_RUN));
    const configs = deck.configRequests();
    await page.keyboard.press("Space");
    await expect.poll(() => currentSlideId(page)).toBe(two);
    await expectStays(async () => ({ slide: await currentSlideId(page), runs: deck.runRequests(), configs: deck.configRequests() }), { slide: two, runs: 0, configs }, 1_500);
    expect(await deckStates(page, one)).not.toContain("running");
    expect(await deckStates(page, two)).not.toContain("running");
    expect(deck.ticks("one") + deck.ticks("two")).toBe(0);
  } finally {
    await deck.context.close();
  }
});

test("110-16 presentation: Enter on a focused Run runs the frame", async ({ browser }) => {
  test.setTimeout(120_000);
  const deck = await deckOnSlideOne(browser, "present enter");
  const { page, frame, one } = deck;
  try {
    await tabTo(page, frame.locator(DECK_RUN));
    await page.keyboard.press("Enter");
    await expect(frame).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    await expect(deckContent(frame).locator("#out")).toHaveText("ran");
    expect(await currentSlideId(page)).toBe(one);
    expect(deck.runRequests()).toBe(1);
  } finally {
    await deck.context.close();
  }
});

test("110-17 presentation: leaving the slide while its frame runs stops it; going back shows it static with Run", async ({ browser }) => {
  test.setTimeout(120_000);
  const deck = await deckOnSlideOne(browser, "present leave");
  const { page, frame, one, two } = deck;
  try {
    await frame.locator(DECK_RUN).click();
    await expect(frame).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    await expect.poll(() => deck.ticks("one")).toBeGreaterThan(0);
    const staticLoads = deck.staticRequests();

    // A mouse press on Run leaves the focus with the deck, so the arrow key changes slide.
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => currentSlideId(page)).toBe(two);
    await expect(frame).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    expect(deck.staticRequests()).toBeGreaterThan(staticLoads);

    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => currentSlideId(page)).toBe(one);
    await expect(frame).toHaveAttribute("data-state", "static");
    await expect(frame.locator(DECK_RUN)).toBeVisible();
    await expect(frame.locator("[role=status]")).toHaveText("Scripts stopped");
    await expect(deckContent(frame).locator("#out")).toHaveText("static");
    await expect(deckContent(frame).locator("#count")).toHaveText("0");
    const ticks = deck.ticks("one");
    await expectStays(async () => ({ ticks: deck.ticks("one"), state: await frame.getAttribute("data-state") }), { ticks, state: "static" }, 1_000);
    expect(deck.runRequests()).toBe(1);
    expect(await deckStates(page, one)).not.toContain("stopped");
  } finally {
    await deck.context.close();
  }
});

test("110-18 presentation overview: a click on another slide's Run only goes to that slide; Run there then runs", async ({ browser }) => {
  test.setTimeout(120_000);
  const deck = await deckOnSlideOne(browser, "present overview");
  const { page, two } = deck;
  try {
    const target = deckFrame(page, two);
    await page.keyboard.press("o");
    await expect(page.locator(".reveal.overview")).toHaveCount(1);
    await expect(target).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    const configs = deck.configRequests();
    await target.locator(DECK_RUN).click();
    await expect.poll(() => currentSlideId(page)).toBe(two);
    await expect(page.locator(".reveal.overview")).toHaveCount(0);
    await expectStays(
      async () => ({ state: await target.getAttribute("data-state"), runs: deck.runRequests(), configs: deck.configRequests() }),
      { state: "static", runs: 0, configs },
      1_500,
    );
    expect(await deckStates(page, two)).not.toContain("running");

    await target.locator(DECK_RUN).click();
    await expect(target).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    await expect(deckContent(target).locator("#out")).toHaveText("ran");
    expect(deck.runRequests()).toBe(1);
  } finally {
    await deck.context.close();
  }
});

test("110-19 closing the presentation while a frame runs leaves no deck frame, and a frame running in the note keeps running", async ({ browser }) => {
  test.setTimeout(150_000);
  const deck = await deckNote(browser, "present close");
  const { page, title } = deck;
  try {
    const noteBlock = frameBlocks(page).first();
    await run(noteBlock);
    const noteCount = async () => Number(await frameContent(noteBlock).locator("#count").textContent());
    const statesAtRun = (await frameStates(page)).length;
    const noteKeepsRunning = async (step: string) => {
      await expect(frameView(noteBlock), step).toHaveAttribute("data-state", "running");
      const before = await noteCount();
      await expect.poll(noteCount, { message: step }).toBeGreaterThan(before);
      expect((await frameStates(page)).slice(statesAtRun).filter((s) => s !== "running"), step).toEqual([]);
    };

    await openPresentation(page, title);
    const one = await slideIdContaining(page, "Slide one");
    await showSlide(page, one);
    const frame = deckFrame(page, one);
    await frame.locator(DECK_RUN).click();
    await expect(frame).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    const deckCount = async () => Number(await deckContent(frame).locator("#count").textContent());
    await expect.poll(deckCount).toBeGreaterThan(0);
    await noteKeepsRunning("while the presentation is open");

    await closePresentation(page);
    await expect(page.locator(".kn-present")).toHaveCount(0);
    await expect(page.locator("iframe")).toHaveCount(2);
    await expect(frameBlocks(page).locator("iframe")).toHaveCount(2);
    await noteKeepsRunning("after the presentation closed");
  } finally {
    await deck.context.close();
  }
});

test("110-20 presentation with the setting off: no Run, and Scripts off on the shown slide", async ({ browser }) => {
  test.setTimeout(120_000);
  await setPolicy("off");
  const deck = await deckNote(browser, "present off");
  const { page, title } = deck;
  try {
    await openPresentation(page, title);
    const one = await slideIdContaining(page, "Slide one");
    await showSlide(page, one);
    const frame = deckFrame(page, one);
    await expect(frame).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    const label = frame.locator(".kn-present-frame-label");
    await expect(label).toBeVisible();
    await expect(label).toHaveText("Scripts off");
    await expect(frame.locator("iframe")).toHaveAttribute("title", "HTML frame — scripts don't run here");
    const visibleRuns = () => page.locator(`.kn-present ${DECK_RUN}`).evaluateAll((els) => els.filter((el) => !(el as HTMLElement).hidden).length);
    expect(await page.locator(`.kn-present ${DECK_RUN}`).count()).toBe(2);
    await expectStays(async () => ({ runs: await visibleRuns(), requests: deck.runRequests() }), { runs: 0, requests: 0 }, 1_000);
    await expect(deckContent(frame).locator("#out")).toHaveText("static");
  } finally {
    await deck.context.close();
  }
});

async function swipe(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const steps = 12;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from.x, y: from.y }] });
  for (let i = 1; i <= steps; i++) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

test("110-21 presentation on a phone: a tap on Run runs, a swipe that starts on Run runs nothing", async ({ browser }) => {
  test.setTimeout(150_000);
  const account = await createAccount(browser, "Alice");
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 640 } });
  try {
    await context.addInitScript(watchPage);
    const page = await context.newPage();
    await loginAs(page, account.email, PASSWORD);
    const note = await apiCreateNote(page, `E2E frame run present phone ${Date.now()}`, DECK_MARKDOWN);
    const deck = watchDeck(page);
    await page.goto(`${note.path}?present`);
    await expect(page.locator(".reveal.ready")).toBeVisible({ timeout: 20_000 });
    const one = await slideIdContaining(page, "Slide one");
    const two = await slideIdContaining(page, "Slide two");
    await showSlide(page, one);
    const frameOne = deckFrame(page, one);
    await expect(frameOne).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    await frameOne.locator(DECK_RUN).tap();
    await expect(frameOne).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    await expect(deckContent(frameOne).locator("#out")).toHaveText("ran");
    expect(deck.runRequests()).toBe(1);

    // A swipe from the empty part of the slide below the frame pages on; a swipe that starts inside the frame element,
    // its Run included, is left to the frame.
    const stopBox = (await frameOne.locator(DECK_STOP).boundingBox())!;
    const below = { x: 330, y: stopBox.y + stopBox.height + 60 };
    await swipe(page, below, { x: below.x - 250, y: below.y });
    await expect.poll(() => currentSlideId(page)).toBe(two);
    await expect(frameOne).toHaveAttribute("data-state", "static", { timeout: 15_000 });

    const frameTwo = deckFrame(page, two);
    await expect(frameTwo).toHaveAttribute("data-state", "static", { timeout: 15_000 });
    const runTwo = frameTwo.locator(DECK_RUN);
    await expect(runTwo).toBeInViewport();
    const box = (await runTwo.boundingBox())!;
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    expect(start.x + 250).toBeLessThan(385);
    await swipe(page, start, { x: start.x + 250, y: start.y });
    await expectStays(async () => ({ state: await frameTwo.getAttribute("data-state"), runs: deck.runRequests() }), { state: "static", runs: 1 }, 1_500);
    expect(await deckStates(page, two)).not.toContain("running");
    // The swipe's touches landed on this same button: a tap on it runs the frame.
    await runTwo.tap();
    await expect(frameTwo).toHaveAttribute("data-state", "running", { timeout: 15_000 });
    expect(deck.runRequests()).toBe(2);
  } finally {
    await context.close();
  }
});

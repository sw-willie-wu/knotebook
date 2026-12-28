import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { ADMIN, jsonAfterNavigation, loginAs } from "./helpers.js";
import { RUN, apiAddGroupMember, apiCreateGroup, apiCreateNote, createAccount, openAs, waitForNoteTitle, type Account } from "./knowledge-helpers.js";

/**
 * The chat model is `/chat` of e2e/stubs/ai-stub.mjs, which acts on keywords in the question. Chat is a site-wide switch and
 * specs after this one count six sidebar tabs, so `afterAll` puts the switch back and disables the provider made here; the
 * model is never the default, so the quick actions of later specs don't resolve to it either.
 */

test.describe.configure({ mode: "serial" });
test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1280, height: 800 };
const TABLET = { width: 1024, height: 768 };
const PHONE = { width: 390, height: 844 };
const PROVIDER = `E2E chat panel provider ${RUN}`;
// The last word of SLOW_CONTENT in e2e/stubs/ai-stub.mjs.
const SLOW_LAST_WORD = "s20";
const A_TITLE = `Meadow survey ${RUN}`;
const B_TITLE = `Creek notes ${RUN}`;
const C_TITLE = `Ridge diary ${RUN}`;
const C_KEYWORD = `ridgeline${RUN}`;
const C_HEADING = "Weather";
const SLOW_QUESTION = "E2E-SLOW across notes";
const RELATED = "Conversations with this note";
const PANEL_EMPTY = "This note isn't in any of your conversations yet. Start one and this note is added to its references.";
const NOT_IN_REFERENCES = "This note isn't in this conversation's references.";
// Bottom to top, as the stack shows them.
const CORNER_BUTTONS = ["corner-toggle", "versions-bubble", "comments-bubble", "references-bubble", "chat-bubble"] as const;

let alice: Account;
let bob: Account;
let admin: { context: BrowserContext; page: Page };
let desk: { context: BrowserContext; page: Page };
let noteA: { id: string; path: string };
let noteB: { id: string; path: string };
let noteC: { id: string; path: string };
let chatWasOn: boolean;
let conversation: string;

const chatPanel = (page: Page) => page.getByTestId("chat-panel");
const panelHeading = (page: Page) => chatPanel(page).getByRole("heading", { level: 2 });
const panelInput = (page: Page) => chatPanel(page).getByRole("textbox", { name: "Ask a question…", exact: true });
const referencesPanel = (page: Page) => page.getByRole("complementary", { name: "References", exact: true });

// The conversation page's top bar: the title field, then the one ⋮ button whose menu holds References (N) and Delete conversation.
const chatMore = (page: Page) =>
  page
    .locator("header")
    .filter({ has: page.getByRole("textbox", { name: "Conversation title", exact: true }) })
    .getByRole("button", { name: "More", exact: true });

async function chooseFromChatMenu(page: Page, name: string): Promise<void> {
  await chatMore(page).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function referenceCount(page: Page, id: string): Promise<number> {
  const res = await page.request.get(`/api/ai/chat/conversations/${id}/references`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { references: unknown[] }).references.length;
}

async function waitForSearchHit(page: Page, q: string, noteId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/search?q=${encodeURIComponent(q)}`);
        if (res.status() !== 200) return false;
        const { hits } = (await res.json()) as { hits: Array<{ note: { id: string } }> };
        return hits.some((h) => h.note.id === noteId);
      },
      { intervals: [500, 1000], timeout: 20_000 },
    )
    .toBe(true);
}

/** The scroll area is the parent of the article flow; the backlinks row follows the corner stack's anchor below it. */
async function cornerGeometry(page: Page) {
  return page.evaluate((ids) => {
    const rect = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    };
    const footer = document.querySelector('[data-testid="corner-anchor"]')?.nextElementSibling ?? null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: rect(document.querySelector("[data-article-flow]")!.parentElement!),
      footer: footer === null ? null : rect(footer),
      buttons: ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`);
        return { id, box: el === null ? null : rect(el) };
      }),
    };
  }, [...CORNER_BUTTONS]);
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  bob = await createAccount(browser, "bob");

  const adminContext = await browser.newContext({ viewport: DESKTOP });
  const adminPage = await adminContext.newPage();
  admin = { context: adminContext, page: adminPage };
  await loginAs(adminPage, ADMIN.email, ADMIN.password);
  const settings = await adminPage.request.get("/api/admin/ai/chat/settings");
  expect(settings.status(), await settings.text()).toBe(200);
  chatWasOn = ((await settings.json()) as { enabled: boolean }).enabled;

  const provider = await adminPage.request.post("/api/admin/ai/providers", { data: { name: PROVIDER, type: "openai_compatible", baseUrl: "http://ai-stub:9500/chat" } });
  expect(provider.ok(), await provider.text()).toBe(true);
  const { id: providerId } = (await provider.json()) as { id: string };
  const model = await adminPage.request.post("/api/admin/ai/models", {
    data: { providerId, modelId: "e2e-chat-panel-model", displayName: `E2E chat panel model ${RUN}`, isDefault: false, enabled: true },
  });
  expect(model.ok(), await model.text()).toBe(true);
  const { id: modelId } = (await model.json()) as { id: string };
  const check = await adminPage.request.post(`/api/admin/ai/models/${modelId}/tool-check`);
  expect(check.status(), await check.text()).toBe(200);
  expect(((await check.json()) as { result: string }).result).toBe("supported");
  const on = await adminPage.request.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
  expect(on.status(), await on.text()).toBe(200);

  desk = await openAs(browser, alice, { viewport: DESKTOP });
  const groupId = await apiCreateGroup(desk.page, `E2E chat panel group ${RUN}`);
  await apiAddGroupMember(desk.page, groupId, bob.email);
  noteA = await apiCreateNote(desk.page, A_TITLE, "The meadow is surveyed every spring.\n", { groupId });
  noteB = await apiCreateNote(desk.page, B_TITLE, "The creek runs low in summer.\n");
  noteC = await apiCreateNote(desk.page, C_TITLE, `## ${C_HEADING}\n\nThe ${C_KEYWORD} was clear all week.\n`);
  await waitForSearchHit(desk.page, C_KEYWORD, noteC.id);
  await waitForSearchHit(desk.page, B_TITLE, noteB.id);

  const status = await desk.page.request.get("/api/ai/chat/status");
  expect(await status.json()).toMatchObject({ enabled: true, available: true });
});

test.afterAll(async ({ browser }) => {
  await desk?.context.close();
  await admin?.context.close();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginAs(page, ADMIN.email, ADMIN.password);
    const restored = await page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: chatWasOn ?? false } });
    expect(restored.status(), await restored.text()).toBe(200);
    const listed = await page.request.get("/api/admin/ai/providers");
    expect(listed.status()).toBe(200);
    const { providers } = (await listed.json()) as { providers: Array<{ id: string; name: string }> };
    for (const provider of providers.filter((p) => p.name === PROVIDER)) {
      const disabled = await page.request.patch(`/api/admin/ai/providers/${provider.id}`, { data: { enabled: false } });
      expect(disabled.status(), await disabled.text()).toBe(200);
    }
  } finally {
    await context.close();
  }
});

test("Chat in a note's corner lists the note's conversations; New chat starts one with the note in its references, and Open as page shows it there", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  await page.goto(noteA.path);
  await waitForNoteTitle(page, A_TITLE);
  const bubble = page.getByTestId("chat-bubble");
  await expect(bubble).toHaveAttribute("aria-pressed", "false");
  await bubble.click();
  await expect(bubble).toHaveAttribute("aria-pressed", "true");
  const panel = chatPanel(page);
  await expect(panelHeading(page)).toHaveText(RELATED);
  await expect(panel.getByText(PANEL_EMPTY, { exact: true })).toBeVisible();
  await expect(panel.locator('li[data-node-kind="conversation"]')).toHaveCount(0);

  const referencesRead = page.waitForResponse(
    (res) => res.request().method() === "GET" && /^\/api\/ai\/chat\/conversations\/[0-9a-f-]{36}\/references$/.test(new URL(res.url()).pathname),
  );
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByTestId("chat-panel-notice")).toHaveText(`Added ‹${A_TITLE}› to this conversation's references.`);
  await expect(panelInput(page)).toBeVisible();
  await expect(panel.getByText(/^Ask about any note you can read/)).toBeVisible();
  expect((await referencesRead).status()).toBe(200);
  await expect(panel.getByText(NOT_IN_REFERENCES, { exact: true })).toHaveCount(0);

  await panel.getByRole("button", { name: "Open as page", exact: true }).click();
  await page.waitForURL((url) => /^\/chat\/[0-9a-f-]{36}$/.test(url.pathname));
  conversation = new URL(page.url()).pathname.split("/")[2]!;
  await chooseFromChatMenu(page, "References (1)");
  await expect(referencesPanel(page).getByText(A_TITLE, { exact: true })).toBeVisible();
  expect(await referenceCount(page, conversation)).toBe(1);
});

test("a note opened from the conversation's references takes the conversation along, and the answer being written there keeps going to its end", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const references = referencesPanel(page);
  await references.getByRole("button", { name: "Pick from notes you can read", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Pick from notes you can read" });
  await picker.getByRole("searchbox", { name: "Search" }).fill(B_TITLE);
  await picker.getByText(B_TITLE, { exact: true }).click();
  await picker.getByRole("button", { name: "Add (1)", exact: true }).click();
  await expect(picker).toHaveCount(0);
  await expect(references.getByText(B_TITLE, { exact: true })).toBeVisible();

  const input = page.getByRole("textbox", { name: "Ask a question…", exact: true });
  await input.fill(SLOW_QUESTION);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await input.press("Enter");
  const chat = page.getByRole("region", { name: "Chat", exact: true });
  await expect(chat).toContainText("s01");
  await expect(chat).not.toContainText(SLOW_LAST_WORD);

  await references.getByRole("listitem").filter({ hasText: B_TITLE }).getByRole("link", { name: "Open", exact: true }).click();
  await page.waitForURL((url) => url.pathname === noteB.path);
  await waitForNoteTitle(page, B_TITLE);
  const panel = chatPanel(page);
  await expect(panelHeading(page)).toHaveText(SLOW_QUESTION);
  await expect(page.getByTestId("chat-bubble")).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByText(NOT_IN_REFERENCES, { exact: true })).toHaveCount(0);
  await expect(panel).toContainText(SLOW_LAST_WORD, { timeout: 20_000 });
  await expect(panel.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await expect(panel.getByText("Stopped", { exact: true })).toHaveCount(0);
  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/ai/chat/conversations/${conversation}`);
      const { messages } = (await res.json()) as { messages: Array<{ role: string; status: string; text: string }> };
      return messages.map((m) => `${m.role}:${m.status}:${m.text.includes(SLOW_LAST_WORD)}`);
    })
    .toEqual(["user:complete:false", "assistant:complete:true"]);
});

test("a source in the panel's answer opens that note with the same conversation, which offers to add the note and adds it only when asked", async () => {
  test.setTimeout(120_000);
  const page = desk.page;
  const panel = chatPanel(page);
  await panelInput(page).fill(`E2E-SEARCH ${C_KEYWORD}`);
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await panelInput(page).press("Enter");
  const source = panel.getByRole("link", { name: C_HEADING, exact: true });
  await expect(source).toHaveAttribute("href", new RegExp(`^/notes/${noteC.id}#b-[A-Za-z0-9_-]+$`));

  await source.click();
  await page.waitForURL((url) => url.pathname === noteC.path);
  await waitForNoteTitle(page, C_TITLE);
  await expect(panelHeading(page)).toHaveText(SLOW_QUESTION);
  const hint = panel.getByText(NOT_IN_REFERENCES, { exact: true });
  await expect(hint).toBeVisible();
  expect(await referenceCount(page, conversation)).toBe(2);

  await panel.getByRole("button", { name: "Add to references", exact: true }).click();
  await expect(hint).toHaveCount(0);
  await expect(page.getByTestId("chat-panel-notice")).toHaveText(`Added ‹${C_TITLE}› to this conversation's references.`);
  await expect.poll(() => referenceCount(page, conversation)).toBe(3);
});

test("the corner's References and Chat take turns in the one panel place, and Chat comes back on the same conversation", async () => {
  const page = desk.page;
  const chatBubble = page.getByTestId("chat-bubble");
  const referencesBubble = page.getByTestId("references-bubble");
  await expect(panelHeading(page)).toHaveText(SLOW_QUESTION);

  await referencesBubble.click();
  await expect(referencesPanel(page)).toBeVisible();
  await expect(chatPanel(page)).toHaveCount(0);
  await expect(chatBubble).toHaveAttribute("aria-pressed", "false");
  await expect(referencesBubble).toHaveAttribute("aria-pressed", "true");

  await chatBubble.click();
  await expect(chatPanel(page)).toBeVisible();
  await expect(referencesPanel(page)).toHaveCount(0);
  await expect(panelHeading(page)).toHaveText(SLOW_QUESTION);
  await expect(chatPanel(page)).toContainText(SLOW_LAST_WORD);
});

test("another member reading the same note sees only their own conversations in its panel", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, bob, { viewport: DESKTOP });
  try {
    await page.goto(noteA.path);
    await waitForNoteTitle(page, A_TITLE);
    await page.getByTestId("chat-bubble").click();
    const panel = chatPanel(page);
    await expect(panelHeading(page)).toHaveText(RELATED);
    await expect(panel.getByText(PANEL_EMPTY, { exact: true })).toBeVisible();
    await expect(panel.locator('li[data-node-kind="conversation"]')).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "New chat", exact: true })).toBeVisible();
    await expect(panel).not.toContainText(SLOW_QUESTION);
  } finally {
    await context.close();
  }
});

test("between 640 and 1279 wide the chat panel floats below the note's header with its input on screen, and Esc closes it back to the Chat button", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: TABLET });
  try {
    await page.goto(noteA.path);
    await waitForNoteTitle(page, A_TITLE);
    await page.getByTestId("chat-bubble").click();
    const panel = chatPanel(page);
    await panel.locator(`li[data-node-kind="conversation"][data-node-id="${conversation}"]`).getByRole("button").click();
    await expect(panelHeading(page)).toHaveText(SLOW_QUESTION);
    const input = panelInput(page);
    await expect(input).toBeVisible();

    await expect(async () => {
      const g = await page.evaluate(() => {
        const rect = (el: Element) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        };
        const header = document.querySelector("[data-note-header-slot]")!;
        return { header: rect(header), card: rect(header.parentElement!), panel: rect(document.querySelector('[data-testid="chat-panel"]')!), innerHeight: window.innerHeight };
      });
      // The panel's top border lies on the header's bottom border, so the header ends, for this check, inside that border.
      expect(g.panel.top, JSON.stringify(g)).toBeGreaterThanOrEqual(g.header.bottom - 1.5);
      expect(g.panel.right, "the panel floats over the note's card").toBeLessThanOrEqual(g.card.right + 0.5);
      const box = (await input.boundingBox())!;
      expect(box.y + box.height, "the input is on screen").toBeLessThanOrEqual(g.innerHeight);
    }).toPass({ timeout: 10_000 });

    await panel.getByRole("region", { name: "Chat", exact: true }).focus();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("chat-bubble")).toBeFocused();
  } finally {
    await context.close();
  }
});

test("with chat on, the corner's five round buttons fit inside the note's scroll area at the window sizes from 640 wide up", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: DESKTOP });
  try {
    await page.goto(noteA.path);
    await waitForNoteTitle(page, A_TITLE);
    for (const size of [DESKTOP, TABLET, { width: 1024, height: 600 }, { width: 640, height: 560 }]) {
      await page.setViewportSize(size);
      const label = `${size.width}×${size.height}`;
      await expect(page.getByTestId("corner-toggle")).toHaveAttribute("aria-expanded", "true");
      for (const id of CORNER_BUTTONS) await expect(page.getByTestId(id), `${label}: ${id}`).toBeVisible();
      await expect(async () => {
        const g = await cornerGeometry(page);
        const detail = `${label}: ${JSON.stringify(g)}`;
        expect(g.viewport, detail).toEqual(size);
        const boxes = g.buttons.map(({ id, box }) => {
          expect(box, `${detail} (${id})`).not.toBeNull();
          return { id, ...box! };
        });
        for (const b of boxes) {
          expect(b.top, `${detail} (${b.id} top)`).toBeGreaterThanOrEqual(0);
          expect(b.left, `${detail} (${b.id} left)`).toBeGreaterThanOrEqual(0);
          expect(b.bottom, `${detail} (${b.id} bottom)`).toBeLessThanOrEqual(size.height);
          expect(b.right, `${detail} (${b.id} right)`).toBeLessThanOrEqual(size.width);
        }
        for (let i = 0; i < boxes.length; i += 1) {
          for (let j = i + 1; j < boxes.length; j += 1) {
            const p = boxes[i]!;
            const q = boxes[j]!;
            const overlap = p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom;
            expect(overlap, `${detail} (${p.id} and ${q.id} overlap)`).toBe(false);
          }
        }
        expect(g.footer, `${detail} (the backlinks row)`).not.toBeNull();
        expect(Math.max(...boxes.map((b) => b.bottom)), `${detail} (clear of the backlinks row)`).toBeLessThanOrEqual(g.footer!.top);
        const top = boxes.find((b) => b.id === "chat-bubble")!;
        expect(Math.min(...boxes.map((b) => b.top)), `${detail} (chat is on top)`).toBe(top.top);
        expect(top.top - g.scroll.top, `${detail} (room above the top button)`).toBeGreaterThanOrEqual(8);
      }).toPass({ timeout: 10_000 });
    }
  } finally {
    await context.close();
  }
});

test("on a phone, Chat in the note's menu lists the note's conversations full page, and one opens on its own page", async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    await page.goto(noteA.path);
    await waitForNoteTitle(page, A_TITLE);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Chat", exact: true }).click();
    const sheet = page.getByTestId("chat-sheet");
    await expect(sheet.getByText(RELATED, { exact: true })).toBeVisible();
    await expect(page.getByTestId("chat-bubble")).toHaveCount(0);
    const row = sheet.locator(`li[data-node-kind="conversation"][data-node-id="${conversation}"]`);
    await expect(row).toContainText(SLOW_QUESTION);
    await row.getByRole("button").click();
    await page.waitForURL((url) => url.pathname === `/chat/${conversation}`);
    await expect(page.getByRole("textbox", { name: "Ask a question…", exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("with chat turned off, a note shows no Chat button and its phone menu has no Chat item", async ({ browser }) => {
  test.setTimeout(120_000);
  const off = await admin.page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: false } });
  expect(off.status(), await off.text()).toBe(200);

  const page = desk.page;
  expect(await jsonAfterNavigation(page, "/api/ai/chat/status", () => page.reload())).toMatchObject({ enabled: false });
  await waitForNoteTitle(page, C_TITLE);
  await expect(page.getByTestId("references-bubble")).toBeVisible();
  await expect(page.getByTestId("chat-bubble")).toHaveCount(0);
  await expect(chatPanel(page)).toHaveCount(0);

  const phone = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    expect(await jsonAfterNavigation(phone.page, "/api/ai/chat/status", () => phone.page.goto(noteA.path))).toMatchObject({ enabled: false });
    await waitForNoteTitle(phone.page, A_TITLE);
    await phone.page.getByRole("button", { name: "More", exact: true }).click();
    await expect(phone.page.getByRole("menuitem", { name: "References" })).toBeVisible();
    await expect(phone.page.getByRole("menuitem", { name: "Chat", exact: true })).toHaveCount(0);
  } finally {
    await phone.context.close();
  }
});

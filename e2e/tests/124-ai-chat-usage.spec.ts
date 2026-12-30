import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { ask, chatInput, chatPanel } from "./ai-chat-edit-helpers.js";
import { ADMIN, adminNav, loginAs, openSiteAdmin } from "./helpers.js";
import { RUN, apiCreateNote, createAccount, openAs, openNote, type Account } from "./knowledge-helpers.js";

/**
 * How full a conversation is, and condensing it (#779). The chat models are `/usage` and `/nousage` of e2e/stubs/ai-stub.mjs, which
 * say what usage the server is told. Chat is a site-wide switch and later specs count six sidebar tabs, so `afterAll` puts it back and
 * disables the providers made here; the models are never the default, so the quick actions of later specs don't resolve to them.
 */

test.describe.configure({ mode: "serial", timeout: 120_000 });
test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const PROVIDER = `E2E usage provider ${RUN}`;
const MODEL = `E2E usage model ${RUN}`;
const NOUSAGE_PROVIDER = `E2E no-usage provider ${RUN}`;
const CONTEXT = 16_384;
// Past 80% of 16,384: the next question is predicted over the point where the earlier conversation gets condensed.
const NEARLY_FULL = "E2E-TOKENS(13500)";
const DIVIDER = "Summarized above; the AI remembers only the main points";
const SINGLE = "There is only one exchange, so there is nothing to condense.";
const DONE = "The earlier conversation is already condensed.";
const FAILED = "That didn't work. The conversation is unchanged.";
const OMITTED = "2 earlier messages weren't sent to the AI";
const REPORTED = "The total is what the model reported; the parts are estimates.";
const UNREPORTED = "The model didn't report its usage, so the total and the parts are estimates.";
const AFTER_CONDENSING = "Estimated after condensing; the next answer updates it.";

let alice: Account;
let admin: { context: BrowserContext; page: Page };
let desk: { context: BrowserContext; page: Page };
let chatWasOn: boolean;
let providerId: string;
let modelId: string;
let noUsageProviderId: string;

const ring = (scope: Page | Locator, percent: number | RegExp = /\d+/): Locator =>
  scope.getByRole("button", { name: new RegExp(`^Context usage ${typeof percent === "number" ? percent : percent.source}%$`) });
const card = (page: Page): Locator => page.getByRole("dialog", { name: "Context usage", exact: true });
const condenseButton = (page: Page): Locator => card(page).getByRole("button", { name: "Condense now", exact: true });
const chatRegion = (page: Page): Locator => page.getByRole("region", { name: "Chat", exact: true });
const divider = (page: Page): Locator => page.getByRole("button", { name: DIVIDER, exact: true });
/** The divider with the summary it opens. */
const summaryBlock = (page: Page): Locator => divider(page).locator("..");

/** The parts appear in the chat in this order. A list item holds a whole exchange until a reload, so items can't be counted. */
const expectInOrder = (page: Page, ...parts: RegExp[]) => expect(chatRegion(page)).toContainText(new RegExp(parts.map((part) => part.source).join("[\\s\\S]*")));

async function openCard(page: Page): Promise<Locator> {
  await ring(page).click();
  await expect(card(page)).toBeVisible();
  return card(page);
}

async function closeCard(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(card(page)).toHaveCount(0);
}

/** Asks, and waits for the answer to be saved: its Copy button comes with that. */
async function askAndWait(scope: Page | Locator, question: string, answers: number): Promise<void> {
  await ask(scope, question);
  await expect(scope.getByRole("button", { name: "Copy", exact: true })).toHaveCount(answers, { timeout: 30_000 });
}

async function newConversation(page: Page): Promise<string> {
  const created = await page.request.post("/api/ai/chat/conversations", { data: {} });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await page.goto(`/chat/${id}`);
  await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
  return id;
}

async function addProvider(page: Page, name: string, path: string): Promise<string> {
  const provider = await page.request.post("/api/admin/ai/providers", { data: { name, type: "openai_compatible", baseUrl: `http://ai-stub:9500/${path}/v1` } });
  expect(provider.ok(), await provider.text()).toBe(true);
  return ((await provider.json()) as { id: string }).id;
}

async function checkChat(page: Page, id: string): Promise<void> {
  const check = await page.request.post(`/api/admin/ai/models/${id}/tool-check`, { timeout: 30_000 });
  expect(check.status(), await check.text()).toBe(200);
  expect(((await check.json()) as { result: string }).result).toBe("supported");
}

async function setProvider(id: string, enabled: boolean): Promise<void> {
  const saved = await admin.page.request.patch(`/api/admin/ai/providers/${id}`, { data: { enabled } });
  expect(saved.status(), await saved.text()).toBe(200);
}

async function setContextSize(contextTokens: number | null): Promise<void> {
  const saved = await admin.page.request.patch(`/api/admin/ai/models/${modelId}`, { data: { contextTokens } });
  expect(saved.status(), await saved.text()).toBe(200);
}

/** Read until it stops moving: the page can still be laying itself out. */
async function settledBox(target: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  let last = "";
  let same = 0;
  await expect
    .poll(
      async () => {
        const now = JSON.stringify(await target.boundingBox());
        same = now === last && now !== "null" ? same + 1 : 0;
        last = now;
        return same;
      },
      { intervals: [100], timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(3);
  return JSON.parse(last) as { x: number; y: number; width: number; height: number };
}

async function signInAdmin(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await loginAs(page, ADMIN.email, ADMIN.password);
  return { context, page };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  alice = await createAccount(browser, "alice");
  admin = await signInAdmin(browser);
  const settings = await admin.page.request.get("/api/admin/ai/chat/settings");
  expect(settings.status(), await settings.text()).toBe(200);
  chatWasOn = ((await settings.json()) as { enabled: boolean }).enabled;
  providerId = await addProvider(admin.page, PROVIDER, "usage");
  desk = await openAs(browser, alice, { viewport: DESKTOP });
});

test.afterAll(async ({ browser }) => {
  await desk?.context.close();
  await admin?.context.close();
  const cleanup = await signInAdmin(browser);
  try {
    const restored = await cleanup.page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: chatWasOn } });
    expect(restored.status(), await restored.text()).toBe(200);
    for (const id of [providerId, noUsageProviderId].filter((id) => id !== undefined)) {
      const disabled = await cleanup.page.request.patch(`/api/admin/ai/providers/${id}`, { data: { enabled: false } });
      expect(disabled.status(), await disabled.text()).toBe(200);
    }
  } finally {
    await cleanup.context.close();
  }
});

test("an admin gets a model's context size from its server and saves it", async () => {
  const page = admin.page;
  await openSiteAdmin(page);
  await adminNav(page, "AI agents");
  await page.getByRole("row", { name: `${PROVIDER} details`, exact: true }).getByRole("button", { name: "Add model", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add model" });
  await dialog.getByLabel("Model ID", { exact: true }).fill("e2e-usage-model");
  await dialog.getByLabel("Display name", { exact: true }).fill(MODEL);
  const size = dialog.getByLabel("Context size (tokens, optional)", { exact: true });
  await expect(size).toHaveValue("");
  await dialog.getByRole("button", { name: "Get from server", exact: true }).click();
  await expect(size).toHaveValue(String(CONTEXT), { timeout: 30_000 });
  await expect(dialog.getByRole("status").filter({ hasText: "Filled in from the server. Save to apply it." })).toBeVisible();
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).not.toBeVisible();

  const listed = await page.request.get("/api/admin/ai/models");
  expect(listed.status(), await listed.text()).toBe(200);
  const { models } = (await listed.json()) as { models: Array<{ id: string; providerId: string; contextTokens: number | null }> };
  const saved = models.find((m) => m.providerId === providerId)!;
  expect(saved.contextTokens).toBe(CONTEXT);
  modelId = saved.id;
  await checkChat(page, modelId);
  const on = await page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
  expect(on.status(), await on.text()).toBe(200);
});

test("the ring fills with the conversation, which is condensed by itself near 80% and by hand afterwards, and a reload keeps both", async () => {
  const { page } = desk;
  const id = await newConversation(page);
  await expect(ring(page)).toHaveCount(0);

  await askAndWait(page, "E2E-TAG(one)", 1);
  await expect(ring(page, 25)).toBeVisible();
  const first = await openCard(page);
  await expect(first).toContainText("25% in total");
  await expect(first).toContainText("4K / 16K tokens");
  await expect(first).toContainText(REPORTED);
  await expect(first).toContainText(SINGLE);
  await expect(condenseButton(page)).toHaveAttribute("aria-disabled", "true");
  await closeCard(page);

  await askAndWait(page, `E2E-TAG(two) ${NEARLY_FULL}`, 2);
  await expect(ring(page, 82)).toBeVisible();
  await expect(divider(page)).toHaveCount(0);

  await askAndWait(page, "E2E-TAG(three) E2E-MEMORY", 3);
  const afterFirst = [/answer \(one\)/, new RegExp(DIVIDER), /E2E-TAG\(two\)/, /answer \(three\)\. The summary was sent\./];
  await expectInOrder(page, ...afterFirst);
  await expect(divider(page)).toHaveCount(1);
  await expect(ring(page, 25)).toBeVisible();
  await page.reload();
  await expectInOrder(page, ...afterFirst);
  await expect(divider(page)).toHaveCount(1);
  await divider(page).click();
  await expect(summaryBlock(page)).toContainText("Condensed 2 messages.");
  await expect(summaryBlock(page)).not.toContainText("It follows an earlier summary.");
  await divider(page).click();

  const ready = await openCard(page);
  await expect(ready).toContainText("includes a summary");
  await expect(condenseButton(page)).not.toHaveAttribute("aria-disabled", "true");
  const condensed = page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === `/api/ai/chat/conversations/${id}/condense`);
  await condenseButton(page).click();
  expect((await condensed).status()).toBe(200);

  const expectCondensedByHand = async () => {
    await expectInOrder(page, /answer \(two\)/, new RegExp(DIVIDER), /E2E-TAG\(three\)/);
    await expect(divider(page)).toHaveCount(1);
    await expect(card(page)).toContainText(AFTER_CONDENSING);
    await expect(card(page)).toContainText(/About \d+% in total/);
    await expect(card(page)).toContainText(DONE);
    await expect(condenseButton(page)).toHaveAttribute("aria-disabled", "true");
  };
  await expectCondensedByHand();
  await page.reload();
  await expect(chatInput(page)).toBeVisible({ timeout: 15_000 });
  await openCard(page);
  await expectCondensedByHand();
  await closeCard(page);
  await divider(page).click();
  await expect(summaryBlock(page)).toContainText("Condensed 2 messages. It follows an earlier summary.");
});

test("when the earlier conversation can't be condensed, it says what wasn't sent, and condensing by hand says it didn't work", async () => {
  const { page } = desk;
  await newConversation(page);
  await askAndWait(page, "E2E-TAG(one) E2E-NOSUMMARY", 1);
  await askAndWait(page, `E2E-TAG(two) ${NEARLY_FULL}`, 2);
  await askAndWait(page, "E2E-TAG(three) E2E-MEMORY", 3);
  const expected = [/answer \(one\)/, new RegExp(OMITTED), /E2E-TAG\(two\)/, /answer \(three\)\. No summary was sent\./];
  await expectInOrder(page, ...expected);
  await expect(divider(page)).toHaveCount(0);

  await openCard(page);
  await condenseButton(page).click();
  await expect(card(page).getByRole("status")).toHaveText(FAILED, { timeout: 30_000 });
  await expect(condenseButton(page)).not.toHaveAttribute("aria-disabled", "true");
  await closeCard(page);

  await page.reload();
  await expectInOrder(page, ...expected);
  await expect(divider(page)).toHaveCount(0);
});

test("a model whose server refuses stream_options still answers, and the usage is said to be an estimate", async () => {
  const { page } = desk;
  noUsageProviderId = await addProvider(admin.page, NOUSAGE_PROVIDER, "nousage");
  const model = await admin.page.request.post("/api/admin/ai/models", {
    data: { providerId: noUsageProviderId, modelId: "e2e-nousage-model", displayName: `E2E no-usage model ${RUN}`, isDefault: false, contextTokens: CONTEXT },
  });
  expect(model.ok(), await model.text()).toBe(true);
  await checkChat(admin.page, ((await model.json()) as { id: string }).id);
  await setProvider(providerId, false);
  try {
    await newConversation(page);
    // Twice: the first is sent again without the field, the second goes without it from the start.
    for (const [i, tag] of ["one", "two"].entries()) {
      await askAndWait(page, `E2E-TAG(${tag})`, i + 1);
      await expect(chatRegion(page)).toContainText(`E2E usage answer (${tag}).`);
    }
    const estimate = await openCard(page);
    await expect(estimate).toContainText(/About \d+% in total/);
    await expect(estimate).toContainText("/ 16K tokens");
    await expect(estimate).toContainText(UNREPORTED);
  } finally {
    await setProvider(providerId, true);
    await setProvider(noUsageProviderId, false);
  }
});

test("a model without a context size counts characters", async () => {
  const { page } = desk;
  await setContextSize(null);
  try {
    await newConversation(page);
    await askAndWait(page, "E2E-TAG(one)", 1);
    const chars = await openCard(page);
    await expect(chars).toContainText(/[\d,]+ \/ [\d,]+ characters/);
    await expect(chars).not.toContainText("tokens");
    await expect(chars).not.toContainText(REPORTED);
    await expect(chars).not.toContainText(UNREPORTED);
  } finally {
    await setContextSize(CONTEXT);
  }
});

test("the question box doesn't move when the ring appears, on a phone and in the narrowest panel beside a note", async ({ browser }) => {
  const note = await apiCreateNote(desk.page, `Usage note ${RUN}`, "One line.\n");
  for (const where of ["phone", "panel"] as const) {
    await test.step(where, async () => {
      const phone = where === "phone";
      const { context, page } = await openAs(browser, alice, phone ? { viewport: PHONE, hasTouch: true, isMobile: true } : { viewport: DESKTOP });
      try {
        let scope: Page | Locator = page;
        if (phone) await newConversation(page);
        else {
          await page.evaluate(() => localStorage.setItem("versions.panelWidth", "240"));
          await openNote(page, note, `Usage note ${RUN}`);
          await page.getByTestId("chat-bubble").click();
          scope = chatPanel(page);
          await scope.getByRole("button", { name: "New chat", exact: true }).click();
          await expect(chatInput(scope)).toBeVisible();
          await expect.poll(async () => Math.round((await chatPanel(page).boundingBox())!.width)).toBe(240);
        }
        // The buttons that need the conversation's settings come on once it has loaded.
        await expect(scope.getByRole("button", { name: /^Looking in: / })).toBeEnabled({ timeout: 15_000 });
        const form = scope.locator("form").filter({ has: chatInput(page) });
        const row = scope.locator(".kb-usage-row");
        // The room kept for the ring too: whether the reminder beside it wraps differently without that room depends on the font.
        const slot = scope.locator(".kb-usage-slot");
        const before = { form: await settledBox(form), row: await settledBox(row), slotWidth: await slot.evaluate((el) => el.getBoundingClientRect().width) };
        await expect(ring(scope)).toHaveCount(0);

        await askAndWait(scope, "E2E-TAG(one)", 1);
        await expect(ring(scope, 25)).toBeVisible();
        expect({ form: await settledBox(form), row: await settledBox(row), slotWidth: await slot.evaluate((el) => el.getBoundingClientRect().width) }).toEqual(before);
      } finally {
        await context.close();
      }
    });
  }
});

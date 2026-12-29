import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { ADMIN, loginAs } from "./helpers.js";
import { RUN } from "./knowledge-helpers.js";

/**
 * Shared by the specs in which AI chat changes notes. The chat model is `/chat` of e2e/stubs/ai-stub.mjs, which changes a note when
 * the question holds what `edit` returns.
 */

export const EDIT_LEAD = "These are the changes you asked for.";
export const WAITING = "Waiting for you · only you can see it";
export const STALE = "This part was changed later, so it can't be applied.";

/** `find` "" adds `text` at the end of the note, and `text` "" deletes `find`. The id `this` is the note open beside the conversation. */
export const edit = (noteId: string, find: string, text: string): string => `E2E-EDIT(${noteId}|${find}|${text})`;

/**
 * Chat is a site-wide switch and specs after these count six sidebar tabs, so call what this returns in `afterAll`: it puts the switch
 * back and disables the provider made here. The model is never the default, so the quick actions of later specs don't resolve to it.
 */
export async function turnChatOn(browser: Browser, name: string): Promise<() => Promise<void>> {
  const asAdmin = async <T>(work: (page: Page) => Promise<T>): Promise<T> => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await loginAs(page, ADMIN.email, ADMIN.password);
      return await work(page);
    } finally {
      await context.close();
    }
  };
  const { wasOn, providerId } = await asAdmin(async (page) => {
    const settings = await page.request.get("/api/admin/ai/chat/settings");
    expect(settings.status(), await settings.text()).toBe(200);
    const provider = await page.request.post("/api/admin/ai/providers", {
      data: { name: `E2E ${name} provider ${RUN}`, type: "openai_compatible", baseUrl: "http://ai-stub:9500/chat" },
    });
    expect(provider.ok(), await provider.text()).toBe(true);
    const { id } = (await provider.json()) as { id: string };
    const model = await page.request.post("/api/admin/ai/models", {
      data: { providerId: id, modelId: `e2e-${name}-model`, displayName: `E2E ${name} model ${RUN}`, isDefault: false, enabled: true },
    });
    expect(model.ok(), await model.text()).toBe(true);
    const { id: modelId } = (await model.json()) as { id: string };
    const check = await page.request.post(`/api/admin/ai/models/${modelId}/tool-check`, { timeout: 30_000 });
    expect(check.status(), await check.text()).toBe(200);
    expect(((await check.json()) as { result: string }).result).toBe("supported");
    const on = await page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: true } });
    expect(on.status(), await on.text()).toBe(200);
    return { wasOn: ((await settings.json()) as { enabled: boolean }).enabled, providerId: id };
  });
  return () =>
    asAdmin(async (page) => {
      const restored = await page.request.patch("/api/admin/ai/chat/settings", { data: { enabled: wasOn, autoGroupWrites: true } });
      expect(restored.status(), await restored.text()).toBe(200);
      const disabled = await page.request.patch(`/api/admin/ai/providers/${providerId}`, { data: { enabled: false } });
      expect(disabled.status(), await disabled.text()).toBe(200);
    });
}

export const chatInput = (scope: Page | Locator): Locator => scope.getByRole("textbox", { name: "Ask a question…", exact: true });
export const chatPanel = (page: Page): Locator => page.getByTestId("chat-panel");
/** Each place the AI suggests changing, as drawn in the note. */
export const places = (scope: Page | Locator): Locator => scope.getByRole("region", { name: /^AI suggestion \d+ of \d+$/ });
export const place = (scope: Page | Locator, text: string): Locator => places(scope).filter({ hasText: text });
export const applyButton = (scope: Locator): Locator => scope.getByRole("button", { name: "Apply", exact: true });
export const cancelButton = (scope: Locator): Locator => scope.getByRole("button", { name: "Cancel", exact: true });
export const suggestionBar = (page: Page, count: number): Locator => page.getByRole("group", { name: `AI changed ${count} places`, exact: true });

export async function ask(scope: Page | Locator, question: string): Promise<void> {
  await chatInput(scope).fill(question);
  const send = scope.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeEnabled();
  await send.click();
}

export async function chooseAutomatic(page: Page, scope: Page | Locator): Promise<void> {
  await scope.getByRole("button", { name: "Writing notes: Ask", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Automatic", exact: true }).click();
  await expect(scope.getByRole("button", { name: "Writing notes: Automatic", exact: true })).toBeEnabled();
}

/** The note as the server has it. What the page shows can't tell a suggestion from text that is in the note. */
export async function noteText(page: Page, noteId: string): Promise<string> {
  const res = await page.request.get(`/api/notes/${noteId}/content`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { markdown: string }).markdown;
}

export async function suggestionIds(page: Page, noteId: string): Promise<string[]> {
  const res = await page.request.get(`/api/notes/${noteId}/edit-suggestions`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { suggestions: Array<{ id: string }> }).suggestions.map((s) => s.id);
}

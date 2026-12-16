import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { ADMIN, createNote, createUserViaInvite, editorLocator, loginAs, noteIdFromUrl, randomEmail } from "./helpers.js";

/** #579: Alt+click a sidebar row opens the note in a right-hand pane, state in `?pane=<noteId>`. */

const RUN = Date.now();
const SHOTS = process.env.E2E_SHOTS_DIR;

const pane = (page: Page) => page.getByTestId("secondary-pane");
const paneEditor = (page: Page) => pane(page).locator('[contenteditable="true"]').first();

async function shot(page: Page, name: string): Promise<void> {
  // The main note must be fully loaded too (the pane loading first must not leave the routed note on "Loading...").
  await expect(page.getByLabel("Note title")).toBeVisible({ timeout: 15_000 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function altClickRow(page: Page, title: string): Promise<void> {
  await page.getByRole("link", { name: title }).first().click({ modifiers: ["Alt"] });
}

test("split pane: open, edit independently, sync, reload, close, errors, phone, same note twice, viewer read-only", async ({ browser, page, baseURL }) => {
  test.setTimeout(240_000);
  const ctxs: BrowserContext[] = [];
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginAs(page, ADMIN.email, ADMIN.password);
    const titleA = `E2E pane A ${RUN}`;
    const titleB = `E2E pane B ${RUN}`;
    await createNote(page, titleB);
    const idB = await noteIdFromUrl(page);
    await editorLocator(page).click();
    await page.keyboard.insertText(`seed B ${RUN}`);
    await createNote(page, titleA);
    const urlA = page.url();
    const idA = await noteIdFromUrl(page);
    await editorLocator(page).click();
    await page.keyboard.insertText(`seed A ${RUN}`);
    await expect(pane(page)).toHaveCount(0);

    // Alt+click opens the pane; the main note stays put.
    await altClickRow(page, titleB);
    await expect(pane(page)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`\\?pane=${idB}$`));
    expect(page.url().split("?")[0]).toBe(urlA);
    await expect(pane(page).getByRole("heading", { name: titleB })).toBeVisible();
    await expect(paneEditor(page)).toContainText(`seed B ${RUN}`, { timeout: 15_000 });
    await expect(page.getByLabel("Note title")).toHaveValue(titleA);
    await shot(page, "1280-open");

    // Independent edits.
    await paneEditor(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText(` pane-edit ${RUN}`);
    await editorLocator(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText(` main-edit ${RUN}`);
    await expect(paneEditor(page)).toContainText(`pane-edit ${RUN}`);
    await expect(paneEditor(page)).not.toContainText("main-edit");
    await expect(editorLocator(page)).toContainText(`main-edit ${RUN}`);
    await expect(editorLocator(page)).not.toContainText("pane-edit");

    // Sync to another browser context viewing note B.
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    ctxs.push(ctx2);
    const p2 = await ctx2.newPage();
    await loginAs(p2, ADMIN.email, ADMIN.password);
    await p2.goto(`/n/x/x`).catch(() => undefined);
    await p2.goto(page.url().split("?")[0]);
    await expect(editorLocator(p2)).toContainText(`main-edit ${RUN}`, { timeout: 15_000 });
    // Open B on the other context as main via the sidebar (plain click), then type there and watch the pane.
    await p2.getByRole("link", { name: titleB }).first().click();
    await expect(editorLocator(p2)).toContainText(`pane-edit ${RUN}`, { timeout: 15_000 });
    await editorLocator(p2).click();
    await p2.keyboard.press("Control+End");
    await p2.keyboard.insertText(` from-ctx2 ${RUN}`);
    await expect(paneEditor(page)).toContainText(`from-ctx2 ${RUN}`, { timeout: 15_000 });

    // Reload restores the pane with content.
    await page.reload();
    await expect(pane(page)).toBeVisible();
    await expect(paneEditor(page)).toContainText(`pane-edit ${RUN}`, { timeout: 15_000 });
    await expect(page).toHaveURL(new RegExp(`\\?pane=${idB}$`));

    // A plain click on a sidebar row changes the main note and keeps the pane.
    await page.getByRole("link", { name: titleB }).first().click();
    await expect(page.getByLabel("Note title")).toHaveValue(titleB);
    await expect(page).toHaveURL(new RegExp(`\\?pane=${idB}$`));
    await expect(pane(page)).toBeVisible();
    await page.getByRole("link", { name: titleA }).first().click();
    await expect(page.getByLabel("Note title")).toHaveValue(titleA);
    await expect(page).toHaveURL(new RegExp(`\\?pane=${idB}$`));
    await expect(paneEditor(page)).toContainText(`pane-edit ${RUN}`);
    await page.setViewportSize({ width: 1920, height: 1000 });
    await expect(editorLocator(page)).toBeVisible({ timeout: 15_000 });
    await expect(paneEditor(page)).toBeVisible();
    await shot(page, "1920-open");
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(editorLocator(page)).toBeVisible({ timeout: 15_000 });
    await expect(paneEditor(page)).toBeVisible();
    await shot(page, "1024-open");
    await page.setViewportSize({ width: 800, height: 768 });
    await expect(editorLocator(page)).toBeVisible({ timeout: 15_000 });
    await expect(paneEditor(page)).toBeVisible();
    await shot(page, "800-open");
    await page.setViewportSize({ width: 1280, height: 800 });

    // Same note in both panes.
    await altClickRow(page, titleA);
    await expect(page).toHaveURL(new RegExp(`\\?pane=${idA}$`));
    await expect(paneEditor(page)).toContainText(`main-edit ${RUN}`, { timeout: 15_000 });
    await paneEditor(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText(` dup ${RUN}`);
    await expect(editorLocator(page)).toContainText(`dup ${RUN}`, { timeout: 15_000 });
    await shot(page, "1280-same-note");

    // Close.
    await pane(page).getByRole("button", { name: "Close split pane" }).click();
    await expect(pane(page)).toHaveCount(0);
    expect(page.url()).not.toContain("pane=");
    await expect(editorLocator(page)).toContainText(`dup ${RUN}`);

    // Bad ids.
    await page.goto(`${urlA}?pane=00000000-0000-4000-8000-000000000000`);
    await expect(pane(page)).toBeVisible();
    await expect(pane(page).getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await shot(page, "1280-missing-note");
    await page.goto(`${urlA}?pane=not-a-uuid`);
    await expect(pane(page)).toHaveCount(0);
    await expect(editorLocator(page)).toBeVisible();

    // Phone: no pane.
    await page.goto(`${urlA}?pane=${idB}`);
    await expect(pane(page)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(pane(page)).toHaveCount(0);
    await expect(editorLocator(page)).toBeVisible();
    await shot(page, "390-phone");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(pane(page)).toBeVisible();

    // Other user: no access -> graceful error; viewer -> read-only.
    const stranger = randomEmail();
    const viewer = randomEmail();
    const pw = "e2e-split-pane-pw-1";
    await createUserViaInvite(page, { email: stranger, password: pw, displayName: "E2E Stranger" });
    await createUserViaInvite(page, { email: viewer, password: pw, displayName: "E2E Pane Viewer" });
    const shared = await page.request.put(`/api/notes/${idB}/shares`, { data: { email: viewer, role: "viewer" } });
    expect(shared.status(), await shared.text()).toBe(200);

    const ctx3 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    ctxs.push(ctx3);
    const p3 = await ctx3.newPage();
    await loginAs(p3, stranger, pw);
    await createNote(p3, `E2E stranger ${RUN}`);
    await p3.goto(`${p3.url().split("?")[0]}?pane=${idB}`);
    await expect(pane(p3)).toBeVisible();
    await expect(pane(p3).getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await expect(pane(p3).locator('[contenteditable="true"]')).toHaveCount(0);
    await expect(pane(p3)).not.toContainText(`seed B ${RUN}`);
    await shot(p3, "1280-no-access");

    const ctx4 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    ctxs.push(ctx4);
    const p4 = await ctx4.newPage();
    await loginAs(p4, viewer, pw);
    await createNote(p4, `E2E viewer main ${RUN}`);
    await p4.goto(`${p4.url().split("?")[0]}?pane=${idB}`);
    await expect(pane(p4).getByRole("heading", { name: titleB })).toBeVisible({ timeout: 15_000 });
    await expect(pane(p4)).toContainText(`seed B ${RUN}`, { timeout: 15_000 });
    await expect(pane(p4).locator('[contenteditable="true"]')).toHaveCount(0);
    await shot(p4, "1280-viewer-pane");
    void baseURL;
  } finally {
    for (const c of ctxs) await c.close();
  }
});

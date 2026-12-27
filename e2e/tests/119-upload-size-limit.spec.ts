import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADMIN, adminNav, createNote, editorLocator, loginAs, openSiteAdmin, setUploadMaxMib } from "./helpers.js";
import { RUN, createAccount, openAs } from "./knowledge-helpers.js";

/**
 * The document upload limit in MiB (#733): an admin changes it on the Site limits page, and the next file a person adds to a
 * note is judged by the new value. The integration tests pin the server's 413 and the 50 MiB default. The 413 isn't checked
 * here because the server closes the connection without reading the rest, so the browser may see a reset instead.
 */

const FILE_BYTES = 1_572_864;
const UPLOADS = /\/api\/notes\/[^/]+\/uploads$/;

/** Every line is different, so a download that lost or repeated a part would not compare equal. */
function numberedLines(bytes: number): string {
  let text = "";
  for (let n = 1; text.length < bytes; n++) text += `line ${n}\n`;
  return text.slice(0, bytes);
}

async function pasteTextFile(page: Page, name: string, text: string): Promise<void> {
  const editor = editorLocator(page);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await editor.evaluate(
    (target, file) => {
      const data = new DataTransfer();
      data.items.add(new File([file.text], file.name, { type: "text/plain" }));
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
    { name, text },
  );
}

async function saveUploadLimit(page: Page, dialog: Locator, mib: string): Promise<void> {
  const saved = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/admin/limits" && r.request().method() === "PATCH");
  await dialog.getByRole("textbox", { name: "Upload size limit", exact: true }).fill(mib);
  await dialog.getByRole("region", { name: "Uploads and notes" }).getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).status()).toBe(200);
}

test("119-1 lowering the upload limit refuses a file in the note without sending it; raising it lets the same file in, and its viewer offers the whole file as a download", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const adminContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const adminPage = await adminContext.newPage();
  await loginAs(adminPage, ADMIN.email, ADMIN.password);
  const { context, page } = await openAs(browser, alice, { viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  try {
    await setUploadMaxMib(adminPage, null);
    await adminPage.goto("/");
    const dialog = await openSiteAdmin(adminPage);
    await adminNav(adminPage, "Site limits");
    const row = dialog.getByRole("group", { name: "Upload size limit", exact: true });
    await expect(row.getByRole("textbox")).toHaveValue("50");
    await expect(row.getByText("Adjusted")).toHaveCount(0);
    await saveUploadLimit(adminPage, dialog, "1");
    await expect(row.getByText("Adjusted")).toBeVisible();

    let uploads = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && UPLOADS.test(new URL(request.url()).pathname)) uploads += 1;
    });
    await createNote(page, `Upload limit ${RUN}`);
    const editor = editorLocator(page);
    const name = `readings-${RUN}.txt`;
    const text = numberedLines(FILE_BYTES);
    await pasteTextFile(page, name, text);
    const status = editor.locator("[data-upload-state]");
    await expect(status).toHaveAttribute("data-upload-state", "failed", { timeout: 15_000 });
    await expect(status).toContainText("This file is 1.5 MB; the limit for this type is 1 MB.");
    expect(uploads).toBe(0);

    await saveUploadLimit(adminPage, dialog, "2");
    await pasteTextFile(page, name, text);
    const link = editor.locator(".bn-file-name a", { hasText: name });
    await expect(link).toBeVisible({ timeout: 20_000 });
    expect(uploads).toBe(1);

    // A selected file block's toolbar can cover its own name; focusing the title drops the selection.
    await page.getByLabel("Note title").click();
    await link.click();
    const viewer = page.getByRole("dialog", { name });
    const notice = viewer.locator("[data-file-preview-notice]");
    await expect(notice).toContainText("Only the first 1 MB is shown. Download the file to see all of it.");
    await expect(viewer.locator("pre")).toContainText("line 1 line 2 line 3");
    const download = page.waitForEvent("download");
    await notice.getByRole("link", { name: "Download", exact: true }).click();
    const file = await readFile(await (await download).path());
    expect(file.length).toBe(FILE_BYTES);
    expect(file.toString("utf8") === text, "the download holds the whole file").toBe(true);
  } finally {
    await setUploadMaxMib(adminPage, null);
    await context.close();
    await adminContext.close();
  }
});

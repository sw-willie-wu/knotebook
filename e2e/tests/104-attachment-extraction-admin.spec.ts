import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { ExtractionStatusDto } from "../../packages/shared/src/extraction.js";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, adminNav, loginAs, openSiteAdmin } from "./helpers.js";

// The OCR setting is shared by the whole stack, so each case resets it through the API before and after.
async function resetOcrMode(request: APIRequestContext): Promise<void> {
  const login = await request.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } });
  expect(login.status(), `POST /api/auth/login → HTTP ${login.status()}`).toBe(200);
  const res = await request.patch("/api/admin/extraction", { data: { ocrMode: "sidecar" } });
  expect(res.status(), `PATCH /api/admin/extraction → HTTP ${res.status()} ${await res.text()}`).toBe(200);
}

async function extractionStatus(request: APIRequestContext): Promise<ExtractionStatusDto> {
  const res = await request.get("/api/admin/extraction");
  expect(res.status(), `GET /api/admin/extraction → HTTP ${res.status()}`).toBe(200);
  return (await res.json()) as ExtractionStatusDto;
}

async function openPlugins(page: Page) {
  await page.goto("/");
  await openSiteAdmin(page);
  await adminNav(page, "Plugins");
  return page.getByRole("region", { name: "Attachment text extraction" });
}

test.beforeEach(async ({ request }) => {
  await resetOcrMode(request);
});

test.afterEach(async ({ request }) => {
  await resetOcrMode(request);
});

test("104-1 the plugins page shows the stub extractor as connected with OCR available", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const region = await openPlugins(page);

  await expect(region.getByText("Connected", { exact: true })).toBeVisible();
  await expect(region.getByText(/^OCR image · version /)).toBeVisible();
  const ocr = region.getByRole("switch", { name: "Recognise scanned pages (OCR)" });
  await expect(ocr).toBeChecked();
  await expect(ocr).toBeEnabled();
  await expect(region.getByText("This extractor image has no OCR", { exact: false })).toHaveCount(0);
});

test("104-2 turning OCR off survives a reload", async ({ page }) => {
  await loginAs(page, ADMIN.email, ADMIN.password);
  const region = await openPlugins(page);
  const ocr = region.getByRole("switch", { name: "Recognise scanned pages (OCR)" });
  await expect(ocr).toBeChecked();

  await ocr.click();
  await expect(ocr).not.toBeChecked();
  await expect(ocr).not.toHaveAttribute("aria-disabled", "true");
  await expect(region.getByRole("alert")).toHaveCount(0);

  await page.reload();
  await expect(ocr).not.toBeChecked();
  expect((await extractionStatus(page.request)).ocrMode).toBe("off");
});

test("104-3 an uploaded text attachment is extracted by the stub and counted on the plugins page", async ({ page }) => {
  // The server starts a round every 30 seconds, so waiting for the queue to drain and then for this file can take two rounds.
  test.setTimeout(150_000);
  await loginAs(page, ADMIN.email, ADMIN.password);
  // Earlier specs may have left attachments in the queue; counting from an empty queue makes the expected total exact.
  await expect.poll(async () => (await extractionStatus(page.request)).counts.pending, { timeout: 60_000 }).toBe(0);
  const before = (await extractionStatus(page.request)).counts;

  const created = await page.request.post("/api/notes", { headers: { Origin: E2E_ORIGIN }, data: { title: `Extraction ${Date.now()}` } });
  expect(created.status(), await created.text()).toBe(201);
  const { id: noteId } = (await created.json()) as { id: string };
  const upload = await page.request.post(`/api/notes/${noteId}/uploads`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: { file: { name: "minutes.txt", mimeType: "text/plain", buffer: Buffer.from("Quarterly review minutes\n") } },
  });
  expect(upload.status(), await upload.text()).toBe(201);

  await expect
    .poll(async () => (await extractionStatus(page.request)).counts, { timeout: 60_000 })
    .toEqual({ ...before, done: before.done + 1 });

  const region = await openPlugins(page);
  const progress = region.getByRole("group", { name: "Extraction progress" });
  await expect(progress.getByText(`Extracted: ${before.done + 1}`, { exact: true })).toBeVisible();
  await expect(progress.getByText("Not yet extracted: 0", { exact: true })).toBeVisible();
});

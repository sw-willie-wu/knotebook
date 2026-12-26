import { expect, request as pwRequest, test, type APIRequestContext } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, adminNav, loginAs, openSiteAdmin } from "./helpers.js";

/**
 * The bulk download settings on Site admin → Site limits (#396). How the queue itself behaves (ordering, caps, temp files,
 * revoking) needs timing control and is covered by the server integration tests.
 */

const BULK_KEYS = ["exportConcurrency", "exportPerUser", "exportQueueMax", "exportQueueWaitMs", "exportMaxNotes", "exportIdleMs"];

let admin: APIRequestContext;

async function resetLimits(): Promise<void> {
  const set = Object.fromEntries(BULK_KEYS.map(k => [k, null]));
  const res = await admin.patch("/api/admin/limits", { data: { set } });
  expect(res.status(), await res.text()).toBe(200);
}

test.beforeAll(async () => {
  admin = await pwRequest.newContext({ baseURL: E2E_ORIGIN });
  const login = await admin.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } });
  expect(login.status()).toBe(200);
  await resetLimits();
});

test.afterAll(async () => {
  try {
    await resetLimits();
  } finally {
    await admin?.dispose();
  }
});

test("96-1 the bulk download rows are on Site limits in English and 繁體中文, a change applies at once, and the proxy hint is shown", async ({ browser }) => {
  const ctxEn = await browser.newContext({ locale: "en-US", viewport: { width: 1400, height: 1000 } });
  const page = await ctxEn.newPage();
  await loginAs(page, ADMIN.email, ADMIN.password);
  await page.goto("/");
  const dialog = await openSiteAdmin(page);
  await adminNav(page, "Site limits");
  const labels = ["Simultaneous packings", "Notes per download", "Downloads per person", "Download queue size", "Longest queue wait", "Idle limit while sending"];
  for (const l of labels) await expect(dialog.getByRole("group", { name: l })).toBeVisible();
  const section = dialog.getByRole("region", { name: "Bulk transfer" });
  await expect(section).toBeVisible();
  await expect(dialog.getByRole("group", { name: "Longest queue wait" })).toContainText("proxy_read_timeout");

  const perPerson = dialog.getByRole("group", { name: "Downloads per person" });
  await perPerson.getByRole("textbox").fill("2");
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await expect(perPerson.getByText("Adjusted")).toBeVisible();
  const saved = await admin.get("/api/admin/limits");
  const { items } = (await saved.json()) as { items: { key: string; value: number; source: string }[] };
  expect(items.find(i => i.key === "exportPerUser")).toMatchObject({ value: 2, source: "admin" });
  await perPerson.getByRole("button", { name: "Restore default" }).click();
  await expect(perPerson.getByText("Adjusted")).toHaveCount(0);
  await ctxEn.close();

  const ctxZh = await browser.newContext({ locale: "zh-TW", viewport: { width: 1400, height: 1000 } });
  const pz = await ctxZh.newPage();
  // The sign-in form is in Chinese too, so sign in through the API (the cookie lands in this context).
  expect((await ctxZh.request.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } })).status()).toBe(200);
  await pz.goto("/admin/limits");
  const zd = pz.getByRole("dialog");
  for (const l of ["同時打包數", "每包篇數上限", "每人同時下載上限", "下載佇列上限", "下載排隊最長等待", "傳輸閒置上限"]) {
    await expect(zd.getByText(l, { exact: true }).first()).toBeVisible();
  }
  await expect(zd.getByText("proxy_read_timeout").first()).toBeVisible();
  await ctxZh.close();
});

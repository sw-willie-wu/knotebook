import { expect, test, type Page } from "@playwright/test";
import { ADMIN, createNote, loginAs } from "./helpers.js";

const RUN = Date.now();

async function sidebarWidth(page: Page): Promise<number> {
  const box = await page.getByRole("complementary").boundingBox();
  expect(box).not.toBeNull();
  return Math.round(box!.width);
}

async function waitForNotePage(page: Page): Promise<void> {
  // The lazy NotePage's fallback shell is replaced once it loads; touching the sidebar before that races the swap.
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();
}

test("collapse the sidebar at 1280 px: button, reload, dock back at the saved width, drawer search while collapsed [sc:search]", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E collapse ${RUN}`);
  await page.evaluate(() => window.localStorage.setItem("sidebar.width", "400"));
  await page.reload();
  await waitForNotePage(page);

  const sidebar = page.getByRole("complementary");
  await expect(sidebar).toBeVisible();
  expect(await sidebarWidth(page)).toBe(400);
  await expect(page.getByRole("button", { name: "Show sidebar" })).toHaveCount(0);

  await sidebar.getByRole("button", { name: "Hide sidebar" }).click();
  await expect(sidebar).toHaveCount(0);
  const dock = page.getByRole("button", { name: "Show sidebar" });
  await expect(dock).toBeVisible();

  await page.reload();
  await waitForNotePage(page);
  await expect(page.getByRole("complementary")).toHaveCount(0);
  await expect(dock).toBeVisible();

  await page.keyboard.press("ControlOrMeta+k");
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("textbox", { name: "Search notes" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole("complementary")).toHaveCount(0);

  await dock.click();
  await expect(page.getByRole("complementary")).toBeVisible();
  await expect(drawer).toHaveCount(0);
  expect(await sidebarWidth(page)).toBe(400);
  await expect(page.getByRole("button", { name: "Show sidebar" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("sidebar.collapsed"))).toBeNull();

  await page.reload();
  await waitForNotePage(page);
  await expect(page.getByRole("complementary")).toBeVisible();
});

test("Ctrl+\\ toggles the sidebar at 1280 px and the drawer below it [sc:toggleSidebar]", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E collapse keys ${RUN}`);
  await waitForNotePage(page);

  await page.keyboard.press("ControlOrMeta+\\");
  await expect(page.getByRole("complementary")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+\\");
  await expect(page.getByRole("complementary")).toBeVisible();

  await page.setViewportSize({ width: 1000, height: 800 });
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await page.keyboard.press("ControlOrMeta+\\");
  await expect(drawer).toBeVisible();
  await page.keyboard.press("ControlOrMeta+\\");
  await expect(drawer).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByRole("complementary")).toBeVisible();
});

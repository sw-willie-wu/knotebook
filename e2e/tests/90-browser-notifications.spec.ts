import { expect, test, type Page } from "@playwright/test";
import { RUN, apiCreateNote, createAccount, openAs } from "./knowledge-helpers.js";
import { bell, popover } from "./notification-helpers.js";
import { enableFromBell, handleOf, isSubscriptionPut, loseFocus, makePushKeys, mention, openAdmin, outcomesFor, stubPushManager } from "./push-helpers.js";

test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1440, height: 900 };
const LIVE = { timeout: 20_000 };

async function share(owner: Page, noteId: string, email: string): Promise<void> {
  const res = await owner.request.put(`/api/notes/${noteId}/shares`, { data: { email, role: "editor" } });
  expect(res.status(), await res.text()).toBe(200);
}

test("90-1 the bell asks once, and \"No thanks\" is remembered for this user", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  try {
    await stubPushManager(a.context);
    await a.page.reload();
    await bell(a.page).click();
    const turnOn = popover(a.page).getByRole("button", { name: "Turn on" });
    await expect(turnOn).toBeVisible(LIVE);
    await popover(a.page).getByRole("button", { name: "No thanks" }).click();
    await expect(turnOn).toHaveCount(0);

    const userId = ((await (await a.page.request.get("/api/auth/me")).json()) as { id: string }).id;
    const runtimeLoaded = a.page.waitForResponse((res) => /push-runtime-[^/]*\.js/.test(res.url()));
    await a.page.reload();
    await bell(a.page).click();
    await runtimeLoaded;
    await expect(popover(a.page)).toBeVisible(LIVE);
    await expect(popover(a.page).getByRole("button", { name: "Turn on" })).toHaveCount(0);

    // Same page, same timing: forgetting the answer brings the card back, so the absence above came from the stored answer.
    await a.page.keyboard.press("Escape");
    await expect(popover(a.page)).toHaveCount(0);
    await a.page.evaluate((key) => localStorage.removeItem(key), `knotebook:push-answered:${userId}`);
    await bell(a.page).click();
    await expect(popover(a.page).getByRole("button", { name: "Turn on" })).toBeVisible(LIVE);
  } finally {
    await a.context.close();
  }
});

test("90-2 turning on from the bell subscribes this device, and pushes skip the tab that is watching", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const bob = await createAccount(browser, "bob");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  const b = await openAs(browser, bob, { viewport: DESKTOP });
  const admin = await openAdmin(browser);
  try {
    await stubPushManager(a.context, makePushKeys());
    await a.page.reload();
    const endpoint = await enableFromBell(a.page);
    expect(endpoint).toContain("https://fcm.googleapis.com/fcm/send/e2e-");

    const note = await apiCreateNote(b.page, `E2E push ${RUN}`, "Body.");
    await share(b.page, note.id, alice.email);
    const aliceHandle = await handleOf(a.page);

    const watched = await mention(b.page, a.page, note.id, aliceHandle);
    await expect.poll(() => outcomesFor(admin.page, endpoint, watched), LIVE).toContain("viewing");
    expect(await outcomesFor(admin.page, endpoint, watched)).not.toContain("sent");

    await loseFocus(a.page);
    // The blur report reaches the server asynchronously, so a mention sent right after it can still be skipped; keep mentioning until one is pushed.
    await expect
      .poll(
        async () => {
          const id = await mention(b.page, a.page, note.id, aliceHandle);
          return (await outcomesFor(admin.page, endpoint, id)).includes("sent");
        },
        { timeout: 30_000, intervals: [500, 1000, 1000, 2000] },
      )
      .toBe(true);
  } finally {
    await a.context.close();
    await b.context.close();
    await admin.context.close();
  }
});

test("90-3 the settings switch shows the real state and turning it off stops pushes", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const bob = await createAccount(browser, "bob");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  const b = await openAs(browser, bob, { viewport: DESKTOP });
  const admin = await openAdmin(browser);
  try {
    await stubPushManager(a.context, makePushKeys());
    await a.page.reload();
    const endpoint = await enableFromBell(a.page);
    const note = await apiCreateNote(b.page, `E2E push switch ${RUN}`, "Body.");
    await share(b.page, note.id, alice.email);
    const aliceHandle = await handleOf(a.page);

    await a.page.goto("/settings/account");
    const sw = a.page.locator("#browser-notifications");
    await expect(sw).toBeChecked(LIVE);

    const off = a.page.waitForResponse((res) => isSubscriptionPut(res) && res.request().postDataJSON()?.enabled === false);
    await sw.click();
    expect((await off).status()).toBe(200);
    await expect(sw).not.toBeChecked();

    // A second, still-enabled device of the same account proves pushes were flowing in this window, so silence on the first one means something.
    const second = await openAs(browser, alice, { viewport: DESKTOP });
    try {
      await stubPushManager(second.context, makePushKeys());
      await second.page.reload();
      const otherEndpoint = await enableFromBell(second.page);
      expect(otherEndpoint).not.toBe(endpoint);
      await loseFocus(second.page);
      await loseFocus(a.page);

      const id = await mention(b.page, a.page, note.id, aliceHandle);
      await expect.poll(() => outcomesFor(admin.page, otherEndpoint, id), LIVE).toContain("sent");
      expect(await outcomesFor(admin.page, endpoint, id)).toEqual([]);
      await mention(b.page, a.page, note.id, aliceHandle);
      expect(await outcomesFor(admin.page, endpoint, id)).toEqual([]);
    } finally {
      await second.context.close();
    }

    const on = a.page.waitForResponse((res) => isSubscriptionPut(res) && res.request().postDataJSON()?.enabled === true && res.status() === 200);
    await sw.click();
    await on;
    await expect(sw).toBeChecked();
  } finally {
    await a.context.close();
    await b.context.close();
    await admin.context.close();
  }
});

test("90-4 the agent sub-switch is saved for the account", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  try {
    await stubPushManager(a.context, makePushKeys());
    await a.page.goto("/settings/account");
    const agents = a.page.locator("#browser-notifications-agents");
    await expect(agents).toBeVisible(LIVE);
    const initial = await agents.isChecked();
    const saved = a.page.waitForResponse((res) => res.url().endsWith("/api/push/settings") && res.request().method() === "PATCH");
    await agents.click();
    expect((await saved).status()).toBe(200);
    await expect(agents).toHaveAttribute("aria-checked", String(!initial));

    await a.page.reload();
    await expect(a.page.locator("#browser-notifications-agents")).toHaveAttribute("aria-checked", String(!initial), LIVE);
  } finally {
    await a.context.close();
  }
});

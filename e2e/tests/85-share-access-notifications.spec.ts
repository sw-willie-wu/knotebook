import { expect, test, type Page } from "@playwright/test";
import { RUN, apiCreateNote, createAccount, openAs } from "./knowledge-helpers.js";
import { badge, bell, popover, reloadUntilSocketLive } from "./notification-helpers.js";

test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1440, height: 900 };
const LIVE = { timeout: 20_000 };

// A viewer sees the title as a heading, not as the editable title box.
const noteOpen = (page: Page, title: string) => expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible({ timeout: 15_000 });

test("85-1 a sharee hears about the share, opens the note, loses it to the trash, and gets it back on restore", async ({ browser }) => {
  test.setTimeout(240_000);
  const alice = await createAccount(browser, "alice");
  const bob = await createAccount(browser, "bob");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  const b = await openAs(browser, bob, { viewport: DESKTOP });
  try {
    const title = `E2E shared ${RUN}`;
    const note = await apiCreateNote(a.page, title, "Shared body.");

    await reloadUntilSocketLive(b.page);
    await expect(bell(b.page)).toBeVisible({ timeout: 15_000 });
    await expect(badge(b.page)).toHaveCount(0);

    const shared = await a.page.request.put(`/api/notes/${note.id}/shares`, { data: { email: bob.email, role: "viewer" } });
    expect(shared.status(), await shared.text()).toBe(200);
    await expect(badge(b.page)).toHaveText("1", LIVE);

    await bell(b.page).click();
    const shareRow = popover(b.page).getByTestId("notification").filter({ hasText: `${alice.displayName} shared “${title}” with you` });
    await expect(shareRow).toBeVisible(LIVE);
    await expect(shareRow.getByTestId("notification-open")).toBeVisible();
    await shareRow.getByTestId("notification-open").click();
    await noteOpen(b.page, title);

    const trashed = await a.page.request.delete(`/api/notes/${note.id}`);
    expect(trashed.status(), await trashed.text()).toBeLessThan(300);
    await expect(badge(b.page)).toHaveText("1", LIVE);

    await bell(b.page).click();
    const trashRow = popover(b.page).getByTestId("notification").filter({ hasText: `moved “${title}” to the trash` });
    await expect(trashRow).toBeVisible(LIVE);
    await expect(trashRow.getByTestId("notification-open")).toHaveCount(0);
    await expect(shareRow).toContainText("You can't open this note any more.");
    await expect(shareRow.getByTestId("notification-open")).toHaveCount(0);

    const restored = await a.page.request.post("/api/trash/restore", { data: { ids: [note.id] } });
    expect(restored.status(), await restored.text()).toBeLessThan(300);

    // The lazy note page first renders a fallback shell that is then swapped, which would reset an already opened bell.
    await b.page.goto("/");
    await expect(bell(b.page)).toBeVisible({ timeout: 15_000 });
    await bell(b.page).click();
    const reopened = popover(b.page).getByTestId("notification").filter({ hasText: `moved “${title}” to the trash` });
    await expect(reopened.getByTestId("notification-open")).toBeVisible(LIVE);
    await reopened.getByTestId("notification-open").click();
    await noteOpen(b.page, title);

    // The actor never hears about her own actions.
    await reloadUntilSocketLive(a.page);
    await expect(bell(a.page)).toBeVisible({ timeout: 15_000 });
    await expect(badge(a.page)).toHaveCount(0);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

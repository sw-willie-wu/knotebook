import { expect, test, type Locator, type Page } from "@playwright/test";
import { RUN, apiCreateGroup, apiCreateNote, createAccount, openAs, openNote } from "./knowledge-helpers.js";
import { pdfBytes } from "./upload-fixtures.js";

test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

async function openReferencesPanel(page: Page): Promise<Locator> {
  const bubble = page.getByTestId("references-bubble");
  if (!(await bubble.isVisible())) await page.getByTestId("corner-toggle").click();
  await bubble.click();
  const panel = page.getByTestId("references-panel");
  await expect(panel).toBeVisible();
  return panel;
}

function category(panel: Locator, kind: "note" | "file" | "link"): Locator {
  return panel.getByTestId(`references-category-${kind}`);
}

test("91-1 references panel: pick a note, add and reuse a link, upload, count, open, remove, change log, read-only view, moved note, phone sheet", async ({ browser }) => {
  test.setTimeout(240_000);
  const alice = await createAccount(browser, "alice");
  const bob = await createAccount(browser, "bob");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  const b = await openAs(browser, bob, { viewport: DESKTOP });
  const phone = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    const titleA = `E2E refs A ${RUN}`;
    const titleB = `E2E refs B ${RUN}`;
    const noteA = await apiCreateNote(a.page, titleA, "Note A body.");
    await apiCreateNote(a.page, titleB, "Note B body.");
    const shared = await a.page.request.put(`/api/notes/${noteA.id}/shares`, { data: { email: bob.email, role: "viewer" } });
    expect(shared.status(), await shared.text()).toBe(200);

    await openNote(a.page, noteA, titleA);
    const panel = await openReferencesPanel(a.page);
    await expect(panel.getByText("Removing only takes the reference off this note", { exact: false })).toBeVisible();
    await expect(category(panel, "note").getByText("Nothing referenced yet")).toBeVisible({ timeout: 15_000 });

    // Notes: pick B from the space's notes.
    await category(panel, "note").getByRole("button", { name: "Pick notes from this space" }).click();
    const noteDialog = a.page.getByRole("dialog", { name: "Pick notes from this space" });
    await expect(noteDialog).toBeVisible();
    await noteDialog.getByRole("searchbox", { name: "Search" }).fill(titleB);
    await noteDialog.getByText(titleB, { exact: true }).click();
    await noteDialog.getByRole("button", { name: "Add (1)" }).click();
    await expect(noteDialog).toHaveCount(0);
    await expect(category(panel, "note").getByText(titleB, { exact: true })).toBeVisible();

    // Links: a titled link, then the same address in another spelling is reused and keeps the first title.
    const links = category(panel, "link");
    await links.getByRole("button", { name: "Add link" }).click();
    await links.getByLabel("Address").fill("https://example.com/docs");
    await links.getByLabel("Title (optional)").fill("Example docs");
    await links.getByRole("button", { name: "Add", exact: true }).click();
    await expect(links.getByText("Example docs", { exact: true })).toBeVisible();
    await expect(links.getByLabel("Address")).toHaveCount(0);

    await links.getByRole("button", { name: "Add link" }).click();
    await links.getByLabel("Address").fill("HTTPS://Example.COM:443/docs");
    await links.getByLabel("Title (optional)").fill("Other title");
    await links.getByRole("button", { name: "Add", exact: true }).click();
    await expect(links.getByLabel("Address")).toHaveCount(0);
    await expect(links.getByText("Example docs", { exact: true })).toHaveCount(1);
    await expect(links.getByText("Other title")).toHaveCount(0);

    // Files: upload a PDF.
    await a.page.getByTestId("references-file-input").setInputFiles({ name: "reading.pdf", mimeType: "application/pdf", buffer: Buffer.from(pdfBytes()) });
    await expect(category(panel, "file").getByText("reading.pdf", { exact: true })).toBeVisible({ timeout: 20_000 });

    // The bubble's name carries the count.
    await expect(a.page.getByTestId("references-bubble")).toHaveAccessibleName("References (3)");

    // The link opens in a new tab without an opener.
    const open = links.getByRole("link", { name: "Open in new tab" });
    await expect(open).toHaveAttribute("href", "https://example.com/docs");
    await expect(open).toHaveAttribute("target", "_blank");
    await expect(open).toHaveAttribute("rel", "noopener noreferrer");

    // Removing needs no confirmation and only drops the reference.
    await links.getByRole("button", { name: "Remove reference (does not delete)" }).click();
    await expect(links.getByText("Example docs", { exact: true })).toHaveCount(0);
    await expect(a.page.getByTestId("references-bubble")).toHaveAccessibleName("References (2)");

    // Change log: four entries, newest first.
    await panel.getByRole("button", { name: "Change log" }).click();
    const log = panel.getByTestId("reference-log");
    const events = log.locator('li[data-testid^="reference-event-"]');
    await expect(events).toHaveCount(4);
    const expected: Array<[string, string]> = [
      ["Removed", "Example docs"],
      ["Uploaded", "reading.pdf"],
      ["Added link", "Example docs"],
      ["Added", titleB],
    ];
    for (const [i, [action, target]] of expected.entries()) {
      await expect(events.nth(i)).toContainText(action);
      await expect(events.nth(i).getByTestId("reference-event-target")).toHaveText(target);
    }
    await log.getByRole("button", { name: "Back to references" }).click();
    await expect(log).toHaveCount(0);

    // A viewer sees the list but no add or remove controls.
    await b.page.goto(noteA.path);
    await expect(b.page.getByRole("heading", { level: 1, name: titleA, exact: true })).toBeVisible({ timeout: 15_000 });
    const bobPanel = await openReferencesPanel(b.page);
    await expect(category(bobPanel, "file").getByText("reading.pdf", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(bobPanel.getByRole("button", { name: "Pick notes from this space" })).toHaveCount(0);
    await expect(bobPanel.getByRole("button", { name: "Upload" })).toHaveCount(0);
    await expect(bobPanel.getByRole("button", { name: "Add link" })).toHaveCount(0);
    await expect(bobPanel.getByRole("button", { name: "Remove reference (does not delete)" })).toHaveCount(0);

    // Move A into a group where bob can only read: the file now lives in a space bob cannot see.
    const groupId = await apiCreateGroup(a.page, `E2E refs group ${RUN}`);
    const readerRole = await a.page.request.post(`/api/groups/${groupId}/roles`, {
      data: { name: "Reader", permissions: { create: false, edit: false, delete: false, managePublicLink: false, manageMembers: false, manageGroup: false } },
    });
    expect(readerRole.status(), await readerRole.text()).toBe(201);
    const { id: readerRoleId } = (await readerRole.json()) as { id: string };
    const member = await a.page.request.put(`/api/groups/${groupId}/members`, { data: { email: bob.email, roleId: readerRoleId } });
    expect(member.status(), await member.text()).toBe(200);
    const moved = await a.page.request.post(`/api/notes/${noteA.id}/move`, { data: { groupId } });
    expect(moved.status(), await moved.text()).toBe(200);
    const movedPath = `/g/${groupId}/${((await moved.json()) as { slug: string }).slug}`;

    await b.page.goto(movedPath);
    await expect(b.page.getByRole("heading", { level: 1, name: titleA, exact: true })).toBeVisible({ timeout: 15_000 });
    const bobMoved = await openReferencesPanel(b.page);
    await expect(category(bobMoved, "file").getByText("Item you can't access", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(bobMoved.getByText("reading.pdf")).toHaveCount(0);

    // Phone width: no corner stack; the menu opens the full-page sheet.
    await phone.page.goto(movedPath);
    await expect(phone.page.getByRole("textbox", { name: "Note title" })).toHaveValue(titleA, { timeout: 15_000 });
    await phone.page.getByRole("button", { name: "More", exact: true }).click();
    await phone.page.getByRole("menuitem", { name: "References" }).click();
    const sheet = phone.page.getByTestId("references-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(titleB, { exact: true })).toBeVisible({ timeout: 15_000 });
    await sheet.getByRole("button", { name: "Back", exact: true }).click();
    await expect(sheet).toHaveCount(0);
  } finally {
    await a.context.close();
    await b.context.close();
    await phone.context.close();
  }
});

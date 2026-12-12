import { expect, test, type Locator, type Page } from "@playwright/test";
import { RUN, apiCreateNote, createAccount, openAs, openNote } from "./knowledge-helpers.js";
import { callToolOk, closeAgent, createAgent, type Agent } from "./markdown-helpers.js";

test.use({ actionTimeout: 15_000 });

async function openReferencesPanel(page: Page): Promise<Locator> {
  await page.getByTestId("references-bubble").click();
  const panel = page.getByTestId("references-panel");
  await expect(panel).toBeVisible();
  return panel;
}

test("93-1 a link an agent adds over MCP is listed in the AI edit history, and reverting it there takes it off the references panel", async ({ browser }) => {
  test.setTimeout(120_000);
  const alice = await createAccount(browser, "alice");
  const a = await openAs(browser, alice, { viewport: { width: 1440, height: 900 } });
  let agent: Agent | undefined;
  try {
    const title = `E2E agent refs ${RUN}`;
    const linkTitle = `Agent link ${RUN}`;
    const note = await apiCreateNote(a.page, title, "Body.");
    agent = await createAgent(browser, a.page);
    const added = await callToolOk(agent, "add_link_reference", { note_id: note.id, url: `https://example.com/agent-${RUN}`, title: linkTitle });
    expect(added.structuredContent).toMatchObject({ created: true, alreadyReferenced: false });

    await openNote(a.page, note, title);
    const panel = await openReferencesPanel(a.page);
    const links = panel.getByTestId("references-category-link");
    await expect(links.getByText(linkTitle, { exact: true })).toHaveCount(1, { timeout: 15_000 });

    await a.page.getByRole("button", { name: "More", exact: true }).click();
    await a.page.getByRole("menuitem", { name: "AI edit history" }).click();
    const dialog = a.page.getByRole("dialog", { name: "AI edits on this note" });
    await expect(dialog).toBeVisible();
    const row = dialog.locator('li[data-testid^="ai-edit-"]').filter({ has: a.page.locator("code", { hasText: /^add_link_reference$/ }) });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(linkTitle);
    await row.getByRole("button", { name: "Revert", exact: true }).click();
    await expect(a.page.getByText("Edit reverted.", { exact: true })).toBeVisible();
    await expect(row.getByText("Already reverted", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();

    // No reload: the revert invalidates the references query, so the open panel drops the link by itself.
    await expect(panel).toBeVisible();
    await expect(links.getByText(linkTitle, { exact: true })).toHaveCount(0, { timeout: 15_000 });
    await expect(a.page.getByTestId("references-bubble")).toHaveAccessibleName("References");

    await panel.getByRole("button", { name: "Change log" }).click();
    const log = panel.getByTestId("reference-log");
    const events = log.locator('li[data-testid^="reference-event-"]');
    await expect(events).toHaveCount(2);
    await expect(events.nth(0)).toContainText("Reverted");
    await expect(events.nth(0).getByTestId("reference-event-target")).toHaveText(linkTitle);
    await expect(events.nth(1)).toContainText("Added link");
    await expect(events.nth(1).getByTestId("reference-event-target")).toHaveText(linkTitle);
    await expect(events.nth(1).getByTestId("reference-event-reverted")).toBeVisible();
  } finally {
    await closeAgent(agent);
    await a.context.close();
  }
});

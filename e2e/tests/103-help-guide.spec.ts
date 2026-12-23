import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADMIN, createNote, editorLocator, loginAs, waitForEditorSelection } from "./helpers.js";
import { FEATURE_TOPICS } from "../../apps/web/src/components/shortcuts/features.js";
import { RELEASE_HIGHLIGHTS, visibleHighlightItems } from "../../apps/web/src/components/shortcuts/release-highlights.js";

/**
 * The Help window's Features section, the recent releases on What's new, and the typed fence that makes a diagram
 * (the shortcut list's `mermaidFence` entry).
 */

const RUN = Date.now();

const helpDialog = (page: Page): Locator => page.getByRole("dialog", { name: "Help", exact: true });

async function openHelp(page: Page): Promise<Locator> {
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E help guide ${RUN}`);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+/");
  const dialog = helpDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("[data-help-feature]").first()).toBeVisible();
  return dialog;
}

test("typing ```mermaid then Enter or Space makes a diagram with its source open; Esc draws it [sc:mermaidFence]", async ({ page }) => {
  test.setTimeout(90_000);
  await loginAs(page, ADMIN.email, ADMIN.password);
  await createNote(page, `E2E mermaid fence ${RUN}`);
  const editor = editorLocator(page);
  await editor.click();
  await waitForEditorSelection(page);

  const diagrams = page.locator('[data-testid="note-editor"] [data-content-type="mermaid"]');
  const codeBlocks = page.locator('[data-testid="note-editor"] [data-content-type="codeBlock"]');
  const source = page.getByRole("textbox", { name: "Mermaid source" });

  await editor.pressSequentially("```mermaid");
  await page.keyboard.press("Enter");
  await expect(diagrams).toHaveCount(1);
  await expect(codeBlocks).toHaveCount(0);
  await expect(source).toBeFocused();
  await page.keyboard.type("graph LR\n  A[Start] --> B[End]");
  await page.keyboard.press("Escape");
  await expect(diagrams.first().locator("svg[aria-roledescription]")).toBeVisible({ timeout: 20_000 });
  await expect(editor).toBeFocused();

  await editor.pressSequentially("```mermaid ");
  await expect(diagrams).toHaveCount(2);
  await expect(source).toBeFocused();
  await page.keyboard.type("graph TD\n  C[One] --> D[Two]");
  await page.keyboard.press("Escape");
  await expect(diagrams.nth(1).locator("svg[aria-roledescription]")).toBeVisible({ timeout: 20_000 });
});

test("Help: the Features group lists the topics after What's new, and each opens a short guide with a Full guide link", async ({ page }) => {
  test.setTimeout(90_000);
  const dialog = await openHelp(page);

  const features = dialog.getByRole("group", { name: "Features" });
  await expect(features.getByRole("button")).toHaveText(["Knowledge info", "References and libraries", "Comments and notifications"]);

  for (const topic of FEATURE_TOPICS) {
    const button = dialog.locator(`[data-help-feature="${topic.id}"]`);
    await button.click();
    await expect(button).toHaveAttribute("aria-current", "true");
    const card = dialog.locator(`[data-feature-topic="${topic.id}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator("li")).toHaveCount(topic.lines.length);
    const guide = card.getByRole("link", { name: /^Full guide/ });
    await expect(guide).toHaveAttribute("href", new RegExp(`/docs/${topic.guide.replace(".", "\\.")}$`));
    await expect(guide).toHaveAttribute("target", "_blank");
  }

  await expect(dialog.locator("[data-feature-topic]")).toHaveCount(1);
  await expect(dialog.getByRole("region", { name: "Comments and notifications" })).toContainText("Shift+Enter starts a new line");
});

test("Help: What's new lists each recent release under its version, with the changelog links, and an item with a topic opens that guide", async ({ page }) => {
  test.setTimeout(90_000);
  const dialog = await openHelp(page);
  await dialog.getByRole("button", { name: "What's new", exact: true }).click();
  const content = dialog.locator('[data-help-page-content="whatsNew"]');
  await expect(content).toBeVisible();

  const releases = RELEASE_HIGHLIGHTS.map((release) => ({ version: release.version, items: visibleHighlightItems(release.items, true) })).filter((release) => release.items.length > 0);
  expect(releases.length).toBeGreaterThan(1);
  await expect(content.getByRole("heading", { level: 4 })).toHaveText(releases.map((release) => `v${release.version}`));
  for (const release of releases) {
    await expect(content.locator(`[data-release-version="${release.version}"] [data-highlight-id]`)).toHaveCount(release.items.length);
  }
  await expect(content.getByRole("link", { name: "Changelog", exact: true })).toHaveAttribute("href", /\/blob\/main\/CHANGELOG\.md$/);
  await expect(content.getByRole("link", { name: "GitHub releases", exact: true })).toHaveAttribute("href", /\/releases$/);

  const withTopic = releases.flatMap((release) => release.items).find((item) => item.topic !== undefined);
  expect(withTopic, "沒有帶 topic 的項目").toBeDefined();
  const topic = FEATURE_TOPICS.find((t) => t.id === withTopic!.topic)!;
  await content.locator(`[data-highlight-id="${withTopic!.id}"] [data-highlight-topic]`).click();
  const card = dialog.locator(`[data-feature-topic="${topic.id}"]`);
  await expect(card).toBeVisible();
  await expect(dialog.locator(`[data-help-feature="${topic.id}"]`)).toHaveAttribute("aria-current", "true");
  await expect(dialog.locator("[data-shortcuts-content]")).toBeFocused();
});

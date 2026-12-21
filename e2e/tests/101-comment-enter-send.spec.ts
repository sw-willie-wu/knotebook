import { expect, test } from "@playwright/test";
import { RUN, apiCreateNote, createAccount, openAs, openNote } from "./knowledge-helpers.js";

test.use({ actionTimeout: 15_000 });

test("101-1 Enter sends a comment and Shift+Enter starts a new line [sc:commentSend]", async ({ browser }) => {
  test.setTimeout(120_000);
  const alice = await createAccount(browser, "alice");
  const a = await openAs(browser, alice, { viewport: { width: 1440, height: 900 } });
  try {
    const title = `E2E comment enter ${RUN}`;
    const note = await apiCreateNote(a.page, title, "Some text to talk about.");
    await openNote(a.page, note, title);
    await a.page.getByTestId("comments-bubble").click();
    const panel = a.page.getByTestId("comments-panel");
    const composer = panel.getByRole("textbox", { name: "Comment" });
    await expect(composer).toBeFocused({ timeout: 15_000 });

    await a.page.keyboard.type(`first line ${RUN}`);
    await a.page.keyboard.press("Shift+Enter");
    await a.page.keyboard.type(`second line ${RUN}`);
    await expect(panel.getByTestId("comment")).toHaveCount(0);
    await a.page.keyboard.press("Enter");

    const comments = panel.getByTestId("comment");
    await expect(comments).toHaveCount(1, { timeout: 15_000 });
    await expect(composer).toHaveValue("");
    const text = await comments.first().innerText();
    expect(text).toContain(`first line ${RUN}\nsecond line ${RUN}`);
  } finally {
    await a.context.close();
  }
});

import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { ADMIN, createUserViaInvite, loginAs, openSiteAdmin, randomEmail } from "./helpers.js";

const PASSWORD = "e2e-delete-account-pw";
const NOTE_COUNT = 20;
const title = (n: number): string => `Doc ${String(n).padStart(2, "0")}`;

interface NoteRow { id: string; title: string; ownerHandle?: string }

async function loginFresh(browser: Browser, email: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await loginAs(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  return page;
}

async function post(api: APIRequestContext, url: string, data: unknown): Promise<{ id: string }> {
  const res = await api.post(url, { data });
  expect(res.status(), `POST ${url} → HTTP ${res.status()} ${await res.text()}`).toBeLessThan(300);
  return (await res.json()) as { id: string };
}

async function listNotes(api: APIRequestContext): Promise<NoteRow[]> {
  const res = await api.get("/api/notes");
  expect(res.status()).toBe(200);
  return (await res.json()) as NoteRow[];
}

/** The invitations table lists the email too (as the person who used an invitation), so a user row is the one with the enable switch. */
function userRow(dialog: Locator, email: string): Locator {
  return dialog.getByRole("row").filter({ hasText: email }).filter({ has: dialog.page().getByRole("switch") });
}

test("admin deletes a disabled account: per-item transfer or delete with batch quick-picks, then the notes are with the recipient", async ({ browser }) => {
  const aliceEmail = randomEmail();
  const bobEmail = randomEmail();
  // The stack is shared and never reset between specs, so names carry a suffix: another run's accounts mustn't match.
  const tag = randomUUID().slice(0, 6);
  const aliceName = `Alice ${tag}`;
  const bobName = `Bob ${tag}`;
  const adminPage = await (await browser.newContext()).newPage();
  let alice: Page | undefined;
  let bob: Page | undefined;
  try {
    await loginAs(adminPage, ADMIN.email, ADMIN.password);
    await expect(adminPage).toHaveURL(/\/$/);
    await createUserViaInvite(adminPage, { email: aliceEmail, password: PASSWORD, displayName: aliceName });
    await createUserViaInvite(adminPage, { email: bobEmail, password: PASSWORD, displayName: bobName });

    // Alice owns many notes, a folder with one of them, a library link and a note shared with Bob.
    alice = await loginFresh(browser, aliceEmail);
    const folder = await post(alice.request, "/api/folders", { name: "Projects", space: { kind: "personal" } });
    const ids: string[] = [];
    for (let n = 1; n <= NOTE_COUNT; n++) {
      ids.push((await post(alice.request, "/api/notes", n === 1 ? { title: title(n), folderId: folder.id } : { title: title(n) })).id);
    }
    const shared = await alice.request.put(`/api/notes/${ids[1]}/shares`, { data: { email: bobEmail, role: "viewer" } });
    expect(shared.status()).toBeLessThan(300);
    const linkRes = await alice.request.post("/api/spaces/me/items/links", { data: { url: "https://example.org/gone", title: "Gone link" } });
    expect(linkRes.status()).toBe(201);
    const link = ((await linkRes.json()) as { item: { id: string } }).item;
    const referenced = await alice.request.post(`/api/notes/${ids[2]}/references`, { data: { targets: [{ kind: "item", itemId: link.id }] } });
    expect(referenced.status()).toBeLessThan(300);
    await alice.context().close();
    alice = undefined;

    // A live account can't be deleted: the button is there but says why it does nothing.
    const adminDialog = await openSiteAdmin(adminPage);
    const aliceRow = userRow(adminDialog, aliceEmail);
    const deleteButton = aliceRow.getByRole("button", { name: `Delete account for ${aliceEmail}` });
    await expect(deleteButton).toHaveAttribute("aria-disabled", "true");
    await expect(deleteButton).toHaveAttribute("title", "Disable the account first, then delete it.");

    // Step one: disable.
    await aliceRow.getByRole("switch", { name: /Enabled/ }).click();
    await adminPage.getByRole("dialog", { name: "Disable this user?" }).getByRole("button", { name: "Disable" }).click();
    await expect(deleteButton).not.toHaveAttribute("aria-disabled");

    // Step two: the handling screen.
    await deleteButton.click();
    const dialog = adminPage.getByRole("dialog", { name: "Delete account" });
    await expect(dialog.getByRole("heading", { name: `Notes (${NOTE_COUNT})` })).toBeVisible();
    const review = dialog.getByRole("button", { name: "Review deletion" });
    await expect(review).toBeDisabled();
    await expect(dialog.getByText(`0 to transfer, 0 to delete, ${NOTE_COUNT} undecided`)).toBeVisible();
    // Transfer is unavailable until a recipient is chosen, and the screen says so.
    await expect(dialog.getByRole("button", { name: "Transfer all" })).toBeDisabled();

    await dialog.getByRole("combobox", { name: "Transfer to" }).click();
    // Disabled and own accounts aren't offered.
    await expect(adminPage.getByRole("option", { name: new RegExp(aliceName) })).toHaveCount(0);
    await adminPage.getByRole("option", { name: new RegExp(bobName) }).click();

    // Batch quick-pick decides everything at once; the exceptions are then flipped one by one.
    await dialog.getByRole("button", { name: `Transfer all → ${bobName}` }).click();
    await expect(dialog.getByText(`${NOTE_COUNT} to transfer, 0 to delete, 0 undecided`)).toBeVisible();
    await dialog.getByRole("radiogroup", { name: `What to do with ${title(19)}` }).getByRole("radio", { name: "Delete" }).click();
    await dialog.getByRole("radiogroup", { name: `What to do with ${title(20)}` }).getByRole("radio", { name: "Delete" }).click();
    await expect(dialog.getByText(`${NOTE_COUNT - 2} to transfer, 2 to delete, 0 undecided`)).toBeVisible();

    // Folder and library stay decided: keep the folder; the library defaults to transfer.
    await expect(dialog.getByText("Folders (1)")).toBeVisible();
    await dialog.getByRole("button", { name: "Keep all" }).click();
    await expect(review).toBeEnabled();

    // Usability: with 20 notes the dialog still fits the viewport and its buttons stay reachable without scrolling the page.
    const viewport = adminPage.viewportSize()!;
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    await expect(review).toBeInViewport();
    await adminPage.screenshot({ path: test.info().outputPath("delete-account-decide.png") });

    await review.click();
    // The dialog's name follows its title, so the confirmation step is a different name.
    const confirm = adminPage.getByRole("dialog", { name: `Delete ${aliceName} permanently?` });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByText(`${NOTE_COUNT - 2} notes and 1 folders move to ${bobName}.`)).toBeVisible();
    await expect(confirm.getByText("2 notes are deleted permanently, with their attachments. They don't go to the trash.")).toBeVisible();
    await confirm.getByRole("button", { name: "Delete account permanently" }).click();
    await expect(confirm).toBeHidden();
    await expect(userRow(adminDialogOf(adminPage), aliceEmail)).toHaveCount(0);

    // The account is gone and can't sign in.
    const anon = await browser.newContext();
    try {
      const login = await anon.request.post("/api/auth/login", { data: { email: aliceEmail, password: PASSWORD } });
      expect(login.status()).toBe(401);
    } finally {
      await anon.close();
    }

    // Bob has the transferred notes (and not the deleted ones), keeps the share's note, and got the library link.
    bob = await loginFresh(browser, bobEmail);
    const titles = (await listNotes(bob.request)).map((n) => n.title);
    for (let n = 1; n <= NOTE_COUNT - 2; n++) expect(titles, title(n)).toContain(title(n));
    expect(titles).not.toContain(title(19));
    expect(titles).not.toContain(title(20));
    const items = await bob.request.get("/api/spaces/me/items?kind=link");
    expect(items.status()).toBe(200);
    expect(JSON.stringify(await items.json())).toContain("https://example.org/gone");
    const tree = await bob.request.get("/api/folders");
    expect(JSON.stringify(await tree.json())).toContain("Projects");
  } finally {
    await alice?.context().close();
    await bob?.context().close();
    await adminPage.context().close();
  }
});

function adminDialogOf(page: Page): Locator {
  return page.getByRole("dialog", { name: "Site admin" });
}

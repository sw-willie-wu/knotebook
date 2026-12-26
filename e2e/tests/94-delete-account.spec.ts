import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { apiAddGroupMember, apiCreateFolder, apiCreateGroup, apiCreateNote, apiTrashNote, openNote } from "./knowledge-helpers.js";
import { ADMIN, createUserViaInvite, folderRow, loginAs, randomEmail, reEscape, showSidebarTab } from "./helpers.js";

const PASSWORD = "e2e-delete-account-pw";
const FILLER_COUNT = 25;

async function loginFresh(browser: Browser, email: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await loginAs(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  return page;
}

async function getJson<T>(api: APIRequestContext, url: string): Promise<T> {
  const res = await api.get(url);
  expect(res.status(), `GET ${url} → HTTP ${res.status()} ${await res.text()}`).toBe(200);
  return (await res.json()) as T;
}

async function noteIn(api: APIRequestContext, title: string, place: { folderId?: string } = {}): Promise<{ id: string }> {
  const res = await api.post("/api/notes", { data: { title, ...place } });
  expect(res.status(), `POST /api/notes → HTTP ${res.status()} ${await res.text()}`).toBe(201);
  return (await res.json()) as { id: string };
}

/** The invitations table lists the email too (as the person who used an invitation), so a user row is the one with the enable switch. */
function userRow(dialog: Locator, email: string): Locator {
  return dialog.getByRole("row").filter({ hasText: email }).filter({ has: dialog.page().getByRole("switch") });
}

/** Same steps as `openSiteAdmin`, whose menu trigger is named "admin": this account has its own display name. */
async function openSiteAdminAs(page: Page, displayName: string): Promise<Locator> {
  await page.getByRole("button", { name: displayName, exact: true }).click();
  await page.getByRole("menuitem", { name: "Site admin", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/users$/);
  const dialog = page.getByRole("dialog", { name: "Site admin" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('nav a[aria-current="page"]')).toHaveCount(1);
  return dialog;
}

function noteLink(scope: Locator, title: string): Locator {
  return scope.getByRole("link", { name: new RegExp(`^${reEscape(title)}`) });
}

function choice(scope: Locator, what: string): Locator {
  return scope.getByRole("radiogroup", { name: what, exact: true });
}

test("admin deletes a disabled account: keeps some notes, a folder and a link, deletes the rest, and what is kept ends up under a new top folder", async ({ browser }) => {
  test.setTimeout(240_000);
  // The stack is shared and never reset between specs, so names carry a suffix: another run's accounts mustn't match.
  const tag = randomUUID().slice(0, 6);
  const aliceEmail = randomEmail();
  const bobEmail = randomEmail();
  const aliceName = `Alice ${tag}`;
  const bobName = `Bob ${tag}`;
  const t = {
    keepRoot: `Keep at root ${tag}`,
    keepInFolder: `Keep in folder ${tag}`,
    keepTrashed: `Keep trashed ${tag}`,
    deleteRoot: `Delete me ${tag}`,
    groupNote: `Group note ${tag}`,
    folder: `Bob folder ${tag}`,
    comment: `Bob's comment ${tag}`,
    file: `bob-file-${tag}.txt`,
    link: `https://example.org/bob-${tag}`,
  };
  const filler = (n: number): string => `Filler ${String(n).padStart(2, "0")} ${tag}`;

  const adminPage = await (await browser.newContext()).newPage();
  let alice: Page | undefined;
  let groupId: string | undefined;
  let aliceId: string | undefined;
  try {
    await loginAs(adminPage, ADMIN.email, ADMIN.password);
    await expect(adminPage).toHaveURL(/\/$/);
    await createUserViaInvite(adminPage, { email: aliceEmail, password: PASSWORD, displayName: aliceName });
    await createUserViaInvite(adminPage, { email: bobEmail, password: PASSWORD, displayName: bobName });
    // The person who deletes needs the site admin role; a fresh account keeps the shared admin's sidebar unchanged for other specs.
    const listed = await getJson<Array<{ id: string; email: string }>>(adminPage.request, "/api/admin/users");
    aliceId = listed.find((u) => u.email === aliceEmail)?.id;
    expect(aliceId, "alice is in the user list").toBeDefined();
    const promoted = await adminPage.request.post(`/api/admin/users/${aliceId}/promote`);
    expect(promoted.status()).toBe(204);

    alice = await loginFresh(browser, aliceEmail);
    groupId = await apiCreateGroup(alice, `E2E delete group ${tag}`);
    await apiAddGroupMember(alice, groupId, bobEmail);
    const groupNote = await apiCreateNote(alice, t.groupNote, "A note in a group.", { groupId });

    // Bob owns notes (one in a folder, one trashed, many more), a library file and link, and a comment on the group note.
    const bob = await loginFresh(browser, bobEmail);
    let keepRootId = "";
    let deleteRootId = "";
    try {
      const folderId = await apiCreateFolder(bob, t.folder, { space: { kind: "personal" } });
      await noteIn(bob.request, t.keepInFolder, { folderId });
      keepRootId = (await noteIn(bob.request, t.keepRoot)).id;
      deleteRootId = (await noteIn(bob.request, t.deleteRoot)).id;
      const sharedDelete = await bob.request.put(`/api/notes/${deleteRootId}/shares`, { data: { email: aliceEmail, role: "viewer" } });
      expect(sharedDelete.status(), await sharedDelete.text()).toBeLessThan(300);
      await apiTrashNote(bob, (await noteIn(bob.request, t.keepTrashed)).id);
      for (let n = 1; n <= FILLER_COUNT; n++) await noteIn(bob.request, filler(n));
      const filed = await bob.request.post("/api/spaces/me/items/files", {
        headers: { Origin: E2E_ORIGIN },
        multipart: { file: { name: t.file, mimeType: "text/plain", buffer: Buffer.from("bob's file\n") } },
      });
      expect(filed.status(), await filed.text()).toBe(201);
      const linked = await bob.request.post("/api/spaces/me/items/links", { data: { url: t.link, title: `Bob link ${tag}` } });
      expect(linked.status(), await linked.text()).toBe(201);
      const commented = await bob.request.post(`/api/notes/${groupNote.id}/comments`, { data: { body: t.comment } });
      expect(commented.status(), await commented.text()).toBe(201);
    } finally {
      await bob.context().close();
    }
    const noteTotal = 4 + FILLER_COUNT;

    // A live account can't be deleted: the button is there but says why it does nothing.
    const adminDialog = await openSiteAdminAs(alice, aliceName);
    const bobRow = userRow(adminDialog, bobEmail);
    const deleteButton = bobRow.getByRole("button", { name: `Delete account for ${bobEmail}`, exact: true });
    await expect(deleteButton).toHaveAttribute("aria-disabled", "true");
    await expect(deleteButton).toHaveAttribute("title", "Disable the account first, then delete it.");

    // Step one: disable.
    await bobRow.getByRole("switch", { name: /Enabled/ }).click();
    await alice.getByRole("dialog", { name: "Disable this user?" }).getByRole("button", { name: "Disable" }).click();
    await expect(deleteButton).not.toHaveAttribute("aria-disabled");

    // Alice can read the note that will be deleted, so the 404 afterwards is caused by the deletion.
    expect((await alice.request.get(`/api/notes/${deleteRootId}`)).status()).toBe(200);

    // Step two: decide for every item. Nothing is preselected, so Review stays off until all of them are decided.
    await deleteButton.click();
    const dialog = alice.getByRole("dialog", { name: "Delete account", exact: true });
    await expect(dialog.getByRole("heading", { name: `Notes (${noteTotal})` })).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Folders (1)" })).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Library items (2)" })).toBeVisible();
    await expect(dialog.getByText(`a new folder named “${bobName}”`)).toBeVisible();
    const review = dialog.getByRole("button", { name: "Review deletion", exact: true });
    await expect(review).toBeDisabled();
    const notes = dialog.getByRole("region", { name: "Notes owned by this account" });
    const folders = dialog.getByRole("region", { name: "Folders owned by this account" });
    const library = dialog.getByRole("region", { name: "Library items owned by this account" });
    await expect(notes.getByText(`0 to keep, 0 to delete, ${noteTotal} undecided`)).toBeVisible();

    // Bulk first, then the exceptions one by one.
    await dialog.getByRole("button", { name: "Delete all notes", exact: true }).click();
    await expect(notes.getByText(`0 to keep, ${noteTotal} to delete, 0 undecided`)).toBeVisible();
    for (const kept of [t.keepRoot, t.keepInFolder, t.keepTrashed]) {
      await choice(notes, `What to do with ${kept}`).getByRole("radio", { name: "Keep", exact: true }).click();
    }
    await expect(notes.getByText(`3 to keep, ${noteTotal - 3} to delete, 0 undecided`)).toBeVisible();

    await dialog.getByRole("button", { name: "Keep all folders", exact: true }).click();
    await expect(folders.getByText("1 to keep, 0 to delete, 0 undecided")).toBeVisible();
    await expect(review).toBeDisabled();

    await dialog.getByRole("button", { name: "Keep all library items", exact: true }).click();
    await choice(library, `What to do with ${t.file}`).getByRole("radio", { name: "Delete", exact: true }).click();
    await expect(library.getByText("1 to keep, 1 to delete, 0 undecided")).toBeVisible();
    await expect(review).toBeEnabled();

    // With a long list the footer stays reachable: scroll to the last row of the notes, and the button is still in the window.
    await choice(notes, `What to do with ${t.keepTrashed}`).scrollIntoViewIfNeeded();
    await expect(review).toBeInViewport();
    const viewport = alice.viewportSize()!;
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);

    await review.click();
    // The dialog's name follows its title, so the confirmation step has a different name.
    const confirm = alice.getByRole("dialog", { name: `Delete ${bobName} permanently?`, exact: true });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByText(/^Moved to your notes, into the folder .*: 2 notes and 1 folder\.$/)).toBeVisible();
    await expect(confirm.getByText(/^Moved to your trash, .*: 1 note\.$/)).toBeVisible();
    await expect(confirm.getByText("Moved to your library: 1 library item.")).toBeVisible();
    await expect(confirm.getByText(new RegExp(`^Deleted permanently: ${noteTotal - 3} notes and 1 library item\\.$`))).toBeVisible();
    await confirm.getByRole("button", { name: "Delete account permanently", exact: true }).click();

    // The success message names the account, and its row is gone from the list.
    await expect(alice.getByText(`Account deleted: ${bobName}.`, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(confirm).toBeHidden();
    await expect(userRow(adminDialog, aliceEmail)).toHaveCount(1);
    await expect(userRow(adminDialog, bobEmail)).toHaveCount(0);

    // The account is gone and can't sign in.
    const anon = await browser.newContext();
    try {
      const login = await anon.request.post("/api/auth/login", { data: { email: bobEmail, password: PASSWORD } });
      expect(login.status()).toBe(401);
    } finally {
      await anon.close();
    }

    // A kept note answers for alice now; a deleted one answers "not found".
    const kept = await getJson<{ title: string }>(alice.request, `/api/notes/${keepRootId}`);
    expect(kept.title).toBe(t.keepRoot);
    expect((await alice.request.get(`/api/notes/${deleteRootId}`)).status()).toBe(404);

    // The sidebar: one top folder named after the account, with the kept root note and the kept folder (and its note) inside.
    // Focus is inside the window after the deletion: the first Esc dismisses the toast, the second closes the window.
    await alice.keyboard.press("Escape");
    await expect(alice.getByText(`Account deleted: ${bobName}.`, { exact: true })).toHaveCount(0);
    await expect(adminDialog).toBeVisible();
    await alice.keyboard.press("Escape");
    await expect(adminDialog).toBeHidden();
    const panel = await showSidebarTab(alice, "My notes");
    const top = folderRow(panel, bobName);
    await expect(top).toBeVisible({ timeout: 15_000 });
    await expect(noteLink(top, t.keepRoot)).toBeVisible();
    const sub = folderRow(top, t.folder);
    await expect(sub).toBeVisible();
    await expect(noteLink(sub, t.keepInFolder)).toBeVisible();
    await expect(noteLink(panel, t.deleteRoot)).toHaveCount(0);
    await expect(noteLink(panel, filler(1))).toHaveCount(0);
    await expect(noteLink(panel, t.keepTrashed)).toHaveCount(0);

    // The kept trashed note is in alice's trash.
    const trash = await showSidebarTab(alice, "Trash");
    await expect(trash.getByRole("listitem").filter({ hasText: t.keepTrashed })).toBeVisible({ timeout: 15_000 });
    await expect(trash.getByRole("listitem").filter({ hasText: t.deleteRoot })).toHaveCount(0);

    // Library: the kept link joined alice's library, the deleted file is gone.
    expect(JSON.stringify(await getJson(alice.request, "/api/spaces/me/items?kind=link"))).toContain(t.link);
    expect(JSON.stringify(await getJson(alice.request, "/api/spaces/me/items?kind=file"))).not.toContain(t.file);

    // The comment on the group note stays, written by "Deleted account".
    await openNote(alice, { path: groupNote.path }, t.groupNote);
    await alice.getByTestId("comments-bubble").click();
    const comment = alice.getByTestId("comments-panel").getByTestId("comment").filter({ hasText: t.comment });
    await expect(comment).toBeVisible({ timeout: 15_000 });
    await expect(comment.getByTestId("comment-author")).toHaveText("Deleted account");
    await expect(comment).not.toContainText(bobName);

    const demoted = await adminPage.request.post(`/api/admin/users/${aliceId}/demote`);
    expect(demoted.status()).toBe(204);
    aliceId = undefined;
  } finally {
    if (alice && groupId) await alice.request.delete(`/api/groups/${groupId}`, { data: { mode: "delete" } }).catch(() => undefined);
    if (aliceId) await adminPage.request.post(`/api/admin/users/${aliceId}/demote`).catch(() => undefined);
    await alice?.context().close();
    await adminPage.context().close();
  }
});

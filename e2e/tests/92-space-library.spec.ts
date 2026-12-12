import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { ADMIN, chooseSelectOption, createNote, createUserViaInvite, loginAs, noteIdFromUrl, randomEmail } from "./helpers.js";
import { csvBytes, pdfBytes } from "./upload-fixtures.js";

const PASSWORD = "e2e-space-library-pw";

async function loginFresh(browser: Browser, email: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await loginAs(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  return page;
}

async function openLibrary(page: Page, path: string, dialogName: string): Promise<Locator> {
  await page.goto(path);
  const dialog = page.getByRole("dialog", { name: dialogName });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function addLinkViaApi(page: Page, url: string, title: string): Promise<string> {
  const res = await page.request.post("/api/spaces/me/items/links", { data: { url, title } });
  expect(res.status(), `POST links → HTTP ${res.status()} ${await res.text()}`).toBe(201);
  return ((await res.json()) as { item: { id: string } }).item.id;
}

async function referenceItem(page: Page, noteId: string, itemId: string): Promise<void> {
  const res = await page.request.post(`/api/notes/${noteId}/references`, { data: { targets: [{ kind: "item", itemId }] } });
  expect(res.status(), `POST references → HTTP ${res.status()} ${await res.text()}`).toBe(201);
}

async function createGroupViaApi(page: Page, name: string): Promise<string> {
  const res = await page.request.post("/api/groups", { data: { name } });
  expect(res.status(), `POST /api/groups → HTTP ${res.status()} ${await res.text()}`).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

test("space library: upload, search, sort, add link, rename, delete with referrers", async ({ browser }) => {
  const adminPage = await (await browser.newContext()).newPage();
  const aliceEmail = randomEmail();
  try {
    await loginAs(adminPage, ADMIN.email, ADMIN.password);
    await expect(adminPage).toHaveURL(/\/$/);
    await createUserViaInvite(adminPage, { email: aliceEmail, password: PASSWORD, displayName: "alice" });
  } finally {
    await adminPage.context().close();
  }

  const page = await loginFresh(browser, aliceEmail);
  try {
    // Two notes that will reference one library link, so the delete dialog has referrers to list.
    await createNote(page, "Library note one");
    const noteOne = await noteIdFromUrl(page);
    await page.goto("/");
    await createNote(page, "Library note two");
    const noteTwo = await noteIdFromUrl(page);

    const linkId = await addLinkViaApi(page, "https://example.org/shared", "Shared reading");
    await referenceItem(page, noteOne, linkId);
    await referenceItem(page, noteTwo, linkId);

    const dialog = await openLibrary(page, "/settings/references", "Settings");
    await expect(dialog.getByRole("heading", { name: "References" })).toBeVisible();

    // Upload: the larger file first so "Newest first" and "Largest first" give opposite orders.
    const fileInput = dialog.getByTestId("library-file-input");
    await fileInput.setInputFiles({ name: "beta-report.pdf", mimeType: "application/pdf", buffer: Buffer.from(pdfBytes()) });
    await expect(dialog.getByRole("link", { name: "beta-report.pdf" })).toBeVisible({ timeout: 15_000 });
    await fileInput.setInputFiles({ name: "alpha-table.csv", mimeType: "text/csv", buffer: Buffer.from(csvBytes()) });
    await expect(dialog.getByRole("link", { name: "alpha-table.csv" })).toBeVisible({ timeout: 15_000 });

    const fileNames = dialog.getByRole("tabpanel").getByRole("listitem").getByRole("link");
    await expect(fileNames).toHaveText(["alpha-table.csv", "beta-report.pdf"]);

    await chooseSelectOption(page, dialog.getByRole("combobox", { name: "Sort by" }), "Largest first");
    await expect(fileNames).toHaveText(["beta-report.pdf", "alpha-table.csv"]);

    await dialog.getByRole("searchbox", { name: "Search files" }).fill("alpha");
    await expect(fileNames).toHaveText(["alpha-table.csv"]);
    await dialog.getByRole("searchbox", { name: "Search files" }).fill("no-such-file");
    await expect(dialog.getByText("No files match.")).toBeVisible();
    await dialog.getByRole("searchbox", { name: "Search files" }).fill("");
    await expect(fileNames).toHaveCount(2);

    // Links: the one added through the API is listed; add another through the form.
    await dialog.getByRole("tab", { name: "Links" }).click();
    await expect(dialog.getByRole("link", { name: "Shared reading" })).toBeVisible();

    await dialog.getByRole("button", { name: "Add a link" }).click();
    await dialog.getByLabel("Address").fill("https://example.com/docs");
    await dialog.getByLabel("Title (optional)").fill("Zeta docs");
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(dialog.getByText("Link added.")).toBeVisible();
    const zeta = dialog.getByRole("link", { name: "Zeta docs" });
    await expect(zeta).toBeVisible();
    await expect(zeta).toHaveAttribute("href", "https://example.com/docs");
    await expect(zeta).toHaveAttribute("rel", "noopener noreferrer");

    await dialog.getByRole("button", { name: "Add a link" }).click();
    await dialog.getByLabel("Address").fill("HTTPS://Example.COM:443/docs");
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(dialog.getByText("That address is already in the library, so the existing link was kept.")).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Zeta docs" })).toHaveCount(1);

    const linkNames = dialog.getByRole("tabpanel").getByRole("listitem").getByRole("link");
    await expect(linkNames).toHaveText(["Zeta docs", "Shared reading"]);
    await chooseSelectOption(page, dialog.getByRole("combobox", { name: "Sort by" }), "Title");
    await expect(linkNames).toHaveText(["Shared reading", "Zeta docs"]);

    await dialog.getByRole("button", { name: "Edit title: Zeta docs" }).click();
    const renameBox = dialog.getByRole("textbox", { name: "Title of Zeta docs" });
    await renameBox.fill("Omega docs");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByRole("link", { name: "Omega docs" })).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Zeta docs" })).toHaveCount(0);

    await dialog.getByRole("button", { name: "Delete: Shared reading" }).click();
    const confirm = page.getByRole("dialog", { name: "Delete Shared reading?" });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole("link", { name: "Library note one" })).toBeVisible();
    await expect(confirm.getByRole("link", { name: "Library note two" })).toBeVisible();
    await confirm.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(dialog.getByRole("link", { name: "Shared reading" })).toHaveCount(0);

    for (const id of [noteOne, noteTwo]) {
      const res = await page.request.get(`/api/notes/${id}/references`);
      expect(res.status()).toBe(200);
      expect(((await res.json()) as { references: unknown[] }).references).toHaveLength(0);
    }

    await dialog.getByRole("tab", { name: "Files" }).click();
    await dialog.getByRole("button", { name: "Delete: alpha-table.csv" }).click();
    const fileConfirm = page.getByRole("dialog", { name: "Delete alpha-table.csv?" });
    await expect(fileConfirm.getByText("No note references this.")).toBeVisible();
    await fileConfirm.getByRole("button", { name: "Delete", exact: true }).click();
    // The outer dialog is aria-hidden while the confirmation is open, so a count there would pass at once.
    await expect(fileConfirm).toHaveCount(0);
    await expect(dialog.getByRole("link", { name: "alpha-table.csv" })).toHaveCount(0);
    await expect(dialog.getByRole("link", { name: "beta-report.pdf" })).toBeVisible();
  } finally {
    await page.context().close();
  }
});

test("space library: group navigation item and library follow the role, and a typed address is refused", async ({ browser }) => {
  const adminPage = await (await browser.newContext()).newPage();
  const aliceEmail = randomEmail();
  const bobEmail = randomEmail();
  const carolEmail = randomEmail();
  try {
    await loginAs(adminPage, ADMIN.email, ADMIN.password);
    await expect(adminPage).toHaveURL(/\/$/);
    await createUserViaInvite(adminPage, { email: aliceEmail, password: PASSWORD, displayName: "alice" });
    await createUserViaInvite(adminPage, { email: bobEmail, password: PASSWORD, displayName: "bob" });
    await createUserViaInvite(adminPage, { email: carolEmail, password: PASSWORD, displayName: "carol" });
  } finally {
    await adminPage.context().close();
  }

  const alice = await loginFresh(browser, aliceEmail);
  const bob = await loginFresh(browser, bobEmail);
  const carol = await loginFresh(browser, carolEmail);
  try {
    const groupName = `E2E Library ${Date.now()}`;
    const groupId = await createGroupViaApi(alice, groupName);

    // A custom role with every optional flag off can only read.
    const roleRes = await alice.request.post(`/api/groups/${groupId}/roles`, {
      data: { name: "Reader", permissions: { create: false, edit: false, delete: false, managePublicLink: false, manageMembers: false, manageGroup: false } },
    });
    expect(roleRes.status(), `POST roles → HTTP ${roleRes.status()} ${await roleRes.text()}`).toBe(201);
    const { id: readerRoleId } = (await roleRes.json()) as { id: string };
    const memberRes = await alice.request.put(`/api/groups/${groupId}/members`, { data: { email: bobEmail, roleId: readerRoleId } });
    expect(memberRes.status(), `PUT members → HTTP ${memberRes.status()} ${await memberRes.text()}`).toBe(200);

    // The built-in Member role can edit notes, which is enough for library membership.
    const carolRes = await alice.request.put(`/api/groups/${groupId}/members`, { data: { email: carolEmail } });
    expect(carolRes.status(), `PUT members → HTTP ${carolRes.status()} ${await carolRes.text()}`).toBe(200);

    await alice.goto(`/groups/${groupId}`);
    const aliceDialog = alice.getByRole("dialog", { name: groupName });
    const aliceNav = aliceDialog.getByRole("navigation", { name: groupName, exact: true });
    await expect(aliceNav.getByRole("link", { name: "References", exact: true })).toBeVisible();
    await aliceNav.getByRole("link", { name: "References", exact: true }).click();
    await expect(alice).toHaveURL(new RegExp(`/groups/${groupId}/references$`));
    await aliceDialog.getByRole("tab", { name: "Links" }).click();
    await aliceDialog.getByRole("button", { name: "Add a link" }).click();
    await aliceDialog.getByLabel("Address").fill("https://group.example/handbook");
    await aliceDialog.getByLabel("Title (optional)").fill("Group handbook");
    await aliceDialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(aliceDialog.getByRole("link", { name: "Group handbook" })).toBeVisible();
    const listed = await alice.request.get(`/api/spaces/groups/${groupId}/items?kind=link`);
    expect(listed.status()).toBe(200);
    expect(((await listed.json()) as { items: { title: string | null }[] }).items.map((i) => i.title)).toEqual(["Group handbook"]);
    const personal = await alice.request.get("/api/spaces/me/items?kind=link");
    expect(((await personal.json()) as { items: unknown[] }).items).toHaveLength(0);

    await carol.goto(`/groups/${groupId}`);
    const carolDialog = carol.getByRole("dialog", { name: groupName });
    const carolNav = carolDialog.getByRole("navigation", { name: groupName, exact: true });
    await carolNav.getByRole("link", { name: "References", exact: true }).click();
    await expect(carol).toHaveURL(new RegExp(`/groups/${groupId}/references$`));
    await carolDialog.getByRole("tab", { name: "Links" }).click();
    await expect(carolDialog.getByRole("link", { name: "Group handbook" })).toBeVisible();
    await carolDialog.getByRole("button", { name: "Add a link" }).click();
    await carolDialog.getByLabel("Address").fill("https://group.example/onboarding");
    await carolDialog.getByLabel("Title (optional)").fill("Onboarding");
    await carolDialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(carolDialog.getByRole("link", { name: "Onboarding" })).toBeVisible();

    // The read-only role has no navigation item.
    await bob.goto(`/groups/${groupId}`);
    const bobDialog = bob.getByRole("dialog", { name: groupName });
    const bobNav = bobDialog.getByRole("navigation", { name: groupName, exact: true });
    await expect(bobNav.getByRole("link").first()).toBeVisible();
    await expect(bobNav.getByRole("link", { name: "References", exact: true })).toHaveCount(0);

    // Typing the address does not open the library.
    await bob.goto(`/groups/${groupId}/references`);
    await expect(bobDialog.getByRole("alert")).toBeVisible();
    await expect(bobDialog.getByRole("link", { name: "Group handbook" })).toHaveCount(0);
    await expect(bobDialog.getByRole("tab", { name: "Files" })).toHaveCount(0);
    await expect(bobDialog.getByRole("button", { name: "Add a link" })).toHaveCount(0);
    const api = await bob.request.get(`/api/spaces/groups/${groupId}/items?kind=link`);
    expect(api.status()).toBe(403);
  } finally {
    await alice.context().close();
    await bob.context().close();
    await carol.context().close();
  }
});

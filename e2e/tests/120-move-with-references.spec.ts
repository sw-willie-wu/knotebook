import { expect, test, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { apiAddGroupMember, apiCreateGroup, apiCreateNote, createAccount, openAs, openNote, RUN, type Account } from "./knowledge-helpers.js";
import { pickNoteMenuDestination, showSidebarTab, startSidebarSelection, toastWithTitle, toggleSelectedNote } from "./helpers.js";

test.use({ actionTimeout: 15_000 });

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

interface FileEntry {
  id: string;
  kind: "file";
  fileName: string;
}

interface Reference {
  kind: "note" | "file" | "link";
  accessible: boolean;
  itemId?: string;
  fileName?: string;
  url?: string;
  title?: string | null;
}

async function uploadFileReference(page: Page, noteId: string, name: string, text: string): Promise<string> {
  const res = await page.request.post(`/api/notes/${noteId}/references/files`, {
    headers: { Origin: E2E_ORIGIN },
    multipart: { file: { name, mimeType: "text/plain", buffer: Buffer.from(text) } },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { item: { id: string } }).item.id;
}

async function addLinkReference(page: Page, noteId: string, url: string, title: string): Promise<void> {
  const res = await page.request.post(`/api/notes/${noteId}/references/links`, { data: { url, title } });
  expect(res.status(), await res.text()).toBe(201);
}

async function referencesOf(page: Page, noteId: string): Promise<Reference[]> {
  const res = await page.request.get(`/api/notes/${noteId}/references`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { references: Reference[] }).references;
}

/** Files of one library: the personal one for `groupId` null. */
async function libraryFiles(page: Page, groupId: string | null): Promise<FileEntry[]> {
  const base = groupId === null ? "/api/spaces/me/items" : `/api/spaces/groups/${groupId}/items`;
  const res = await page.request.get(`${base}?kind=file&limit=100`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { items: FileEntry[] }).items;
}

async function libraryLinkCount(page: Page, groupId: string | null): Promise<number> {
  const base = groupId === null ? "/api/spaces/me/items" : `/api/spaces/groups/${groupId}/items`;
  const res = await page.request.get(`${base}?kind=link&limit=100`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { items: unknown[] }).items.length;
}

async function groupNotePath(page: Page, groupId: string, noteId: string): Promise<string> {
  const res = await page.request.get(`/api/notes/${noteId}`);
  expect(res.status(), await res.text()).toBe(200);
  return `/g/${groupId}/${((await res.json()) as { slug: string }).slug}`;
}

async function fileText(page: Page, itemId: string): Promise<{ status: number; text: string }> {
  const res = await page.request.get(`/api/space-items/${itemId}/file`);
  return { status: res.status(), text: await res.text() };
}

async function newGroupWith(owner: Page, name: string, members: readonly Account[]): Promise<string> {
  const groupId = await apiCreateGroup(owner, name);
  for (const member of members) await apiAddGroupMember(owner, groupId, member.email);
  // The sidebar loaded before the group existed, so reload for the move menus to list it.
  await owner.reload();
  return groupId;
}

test("120-1 moving a note into a group copies its file and link into the group's library; a member opens both and the owner keeps the originals", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const bob = await createAccount(browser, "bob");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  const b = await openAs(browser, bob, { viewport: DESKTOP });
  try {
    const groupName = `E2E move refs ${RUN}`;
    const title = `E2E move refs note ${RUN}`;
    const fileName = `agenda-${RUN}.txt`;
    const fileBody = `Agenda ${RUN}`;
    const groupId = await newGroupWith(a.page, groupName, [bob]);
    const note = await apiCreateNote(a.page, title, "Body.");
    const originalFile = await uploadFileReference(a.page, note.id, fileName, fileBody);
    await addLinkReference(a.page, note.id, "https://example.com/planning", "Planning board");

    await openNote(a.page, note, title);
    await a.page.getByRole("button", { name: "More", exact: true }).click();
    await pickNoteMenuDestination(a.page, "Move to…", [groupName]);
    const confirm = a.page.getByRole("dialog").filter({ hasText: `Move this note into "${groupName}"?` });
    const box = confirm.getByRole("checkbox", { name: /^Copy 1 file \(.+\) and 1 link into this group$/ });
    await expect(box).toBeChecked({ timeout: 15_000 });
    await expect(confirm.getByText("Anyone who can read the note, and the members of this group's library, can then see them.")).toBeVisible();
    await confirm.getByRole("button", { name: "Move into group", exact: true }).click();
    await expect(a.page).toHaveURL(/\/g\/[0-9a-f-]{36}\//, { timeout: 15_000 });

    // The group's library now holds the file; the note points at it, not at the original.
    const groupFiles = await libraryFiles(a.page, groupId);
    expect(groupFiles.map((f) => f.fileName)).toEqual([fileName]);
    const copyId = groupFiles[0]!.id;
    expect(copyId).not.toBe(originalFile);
    expect(await libraryLinkCount(a.page, groupId)).toBe(1);

    // Another member sees both in the panel and opens the file; without the copy they would be "Item you can't access".
    await openNote(b.page, { path: await groupNotePath(a.page, groupId, note.id) }, title);
    const seen = await referencesOf(b.page, note.id);
    expect(seen.every((r) => r.accessible)).toBe(true);
    expect(seen.find((r) => r.kind === "file")).toMatchObject({ itemId: copyId, fileName });
    expect(seen.find((r) => r.kind === "link")).toMatchObject({ url: "https://example.com/planning", title: "Planning board" });
    expect(await fileText(b.page, copyId)).toEqual({ status: 200, text: fileBody });
    await b.page.getByTestId("references-bubble").click();
    const panel = b.page.getByTestId("references-panel");
    await expect(panel.getByText(fileName, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByText("Planning board", { exact: true })).toBeVisible();
    await expect(panel.getByText("Item you can't access")).toHaveCount(0);

    // The first person's own library still has both, and the original file is still readable.
    expect((await libraryFiles(a.page, null)).map((f) => f.id)).toEqual([originalFile]);
    expect(await libraryLinkCount(a.page, null)).toBe(1);
    expect(await fileText(a.page, originalFile)).toEqual({ status: 200, text: fileBody });
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test("120-2 moving two notes that share a file in one go puts one copy in the group's library, referenced by both", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const a = await openAs(browser, alice, { viewport: DESKTOP });
  try {
    const groupName = `E2E batch refs ${RUN}`;
    const titles = [`E2E batch refs one ${RUN}`, `E2E batch refs two ${RUN}`] as const;
    const fileName = `shared-${RUN}.txt`;
    const first = await apiCreateNote(a.page, titles[0], "First.");
    const second = await apiCreateNote(a.page, titles[1], "Second.");
    const original = await uploadFileReference(a.page, first.id, fileName, `Shared ${RUN}`);
    const referenced = await a.page.request.post(`/api/notes/${second.id}/references`, { data: { targets: [{ kind: "item", itemId: original }] } });
    expect(referenced.status(), await referenced.text()).toBe(201);
    const groupId = await newGroupWith(a.page, groupName, []);

    const panel = await showSidebarTab(a.page, "My notes").then(() => startSidebarSelection(a.page));
    for (const title of titles) await toggleSelectedNote(panel, title);
    await expect(panel.getByText("2 selected", { exact: true })).toBeVisible();
    await a.page.getByRole("button", { name: "Move to", exact: true }).click();
    const picker = a.page.getByRole("dialog", { name: "Move to" });
    await picker.getByRole("button", { name: groupName, exact: true }).click();
    const confirm = a.page.getByRole("dialog", { name: "Move into group" });
    await expect(confirm.getByRole("checkbox", { name: /^Copy 1 file \(.+\) into this group$/ })).toBeChecked({ timeout: 15_000 });
    await confirm.getByRole("button", { name: "Move into group", exact: true }).click();
    await expect(toastWithTitle(a.page, `Moved 2 notes into "${groupName}"`)).toBeVisible({ timeout: 30_000 });

    const groupFiles = await libraryFiles(a.page, groupId);
    expect(groupFiles.map((f) => f.fileName)).toEqual([fileName]);
    const copyId = groupFiles[0]!.id;
    for (const id of [first.id, second.id]) {
      const files = (await referencesOf(a.page, id)).filter((r) => r.kind === "file");
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ accessible: true, itemId: copyId });
    }
    expect((await libraryFiles(a.page, null)).map((f) => f.id)).toEqual([original]);
  } finally {
    await a.context.close();
  }
});

test("120-3 on a phone, copying a group note to my notes with the box cleared leaves the references where they were", async ({ browser }) => {
  test.setTimeout(180_000);
  const alice = await createAccount(browser, "alice");
  const a = await openAs(browser, alice, { viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    const groupName = `E2E phone refs ${RUN}`;
    const title = `E2E phone refs note ${RUN}`;
    const fileName = `minutes-${RUN}.txt`;
    const groupId = await newGroupWith(a.page, groupName, []);
    const note = await apiCreateNote(a.page, title, "Body.", { groupId });
    const groupFile = await uploadFileReference(a.page, note.id, fileName, `Minutes ${RUN}`);

    await openNote(a.page, note, title);
    await a.page.getByRole("button", { name: "More", exact: true }).click();
    await pickNoteMenuDestination(a.page, "Copy to…", ["My notes"]);
    const confirm = a.page.getByRole("dialog").filter({ has: a.page.getByRole("button", { name: "Copy to my notes", exact: true }) });
    const box = confirm.getByRole("checkbox", { name: /^Copy 1 file \(.+\) into your library$/ });
    await expect(box).toBeChecked({ timeout: 15_000 });
    await expect(confirm.getByText("Only you can see them, and anyone you later share the copy with.")).toBeVisible();
    await box.uncheck();
    await expect(confirm.getByText("If you don't copy them, the references keep pointing at the items in their current space", { exact: false })).toBeVisible();
    await confirm.getByRole("button", { name: "Copy to my notes", exact: true }).click();
    await a.page.getByRole("button", { name: "Open copy" }).click();
    await expect(a.page).toHaveURL(/\/n\/[^/]+\/[^/]+$/, { timeout: 15_000 });
    const [, , handle, slug] = new URL(a.page.url()).pathname.split("/");
    const byPath = await a.page.request.get(`/api/notes/by-path/${handle}/${slug}`);
    expect(byPath.status(), await byPath.text()).toBe(200);
    const copyId = ((await byPath.json()) as { id: string }).id;

    expect(copyId).not.toBe(note.id);
    expect((await referencesOf(a.page, copyId)).filter((r) => r.kind === "file")).toEqual([
      expect.objectContaining({ accessible: true, itemId: groupFile, fileName }),
    ]);
    expect(await libraryFiles(a.page, null)).toEqual([]);
    expect((await libraryFiles(a.page, groupId)).map((f) => f.id)).toEqual([groupFile]);
  } finally {
    await a.context.close();
  }
});

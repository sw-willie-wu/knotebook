import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import type { FolderDto, GroupDto, NoteDto, ReferenceCopiesDto, ShareDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { groupDto, memberRole, OWNER_PERMS, EDITOR_PERMS, VIEWER_PERMS } from "@/test/fixtures";
import { folderChain, folderDto, groupFolder, sharedFolder } from "@/test/folder-fixtures";
import { copyPreview, PREVIEW_URL } from "@/test/reference-copy-fixtures";
import { mockWidePointer } from "@/test/wide-pointer";
import { NoteMenu } from "@/components/NoteMenu";
import type { DestSpace } from "@/components/sidebar/destination-level";
import { indexFolders } from "@/components/sidebar/folder-index";
import { GroupTransferDialog } from "./GroupTransferDialog";
import {
  isSameSpaceMove,
  type DestinationPick,
  type GroupTransferPick,
  type TransferTarget,
} from "./GroupTransfer";

// #216: the menu's "Move to group" / "Copy to group". Wide screens use a flyout on the right (Radix Sub; each level stacks beside the previous); narrow/touch
// (matchMedia misses WIDE_POINTER_QUERY) expands in place downward. The submenu is a level-by-level list (destination-level): the groups in these cases have no folders,
// the note is at the root and `GET /api/folders` returns empty, so the first level has the same items in the same order as the flat list of #216 (the separator between the
// upper and lower halves is not a menuitem), and the assertions are not loosened. Cases with folder levels are at the end of the file (level-by-level submenu and wide-screen stacking).

function fakeResponse({ ok, status, json }: { ok: boolean; status: number; json?: () => Promise<unknown> }): Response {
  return { ok, status, json: json ?? (() => Promise.reject(new Error("no body"))) } as unknown as Response;
}
const okJson = (body: unknown, status = 200) => fakeResponse({ ok: true, status, json: () => Promise.resolve(body) });
const failJson = (status: number, code: string) =>
  fakeResponse({ ok: false, status, json: () => Promise.resolve({ error: { code, message: "x" } }) });

const NOTE: NoteDto = {
  id: "11111111-1111-1111-1111-111111111111",
  title: "My Note",
  ownerId: "u1",
  role: "owner",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  slug: "my-note",
  slugIsCustom: false,
  prevSlug: null,
  ownerHandle: "tester",
  lastEdited: null,
  groupId: null,
  group: null,
  folderId: null,
  permissions: { ...OWNER_PERMS },
};

const GA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const GB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const GC = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const GROUP_A = groupDto({ id: GA, name: "Workshop A" }, memberRole());
const GROUP_C = groupDto({ id: GC, name: "Workshop C" }, memberRole());
/** A member whose role has no create flag - must not appear among the candidates. */
const GROUP_B = groupDto(
  { id: GB, name: "Readers" },
  memberRole({ permissions: { ...memberRole().permissions, create: false, edit: false } }),
);

const BOB: ShareDto = { userId: "22222222-2222-2222-2222-222222222222", email: "bob@example.com", displayName: "Bob", role: "viewer", avatar: null };
const CAROL: ShareDto = { userId: "33333333-3333-3333-3333-333333333333", email: "carol@example.com", displayName: "Carol", role: "editor", avatar: null };
const TOKEN = "T".repeat(43);

const BASE = `/api/notes/${NOTE.id}`;
const URLS = {
  groups: "/api/groups",
  folders: "/api/folders",
  shares: `${BASE}/shares`,
  link: `${BASE}/public-link`,
  note: BASE,
  move: `${BASE}/move`,
  copy: `${BASE}/copy`,
  place: `${BASE}/folder`,
};

const MOVED: NoteDto = {
  ...NOTE,
  ownerId: null,
  ownerHandle: null,
  role: "editor",
  groupId: GA,
  group: { id: GA, name: "Workshop A" },
  permissions: { ...EDITOR_PERMS },
};
const COPY: NoteDto = { ...MOVED, id: "44444444-4444-4444-4444-444444444444", slug: "my-note-2" };
const GROUP_NOTE: NoteDto = { ...MOVED, id: NOTE.id };

interface Server {
  groups: GroupDto[];
  /** `GET /api/folders` (read while the kebab submenu is mounted; empty by default). */
  folders: FolderDto[];
  shares: ShareDto[];
  token: string | null;
  latest: NoteDto;
  move?: () => Response | Promise<Response>;
  copy?: () => Response | Promise<Response>;
  /** Reference preview; nothing to copy by default. */
  preview?: () => Response | Promise<Response>;
  /** GETs of these URLs hang until `release(url, response)`. */
  hold?: Set<string>;
}

function stub(init: Partial<Server> = {}) {
  const server: Server = { groups: [GROUP_A, GROUP_C], folders: [], shares: [], token: null, latest: NOTE, ...init };
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const waiting = new Map<string, (r: Response) => void>();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, reqInit?: RequestInit) => {
      const url = String(input);
      const method = (reqInit?.method ?? "GET").toUpperCase();
      calls.push({ method, url, body: reqInit?.body === undefined ? undefined : JSON.parse(String(reqInit.body)) });
      if (method === "GET" && server.hold?.has(url)) {
        return new Promise<Response>((resolve) => waiting.set(url, resolve));
      }
      if (method === "GET" && url === URLS.groups) return Promise.resolve(okJson(server.groups));
      if (method === "GET" && url === URLS.folders) return Promise.resolve(okJson({ folders: server.folders }));
      if (method === "PUT" && url === URLS.place) {
        const body = JSON.parse(String(reqInit?.body)) as { folderId: string | null };
        return Promise.resolve(okJson({ ...server.latest, folderId: body.folderId }));
      }
      if (method === "GET" && url === URLS.shares) return Promise.resolve(okJson([...server.shares]));
      if (method === "GET" && url === URLS.link) return Promise.resolve(okJson({ token: server.token, slug: null, width: "full" }));
      if (method === "GET" && url === URLS.note) return Promise.resolve(okJson(server.latest));
      if (method === "POST" && url === PREVIEW_URL) return Promise.resolve(server.preview ? server.preview() : okJson(copyPreview()));
      if (method === "POST" && url === URLS.move) return Promise.resolve(server.move ? server.move() : okJson(MOVED));
      if (method === "POST" && url === URLS.copy) return Promise.resolve(server.copy ? server.copy() : okJson(COPY, 201));
      return Promise.reject(new Error(`unexpected fetch: ${method} ${url}`));
    }),
  );
  return {
    server,
    calls,
    release(url: string, response: Response) {
      server.hold?.delete(url);
      waiting.get(url)?.(response);
    },
  };
}

/** In-place expand form (narrow/touch) = the wide criterion does not hold; `on=false` is wide (flyout). jsdom defaults to narrow, so flyout cases must inject wide explicitly. */
function stubInlineMode(on: boolean): void {
  mockWidePointer(!on);
}

function renderMenu(note: NoteDto = NOTE) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/notes/${note.id}`]}>
        <Routes>
          <Route
            path="/notes/:id"
            element={
              <NoteMenu
                note={note}
                state={{ phase: "connected", role: "owner" }}
                leavingRef={{ current: false }}
                onLeave={() => {}}
                onOpenEdits={() => {}}
              />
            }
          />
          <Route path="/g/:groupId/:slug" element={<p>copy page</p>} />
        </Routes>
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return queryClient;
}

function openMenu(): void {
  fireEvent.pointerDown(screen.getByRole("button", { name: "More" }), { button: 0 });
}

/** The confirm dialog once the reference preview has been answered (until then its submit button is disabled). */
async function findSettledDialog(): Promise<HTMLElement> {
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(within(dialog).queryByRole("status")).toBeNull());
  return dialog;
}

/** Opens the kebab and waits for the group list to load (the trigger item appears). */
async function openMenuReady(testId: "note-menu-move-to" | "note-menu-copy-to" = "note-menu-copy-to") {
  openMenu();
  return screen.findByTestId(testId);
}

/** Flyout form: keyboard expands the second level (Radix SubTrigger). */
async function openFlyout(trigger: HTMLElement): Promise<HTMLElement> {
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  return screen.findByRole("menu", { name: trigger.textContent ?? "" });
}

async function pickFlyout(testId: "note-menu-move-to" | "note-menu-copy-to", name: string) {
  const trigger = await openMenuReady(testId);
  const sub = await openFlyout(trigger);
  fireEvent.click(within(sub).getByRole("menuitem", { name }));
}

describe("kebab menu: move/copy to group (#216)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
    stubInlineMode(false);
  });
  afterEach(() => {
    cleanup();
    act(() => dismissAllToasts());
    vi.unstubAllGlobals();
  });

  it("no selectable group (no role has both create and edit): Move does not appear and Copy has only \"Make a copy\"", async () => {
    const CREATE_ONLY = groupDto(
      { id: GB, name: "Create only" },
      memberRole({ permissions: { ...memberRole().permissions, create: true, edit: false } }),
    );
    stub({ groups: [GROUP_B, CREATE_ONLY] });
    renderMenu();
    const copy = await openMenuReady();
    expect(screen.queryByTestId("note-menu-move-to")).toBeNull();
    const sub = await openFlyout(copy);
    expect(within(sub).getAllByRole("menuitem").map((e) => e.textContent)).toEqual(["Make a copy"]);
  });

  it("flyout form: the move/copy trigger items each have their own icon (same mr-2 h-4 w-4 as other menu items) and the arrow on the right remains", async () => {
    stub();
    renderMenu();
    const move = await openMenuReady("note-menu-move-to");
    const moveIcon = move.querySelector('svg[data-icon="folder-input"]');
    expect(moveIcon).not.toBeNull();
    expect(moveIcon).toHaveClass("mr-2", "h-4", "w-4");
    expect(move.querySelector('svg[data-icon="chevron-right"]')).not.toBeNull();
    const copy = screen.getByTestId("note-menu-copy-to");
    const copyIcon = copy.querySelector('svg[data-icon="copy"]');
    expect(copyIcon).not.toBeNull();
    expect(copyIcon).toHaveClass("mr-2", "h-4", "w-4");
    expect(copy.querySelector('svg[data-icon="chevron-right"]')).not.toBeNull();
  });

  // Option matrix.
  it("matrix: own personal note -> move = candidate groups; copy = make a copy + candidate groups (create + edit)", async () => {
    stub({ groups: [GROUP_A, GROUP_B, GROUP_C] });
    renderMenu();
    expect(await openMenuReady("note-menu-move-to")).toHaveTextContent("Move to…");
    expect(screen.getByTestId("note-menu-copy-to")).toHaveTextContent("Copy to…");
    const move = await openFlyout(screen.getByTestId("note-menu-move-to"));
    expect(within(move).getAllByRole("menuitem").map((e) => e.textContent)).toEqual(["Workshop A", "Workshop C"]);
    fireEvent.keyDown(move, { key: "Escape" });
    const copy = await openFlyout(screen.getByTestId("note-menu-copy-to"));
    expect(within(copy).getAllByRole("menuitem").map((e) => e.textContent)).toEqual([
      "Make a copy",
      "Workshop A",
      "Workshop C",
    ]);
  });

  it("matrix: group note -> no move; copy = make a copy (original group), my notes, the other groups (excluding the original group)", async () => {
    stub({ groups: [GROUP_A, GROUP_C] });
    renderMenu(GROUP_NOTE);
    await openMenuReady();
    expect(screen.queryByTestId("note-menu-move-to")).toBeNull();
    const sub = await openFlyout(screen.getByTestId("note-menu-copy-to"));
    expect(within(sub).getAllByRole("menuitem").map((e) => e.textContent)).toEqual([
      "Make a copy",
      "My notes",
      "Workshop C",
    ]);
  });

  it("zh-TW: the second level of copying a group note has the my-notes entry and not the personal-space one (which shares its name with the sidebar tab)", async () => {
    await i18n.changeLanguage("zh-TW");
    stub({ groups: [GROUP_A, GROUP_C] });
    renderMenu(GROUP_NOTE);
    fireEvent.pointerDown(screen.getByRole("button", { name: "更多" }), { button: 0 });
    const sub = await openFlyout(await screen.findByTestId("note-menu-copy-to"));
    const labels = within(sub).getAllByRole("menuitem").map((e) => e.textContent);
    expect(labels).toContain("我的筆記");
    expect(labels).not.toContain("個人空間");
  });

  it("matrix: group note where I can only read in that group (no create/edit) -> no make a copy, still my notes (and the other usable groups)", async () => {
    const READER_A = groupDto(
      { id: GA, name: "Workshop A" },
      memberRole({ permissions: { ...memberRole().permissions, create: false, edit: false } }),
    );
    stub({ groups: [READER_A, GROUP_C] });
    renderMenu(GROUP_NOTE);
    const sub = await openFlyout(await openMenuReady());
    expect(within(sub).getAllByRole("menuitem").map((e) => e.textContent)).toEqual(["My notes", "Workshop C"]);
  });

  it.each([
    ["viewer", VIEWER_PERMS],
    ["editor", { ...EDITOR_PERMS, moveToGroup: false }],
  ] as const)("matrix: a personal note shared with me (%s) -> no move; copy = my notes + groups where I have create + edit", async (role, permissions) => {
    stub({ groups: [GROUP_A, GROUP_B, GROUP_C] });
    renderMenu({ ...NOTE, role, ownerId: "someone", ownerHandle: "someone", permissions: { ...permissions } });
    const sub = await openFlyout(await openMenuReady());
    expect(screen.queryByTestId("note-menu-move-to")).toBeNull();
    expect(within(sub).getAllByRole("menuitem").map((e) => e.textContent)).toEqual([
      "My notes",
      "Workshop A",
      "Workshop C",
    ]);
  });

  it("own personal note \"make a copy\": the confirm dialog title and button are both Make a copy (POST body {})", async () => {
    const s = stub();
    renderMenu();
    await pickFlyout("note-menu-copy-to", "Make a copy");
    const dialog = await findSettledDialog();
    expect(within(dialog).getByRole("heading", { name: "Make a copy" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(s.calls.find((c) => c.url === URLS.copy)?.body).toEqual({}));
  });

  it("flyout: candidates list only groups where create and edit are both true", async () => {
    stub({ groups: [GROUP_A, GROUP_B, GROUP_C] });
    renderMenu();
    const sub = await openFlyout(await openMenuReady("note-menu-move-to"));
    expect(within(sub).getAllByRole("menuitem").map((e) => e.textContent)).toEqual(["Workshop A", "Workshop C"]);
  });

  it("my notes / make a copy: copy confirm text and POST body (personal {}, original group {groupId})", async () => {
    const s = stub();
    renderMenu(GROUP_NOTE);
    await pickFlyout("note-menu-copy-to", "My notes");
    let dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent("This creates a copy in your own notes; the original stays as it is. AI edit history, version history and backlinks are not copied.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy to my notes" }));
    expect(await screen.findByText("Copied to your notes")).toBeInTheDocument();
    expect(s.calls.find((c) => c.url === URLS.copy)?.body).toEqual({});
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    cleanup();

    const s2 = stub();
    renderMenu(GROUP_NOTE);
    await pickFlyout("note-menu-copy-to", "Make a copy");
    dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('next to the original in "Workshop A"');
    expect(dialog).toHaveTextContent("version history and backlinks are not copied");
    fireEvent.click(within(dialog).getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(s2.calls.find((c) => c.url === URLS.copy)?.body).toEqual({ groupId: GA }));
  });

  it("move confirm: lists the names of people removed, the public link closing, the address and ownership; the submit button is destructive; pressable only once both shares and public-link have arrived", async () => {
    stub({ shares: [BOB, CAROL], token: TOKEN });
    renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop A");

    const dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('Move this note into "Workshop A"?');
    await waitFor(() =>
      expect(dialog).toHaveTextContent("Per-person sharing with 2 people is removed: Bob and Carol. Anyone not in the group loses access."),
    );
    expect(dialog).toHaveTextContent("Its public link will be turned off.");
    expect(dialog).toHaveTextContent("Its address changes to /g/…");
    expect(dialog).toHaveTextContent("If other notes use this note's attachments, people without access after the move can't see them there.");
    expect(dialog).toHaveTextContent("You will no longer own it");
    expect(dialog).toHaveTextContent("Its version history and comments are cleared and don't come back.");
    expect(dialog).not.toHaveTextContent("The group's editors will see");
    const submit = within(dialog).getByRole("button", { name: "Move into group" });
    expect(submit).toHaveClass("bg-destructive");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("move confirm: the keep-history checkbox is unchecked by default; checking swaps the versions bullet to the hint and back", async () => {
    stub();
    renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop A");
    const dialog = await findSettledDialog();
    const box = within(dialog).getByRole("checkbox", { name: "Bring its version history and comments along" });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(box).not.toBeChecked();
    expect(dialog).toHaveTextContent("Its version history and comments are cleared and don't come back.");
    fireEvent.click(box);
    expect(box).toBeChecked();
    expect(dialog).toHaveTextContent("The group's editors will see its earlier versions and who edited them. Everyone in the group will see its comments.");
    expect(dialog).not.toHaveTextContent("Its version history and comments are cleared");
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    expect(dialog).toHaveTextContent("Its version history and comments are cleared and don't come back.");
  });

  it("move success with the box checked: POST /move sends keepHistory: true", async () => {
    const s = stub();
    renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop C");
    const dialog = await findSettledDialog();
    const submit = within(dialog).getByRole("button", { name: "Move into group" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Bring its version history and comments along" }));
    fireEvent.click(submit);
    await waitFor(() => expect(s.calls.some((c) => c.url === URLS.move)).toBe(true));
    expect(s.calls.find((c) => c.url === URLS.move)?.body).toEqual({ groupId: GC, keepHistory: true });
  });

  it("move confirm: no per-person shares and no token: the removed people and the public link are not mentioned; cancel closes the dialog and sends no /move", async () => {
    const s = stub();
    renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop A");
    const dialog = await findSettledDialog();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Move into group" })).not.toBeDisabled());
    expect(dialog).not.toHaveTextContent("Per-person sharing");
    expect(dialog).not.toHaveTextContent("public link");
    expect(dialog).toHaveTextContent("Its version history and comments are cleared");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(s.calls.filter((c) => c.url === URLS.move)).toEqual([]);
  });

  it("move success: re-reads the note first, then POST /move with { groupId, keepHistory: false }; the cache converges to the group shape (write order is covered by api/note-move.test)", async () => {
    const s = stub({ shares: [BOB], token: TOKEN });
    const qc = renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop C");
    const dialog = await findSettledDialog();
    const submit = within(dialog).getByRole("button", { name: "Move into group" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);

    await waitFor(() => expect(s.calls.some((c) => c.url === URLS.move)).toBe(true));
    const noteRead = s.calls.findIndex((c) => c.method === "GET" && c.url === URLS.note);
    const moveCall = s.calls.findIndex((c) => c.method === "POST" && c.url === URLS.move);
    expect(noteRead).toBeGreaterThanOrEqual(0);
    expect(moveCall).toBeGreaterThan(noteRead);
    expect(s.calls[moveCall].body).toEqual({ groupId: GC, keepHistory: false });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText('Moved into "Workshop C"')).toBeInTheDocument();
    expect(qc.getQueryData(["shares", NOTE.id])).toEqual([]);
    expect(qc.getQueryData(["public-link", NOTE.id])).toEqual({ token: null, slug: null, width: "full" });
    expect(qc.getQueryData(["note", NOTE.id])).toEqual(MOVED);
  });

  it("move's submit button is disabled until shares and public-link have succeeded; pressable once both have arrived", async () => {
    for (const url of [URLS.shares, URLS.link]) {
      const s = stub({ hold: new Set([url]) });
      renderMenu();
      await pickFlyout("note-menu-move-to", "Workshop A");
      const submit = within(await findSettledDialog()).getByRole("button", { name: "Move into group" });
      await waitFor(() => expect(s.calls.some((c) => c.url === url)).toBe(true));
      await act(async () => {});
      expect(submit).toBeDisabled();
      s.release(url, url === URLS.shares ? okJson([]) : okJson({ token: null, slug: null }));
      await waitFor(() => expect(submit).not.toBeDisabled());
      cleanup();
      vi.unstubAllGlobals();
      stubInlineMode(false);
    }
  });

  it("pressing submit again while the pre-submit check of a move is in flight: the button is disabled and nothing is resent (the note is re-read once)", async () => {
    const s = stub();
    renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop A");
    const submit = within(await findSettledDialog()).getByRole("button", { name: "Move into group" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    s.server.hold = new Set([URLS.note]);
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    await act(async () => {});
    expect(s.calls.filter((c) => c.method === "GET" && c.url === URLS.note)).toHaveLength(1);
    expect(s.calls.filter((c) => c.url === URLS.move)).toEqual([]);
  });

  it("copy sends no /shares or /public-link requests", async () => {
    const s = stub();
    renderMenu(GROUP_NOTE);
    await pickFlyout("note-menu-copy-to", "Workshop C");
    fireEvent.click(within(await findSettledDialog()).getByRole("button", { name: "Copy into group" }));
    await waitFor(() => expect(s.calls.some((c) => c.url === URLS.copy)).toBe(true));
    expect(s.calls.filter((c) => c.url === URLS.shares || c.url === URLS.link)).toEqual([]);
  });

  it("Esc inside the flyout closes only the second level (menu still open, focus returns to the submenu trigger); a second Esc closes the menu", async () => {
    stub();
    renderMenu();
    const trigger = await openMenuReady("note-menu-move-to");
    const sub = await openFlyout(trigger);
    const item = within(sub).getByRole("menuitem", { name: "Workshop A" });
    item.focus();
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Workshop A" })).toBeNull());
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("after the confirm dialog closes (cancel) focus returns to the kebab trigger", async () => {
    stub();
    renderMenu();
    await pickFlyout("note-menu-copy-to", "Workshop A");
    const dialog = await findSettledDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "More" })).toHaveFocus());
  });

  it("pre-submit check fails (the re-read shows it is already a group note): no /move, changedElsewhere toast, dialog closes", async () => {
    const s = stub();
    renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop A");
    s.server.latest = MOVED;
    const dialog = await findSettledDialog();
    const submit = within(dialog).getByRole("button", { name: "Move into group" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);
    expect(await screen.findByText("This note was changed elsewhere, so nothing was moved.")).toBeInTheDocument();
    expect(s.calls.filter((c) => c.url === URLS.move)).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("move fails with 409: destructive toast (errors.conflict), dialog closes", async () => {
    stub({ move: () => failJson(409, "conflict") });
    renderMenu();
    await pickFlyout("note-menu-move-to", "Workshop A");
    const dialog = await findSettledDialog();
    const submit = within(dialog).getByRole("button", { name: "Move into group" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);
    expect(await screen.findByText("Something changed while you were doing that. Reload and try again.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("copy confirm is an outline submit button; success shows a \"Copied into ...\" toast with \"Open copy\" (altText), clicking navigates to the copy's /g/ URL; the note is not re-read and no /move is sent", async () => {
    const s = stub();
    renderMenu();
    await pickFlyout("note-menu-copy-to", "Workshop A");

    const dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('This creates a copy in "Workshop A"; the original stays as it is.');
    expect(dialog).toHaveTextContent("version history and backlinks are not copied");
    const submit = within(dialog).getByRole("button", { name: "Copy into group" });
    expect(submit).not.toHaveClass("bg-destructive");
    expect(submit).toHaveClass("border-input", "bg-transparent");
    fireEvent.click(submit);

    expect(await screen.findByText('Copied into "Workshop A"')).toBeInTheDocument();
    expect(s.calls.find((c) => c.url === URLS.copy)?.body).toEqual({ groupId: GA });
    expect(
      document.querySelector('[data-radix-toast-announce-alt="You can also open the copy from the sidebar."]'),
    ).not.toBeNull();
    expect(s.calls.filter((c) => c.url === URLS.move || (c.method === "GET" && c.url === URLS.note))).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Open copy" }));
    expect(await screen.findByText("copy page")).toBeInTheDocument();
  });

  it("a group note can also be copied to another group: POST /copy with { groupId }", async () => {
    const s = stub();
    renderMenu(GROUP_NOTE);
    await pickFlyout("note-menu-copy-to", "Workshop C");
    const dialog = await findSettledDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy into group" }));
    await waitFor(() => expect(s.calls.find((c) => c.url === URLS.copy)?.body).toEqual({ groupId: GC }));
  });

  it("pressing again while a copy submit is pending: the button is disabled and POST /copy still happens once", async () => {
    const s = stub({ copy: () => new Promise<Response>(() => {}) });
    renderMenu();
    await pickFlyout("note-menu-copy-to", "Workshop A");
    const submit = within(await findSettledDialog()).getByRole("button", { name: "Copy into group" });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(s.calls.filter((c) => c.url === URLS.copy)).toHaveLength(1));
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    await act(async () => {});
    expect(s.calls.filter((c) => c.url === URLS.copy)).toHaveLength(1);
  });

  it("copy fails: destructive toast (errors.group_not_found), dialog closes", async () => {
    stub({ copy: () => failJson(404, "group_not_found") });
    renderMenu();
    await pickFlyout("note-menu-copy-to", "Workshop A");
    fireEvent.click(within(await findSettledDialog()).getByRole("button", { name: "Copy into group" }));
    expect(await screen.findByText("We couldn't find that group.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  describe("in-place expand form (narrow viewport / touch)", () => {
    beforeEach(() => stubInlineMode(true));

    it("in-place expand form: the move/copy trigger items each have their own icon and the right-side arrow (pointing down) remains", async () => {
      stub();
      renderMenu();
      const move = await openMenuReady("note-menu-move-to");
      const moveIcon = move.querySelector('svg[data-icon="folder-input"]');
      expect(moveIcon).not.toBeNull();
      expect(moveIcon).toHaveClass("mr-2", "h-4", "w-4");
      expect(move.querySelector('svg[data-icon="chevron-down"]')).not.toBeNull();
      const copy = screen.getByTestId("note-menu-copy-to");
      const copyIcon = copy.querySelector('svg[data-icon="copy"]');
      expect(copyIcon).not.toBeNull();
      expect(copyIcon).toHaveClass("mr-2", "h-4", "w-4");
      expect(copy.querySelector('svg[data-icon="chevron-down"]')).not.toBeNull();
    });

    it("no flyout: clicking the trigger expands downward inside the same menu (indented group items) with aria-expanded in sync; clicking again collapses", async () => {
      stub();
      renderMenu();
      const trigger = await openMenuReady("note-menu-move-to");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("menuitem", { name: "Workshop A" })).toBeNull();

      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      const items = screen.getAllByRole("menuitem", { name: /Workshop/ });
      expect(items.map((e) => e.textContent)).toEqual(["Workshop A", "Workshop C"]);
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      expect(screen.getByRole("menu")).toContainElement(items[0]);
      expect(items[0]).toHaveClass("pl-6");

      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("menuitem", { name: "Workshop A" })).toBeNull();
      expect(screen.getByRole("menu")).toBeInTheDocument();
    });

    it("one group expands at a time; keyboard: right expands, left collapses and stays in the menu; Esc first collapses (menu still open), a second Esc closes the menu", async () => {
      stub();
      renderMenu();
      const move = await openMenuReady("note-menu-move-to");
      const copy = screen.getByTestId("note-menu-copy-to");

      move.focus();
      fireEvent.keyDown(move, { key: "ArrowRight" });
      expect(move).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(copy);
      expect(move).toHaveAttribute("aria-expanded", "false");
      expect(copy).toHaveAttribute("aria-expanded", "true");

      fireEvent.keyDown(copy, { key: "ArrowLeft" });
      expect(copy).toHaveAttribute("aria-expanded", "false");

      fireEvent.keyDown(copy, { key: "ArrowRight" });
      expect(copy).toHaveAttribute("aria-expanded", "true");
      const first = screen.getByRole("menuitem", { name: "Workshop A" });
      first.focus();
      fireEvent.keyDown(first, { key: "Escape" });
      await waitFor(() => expect(copy).toHaveAttribute("aria-expanded", "false"));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      await waitFor(() => expect(copy).toHaveFocus());

      fireEvent.keyDown(copy, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    });

    it("picking a group closes the menu and opens the same confirm dialog; the move confirm content equals the flyout form, and confirming POSTs /move", async () => {
      const s = stub({ shares: [BOB], token: TOKEN });
      renderMenu();
      fireEvent.click(await openMenuReady("note-menu-move-to"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Workshop A" }));

      const dialog = await findSettledDialog();
      expect(screen.queryByRole("menu")).toBeNull();
      expect(dialog).toHaveTextContent('Move this note into "Workshop A"?');
      await waitFor(() => expect(dialog).toHaveTextContent("Per-person sharing with Bob is removed"));
      const submit = within(dialog).getByRole("button", { name: "Move into group" });
      expect(submit).toHaveClass("bg-destructive");
      await waitFor(() => expect(submit).not.toBeDisabled());
      fireEvent.click(submit);
      await waitFor(() => expect(s.calls.find((c) => c.url === URLS.move)?.body).toEqual({ groupId: GA, keepHistory: false }));
    });

    it("copy: pick a group, confirm, POST /copy, toast with Open copy", async () => {
      const s = stub();
      renderMenu();
      fireEvent.click(await openMenuReady("note-menu-copy-to"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Workshop C" }));
      fireEvent.click(within(await findSettledDialog()).getByRole("button", { name: "Copy into group" }));
      expect(await screen.findByText('Copied into "Workshop C"')).toBeInTheDocument();
      expect(s.calls.find((c) => c.url === URLS.copy)?.body).toEqual({ groupId: GC });
      expect(screen.getByRole("button", { name: "Open copy" })).toBeInTheDocument();
    });

    it("closing and reopening the menu returns to the collapsed state", async () => {
      stub();
      renderMenu();
      const trigger = await openMenuReady();
      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      fireEvent.keyDown(trigger, { key: "Escape" }); // the first Esc while expanded only collapses
      fireEvent.keyDown(trigger, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      openMenu();
      expect(await screen.findByTestId("note-menu-copy-to")).toHaveAttribute("aria-expanded", "false");
    });
  });
});

// The confirm dialog with folders, the destination of "make a copy" and the fallback. Renders GroupTransferDialog directly.
describe("GroupTransferDialog: folder destination", () => {
  const GG = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  const GROUP_G = groupDto({ id: GG, name: "G" }, memberRole());
  const IN_A: NoteDto = { ...NOTE, folderId: "A" };
  const GROUP_NOTE_IN_GF: NoteDto = { ...MOVED, id: NOTE.id, groupId: GG, group: { id: GG, name: "G" }, folderId: "GF" };
  /** A note shared with me that I placed in shared private folder S1 (the placement id must not follow the copy). */
  const SHARED_IN_S1: NoteDto = {
    ...NOTE,
    role: "editor",
    ownerId: "someone",
    ownerHandle: "someone",
    permissions: { ...EDITOR_PERMS, moveToGroup: false },
    folderId: "S1",
  };

  /** Mounted like NoteMenu: onClose unmounts the confirm dialog (otherwise the modal would hide the toast behind aria-hidden). */
  function DialogHost({ note, pick }: { note: NoteDto; pick: GroupTransferPick }) {
    const [open, setOpen] = useState(true);
    return open ? <GroupTransferDialog note={note} pick={pick} onClose={() => setOpen(false)} /> : null;
  }

  function renderDialog(note: NoteDto, pick: GroupTransferPick) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["folders"], []);
    queryClient.setQueryData(["notes"], []);
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/here"]}>
          <Routes>
            <Route path="/here" element={<DialogHost note={note} pick={pick} />} />
          </Routes>
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { queryClient };
  }

  const copyBodies = (s: ReturnType<typeof stub>) => s.calls.filter((c) => c.url === URLS.copy).map((c) => c.body);
  const moveBodies = (s: ReturnType<typeof stub>) => s.calls.filter((c) => c.url === URLS.move).map((c) => c.body);

  /** Replies to /copy in order from `replies`. */
  function copySequence(...replies: Array<() => Response>) {
    return () => {
      const next = replies.shift();
      if (next === undefined) throw new Error("no more /copy replies");
      return next();
    };
  }

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
    stubInlineMode(false);
  });
  afterEach(() => {
    cleanup();
    act(() => dismissAllToasts());
    vi.unstubAllGlobals();
  });

  it("duplicate: note in A -> POST /copy {folderId:A}; note at root -> {}", async () => {
    let s = stub();
    renderDialog(IN_A, { kind: "copy", target: { type: "duplicate" } });
    let dialog = await findSettledDialog();
    expect(within(dialog).getByRole("heading", { name: "Make a copy" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("This creates a copy in your own notes; the original stays as it is.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(copyBodies(s)).toEqual([{ folderId: "A" }]));
    cleanup();
    vi.unstubAllGlobals();
    act(() => dismissAllToasts());

    s = stub();
    renderDialog(NOTE, { kind: "copy", target: { type: "duplicate" } });
    dialog = await findSettledDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(copyBodies(s)).toEqual([{}]));
    expect(await screen.findByText("Copied to your notes")).toBeInTheDocument();
  });

  it("inPlace: group note in GF -> POST /copy {groupId:G, folderId:GF}", async () => {
    const s = stub();
    renderDialog(GROUP_NOTE_IN_GF, { kind: "copy", target: { type: "inPlace", group: GROUP_G } });
    const dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('next to the original in "G"');
    fireEvent.click(within(dialog).getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(copyBodies(s)).toEqual([{ groupId: GG, folderId: "GF" }]));
  });

  it('personal with a folder (shared note): {folderId:A}, description contains "My notes › A", button Copy to my notes; without a folder: {} and the description as it is now', async () => {
    let s = stub();
    renderDialog(SHARED_IN_S1, { kind: "copy", target: { type: "personal", folder: { id: "A", path: "My notes › A" } } });
    let dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('This creates a copy in "My notes › A"; the original stays as it is.');
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy to my notes" }));
    await waitFor(() => expect(copyBodies(s)).toEqual([{ folderId: "A" }]));
    expect(await screen.findByText("Copied to your notes")).toBeInTheDocument();
    cleanup();
    vi.unstubAllGlobals();
    act(() => dismissAllToasts());

    s = stub();
    renderDialog(SHARED_IN_S1, { kind: "copy", target: { type: "personal" } });
    dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent("This creates a copy in your own notes; the original stays as it is.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy to my notes" }));
    await waitFor(() => expect(copyBodies(s)).toEqual([{}]));
  });

  it('group with a folder: {groupId:G, folderId:GF}, description contains "G › GF"; the success toast as it is now (group name)', async () => {
    const s = stub();
    renderDialog(NOTE, { kind: "copy", target: { type: "group", group: GROUP_G, folder: { id: "GF", path: "G › GF" } } });
    const dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('This creates a copy in "G › GF"; the original stays as it is.');
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy into group" }));
    await waitFor(() => expect(copyBodies(s)).toEqual([{ groupId: GG, folderId: "GF" }]));
    expect(await screen.findByText('Copied into "G"')).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open copy" })).toBeInTheDocument();
  });

  it('MoveDialog with a folder: description Move this note into "G › GF"?, body {groupId, folderId}, toast Moved into "G › GF"; without a folder: body keys are [groupId, keepHistory]', async () => {
    let s = stub();
    renderDialog(NOTE, { kind: "move", target: { type: "group", group: GROUP_G, folder: { id: "GF", path: "G › GF" } } });
    let dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('Move this note into "G › GF"?');
    let submit = within(dialog).getByRole("button", { name: "Move into group" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);
    await waitFor(() => expect(moveBodies(s)).toEqual([{ groupId: GG, folderId: "GF", keepHistory: false }]));
    expect(await screen.findByText('Moved into "G › GF"')).toBeInTheDocument();
    cleanup();
    vi.unstubAllGlobals();
    act(() => dismissAllToasts());

    s = stub();
    renderDialog(NOTE, { kind: "move", target: { type: "group", group: GROUP_G } });
    dialog = await findSettledDialog();
    expect(dialog).toHaveTextContent('Move this note into "G"?');
    submit = within(dialog).getByRole("button", { name: "Move into group" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(submit);
    await waitFor(() => expect(moveBodies(s)).toHaveLength(1));
    expect(Object.keys(moveBodies(s)[0] as object)).toEqual(["groupId", "keepHistory"]);
    expect(await screen.findByText('Moved into "G"')).toBeInTheDocument();
  });

  it.each([
    ["duplicate", IN_A, { type: "duplicate" } as TransferTarget, { folderId: "A" }, {}],
    ["inPlace", GROUP_NOTE_IN_GF, { type: "inPlace", group: GROUP_G } as TransferTarget, { groupId: GG, folderId: "GF" }, { groupId: GG }],
  ])(
    "make a copy (%s) first gets 404 folder_not_found: resent once without folderId, the toast falls back to the root level with Open copy, ['folders'] is invalidated",
    async (_name, note, target, first, second) => {
      const s = stub({ copy: copySequence(() => failJson(404, "folder_not_found"), () => okJson(COPY, 201)) });
      const { queryClient } = renderDialog(note, { kind: "copy", target });
      fireEvent.click(within(await findSettledDialog()).getByRole("button", { name: "Make a copy" }));
      expect(await screen.findByText("Copy created at the top level (the original folder is gone)")).toBeInTheDocument();
      expect(copyBodies(s)).toEqual([first, second]);
      expect(screen.getByRole("button", { name: "Open copy" })).toBeInTheDocument();
      expect(queryClient.getQueryState(["folders"])?.isInvalidated).toBe(true);
    },
  );

  it("the fallback resend also fails: the current error toast, sent twice in total", async () => {
    const s = stub({ copy: copySequence(() => failJson(404, "folder_not_found"), () => failJson(404, "group_not_found")) });
    renderDialog(IN_A, { kind: "copy", target: { type: "duplicate" } });
    fireEvent.click(within(await findSettledDialog()).getByRole("button", { name: "Make a copy" }));
    expect(await screen.findByText("We couldn't find that group.")).toBeInTheDocument();
    expect(copyBodies(s)).toEqual([{ folderId: "A" }, {}]);
  });

  it.each([
    ["personal", SHARED_IN_S1, { type: "personal", folder: { id: "A", path: "My notes › A" } } as TransferTarget, "Copy to my notes"],
    ["group", NOTE, { type: "group", group: GROUP_G, folder: { id: "GF", path: "G › GF" } } as TransferTarget, "Copy into group"],
  ])("an explicitly chosen folder (%s) gets 404 folder_not_found: no retry, toast Folder not found., ['folders']/['notes'] are invalidated", async (_name, note, target, button) => {
    const s = stub({ copy: copySequence(() => failJson(404, "folder_not_found"), () => okJson(COPY, 201)) });
    const { queryClient } = renderDialog(note, { kind: "copy", target });
    fireEvent.click(within(await findSettledDialog()).getByRole("button", { name: button }));
    expect(await screen.findByText("Folder not found.")).toBeInTheDocument();
    await act(async () => {});
    expect(copyBodies(s)).toHaveLength(1);
    expect(queryClient.getQueryState(["folders"])?.isInvalidated).toBe(true);
    // When ['folders'] fails useCopyNote's onSettled also invalidates; when ['notes'] fails only invalidateFolderRelated does.
    expect(queryClient.getQueryState(["notes"])?.isInvalidated).toBe(true);
  });

  it("zh: the copy-created text (original folder gone, placed at the top level) and the moved-to text", async () => {
    await i18n.changeLanguage("zh-TW");
    stub({ copy: copySequence(() => failJson(404, "folder_not_found"), () => okJson(COPY, 201)) });
    renderDialog(IN_A, { kind: "copy", target: { type: "duplicate" } });
    fireEvent.click(within(await findSettledDialog()).getByRole("button", { name: "建立副本" }));
    expect(await screen.findByText("已建立副本（原資料夾已不在，放在最上層）")).toBeInTheDocument();
    expect(i18n.t("folders.movedTo", { name: "我的筆記 › A" })).toBe("已移到「我的筆記 › A」");
    await i18n.changeLanguage("en");
    expect(i18n.t("folders.movedTo", { name: "A" })).toBe("Moved to “A”");
  });
});

describe("GroupTransferDialog: files and links the note references", () => {
  const MOVE_TO_A: GroupTransferPick = { kind: "move", target: { type: "group", group: GROUP_A } };
  const COPY_TO_A: GroupTransferPick = { kind: "copy", target: { type: "group", group: GROUP_A } };
  const COPY_TO_ME: GroupTransferPick = { kind: "copy", target: { type: "personal" } };
  const COPIES: ReferenceCopiesDto = {
    files: [
      { fromItemId: "f1", toItemId: "t1" },
      { fromItemId: "f2", toItemId: "t2" },
    ],
    linkItemIds: ["l1"],
    left: 0,
  };
  const FOUND = () => okJson(copyPreview({ files: 2, fileBytes: 2048, links: 1 }));
  const bodies = (s: ReturnType<typeof stub>, url: string) => s.calls.filter((c) => c.method === "POST" && c.url === url).map((c) => c.body);

  function Host({ note, pick }: { note: NoteDto; pick: GroupTransferPick }) {
    const [open, setOpen] = useState(true);
    return open ? <GroupTransferDialog note={note} pick={pick} onClose={() => setOpen(false)} /> : null;
  }

  function show(note: NoteDto, pick: GroupTransferPick) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["space-items", "x"], []);
    queryClient.setQueryData(["storage"], {});
    queryClient.setQueryData(["groups", GA, "storage"], {});
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <Host note={note} pick={pick} />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return queryClient;
  }
  const stale = (queryClient: QueryClient, key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated;

  async function press(dialog: HTMLElement, name: string) {
    const submit = within(dialog).getByRole("button", { name });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
  }

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
  });
  afterEach(() => {
    cleanup();
    act(() => dismissAllToasts());
    vi.unstubAllGlobals();
  });

  it("move with the box ticked: asks for the preview, sends copyReferences, says what was copied, and caches the note without the extra key", async () => {
    const s = stub({ preview: FOUND, move: () => okJson({ ...MOVED, referenceCopies: COPIES }) });
    const queryClient = show(NOTE, MOVE_TO_A);
    const dialog = await findSettledDialog();
    expect(bodies(s, PREVIEW_URL)).toEqual([{ noteIds: [NOTE.id], action: "move", groupId: GA }]);
    expect(within(dialog).getByRole("checkbox", { name: "Copy 2 files (2 KB) and 1 link into this group" })).toBeChecked();
    await press(dialog, "Move into group");
    expect(await screen.findByText("Copied 2 files and 1 link into the group's library.")).toBeInTheDocument();
    expect(screen.getByText('Moved into "Workshop A"')).toBeInTheDocument();
    expect(bodies(s, URLS.move)).toEqual([{ groupId: GA, keepHistory: false, copyReferences: true }]);
    expect(queryClient.getQueryData(["note", NOTE.id])).toEqual(MOVED);
    expect(stale(queryClient, ["space-items", "x"])).toBe(true);
    expect(stale(queryClient, ["groups", GA, "storage"])).toBe(true);
  });

  it("move with the box unticked: no extra field, no extra sentence", async () => {
    const s = stub({ preview: FOUND });
    const queryClient = show(NOTE, MOVE_TO_A);
    const dialog = await findSettledDialog();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /^Copy 2 files/ }));
    await press(dialog, "Move into group");
    expect(await screen.findByText('Moved into "Workshop A"')).toBeInTheDocument();
    expect(bodies(s, URLS.move)).toEqual([{ groupId: GA, keepHistory: false }]);
    expect(screen.queryByText(/^Copied/)).toBeNull();
    expect(stale(queryClient, ["space-items", "x"])).toBe(false);
  });

  it("copy to a group and to my notes: the field is sent, the sentence names the library, that library's list and usage are refetched", async () => {
    let s = stub({ preview: FOUND, copy: () => okJson({ ...COPY, referenceCopies: COPIES }, 201) });
    let queryClient = show(NOTE, COPY_TO_A);
    await press(await findSettledDialog(), "Copy into group");
    expect(await screen.findByText("Copied 2 files and 1 link into the group's library.")).toBeInTheDocument();
    expect(bodies(s, PREVIEW_URL)).toEqual([{ noteIds: [NOTE.id], action: "copy", groupId: GA }]);
    expect(bodies(s, URLS.copy)).toEqual([{ groupId: GA, copyReferences: true }]);
    expect(queryClient.getQueryData(["note", COPY.id])).toEqual(COPY);
    expect(stale(queryClient, ["groups", GA, "storage"])).toBe(true);
    expect(stale(queryClient, ["storage"])).toBe(false);
    cleanup();
    act(() => dismissAllToasts());

    s = stub({ preview: FOUND, copy: () => okJson({ ...COPY, referenceCopies: COPIES }, 201) });
    queryClient = show(GROUP_NOTE, COPY_TO_ME);
    const dialog = await findSettledDialog();
    expect(within(dialog).getByRole("checkbox", { name: "Copy 2 files (2 KB) and 1 link into your library" })).toBeChecked();
    await press(dialog, "Copy to my notes");
    expect(await screen.findByText("Copied 2 files and 1 link into your library.")).toBeInTheDocument();
    expect(bodies(s, PREVIEW_URL)).toEqual([{ noteIds: [NOTE.id], action: "copy" }]);
    expect(bodies(s, URLS.copy)).toEqual([{ copyReferences: true }]);
    expect(stale(queryClient, ["space-items", "x"])).toBe(true);
    expect(stale(queryClient, ["storage"])).toBe(true);
  });

  it.each([
    ["duplicate", NOTE, { type: "duplicate" } as TransferTarget],
    ["inPlace", GROUP_NOTE, { type: "inPlace", group: GROUP_A } as TransferTarget],
  ])("make a copy (%s): no preview is asked for and no option shown", async (_name, note, target) => {
    const s = stub({ preview: FOUND });
    show(note, { kind: "copy", target });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("status")).toBeNull();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await press(dialog, "Make a copy");
    await waitFor(() => expect(bodies(s, URLS.copy)).toHaveLength(1));
    expect(bodies(s, URLS.copy)[0]).not.toHaveProperty("copyReferences");
    expect(bodies(s, PREVIEW_URL)).toEqual([]);
  });

  it("the submit button waits for the preview; Cancel works meanwhile", async () => {
    stub({ preview: () => new Promise<Response>(() => {}) });
    show(NOTE, COPY_TO_A);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("status")).toHaveTextContent("Checking the references…");
    expect(within(dialog).getByRole("button", { name: "Copy into group" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each([
    ["move", MOVE_TO_A, "Move into group", URLS.move, { groupId: GA, keepHistory: false }],
    ["copy", COPY_TO_A, "Copy into group", URLS.copy, { groupId: GA }],
  ])("no room (%s): the submit button is disabled until the box is unticked, then nothing extra is sent", async (_name, pick, button, url, body) => {
    const s = stub({ preview: () => okJson(copyPreview({ files: 1, fileBytes: 10, blocked: "storage" })) });
    show(NOTE, pick);
    const dialog = await findSettledDialog();
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("This group doesn't have enough storage space"));
    await act(async () => {});
    expect(within(dialog).getByRole("button", { name: button })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /^Copy 1 file/ }));
    await press(dialog, button);
    await waitFor(() => expect(bodies(s, url)).toEqual([body]));
  });

  it("the preview fails: the note can still be moved, without the field", async () => {
    const s = stub({ preview: () => failJson(429, "too_many_requests") });
    show(NOTE, MOVE_TO_A);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/^Couldn't check the references\./)).toBeInTheDocument();
    await press(dialog, "Move into group");
    await waitFor(() => expect(bodies(s, URLS.move)).toEqual([{ groupId: GA, keepHistory: false }]));
  });
});

// The kebab's level-by-level submenu. Wide = flyout (jsdom default); narrow/touch = expand in place. In jsdom focus and submenu level changes are only checked as
// "the code moved focus / the state changed"; real browsers are covered by e2e 41.
describe("kebab level-by-level submenu", () => {
  const GG = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  const GH = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const G = groupDto({ id: GG, name: "G" }, memberRole());
  const H = groupDto({ id: GH, name: "H" }, memberRole());
  const A = folderDto({ id: "A", name: "A" });
  const A1 = folderDto({ id: "A1", name: "A1", parentId: "A" });
  const A2 = folderDto({ id: "A2", name: "A2", parentId: "A1" });
  const B = folderDto({ id: "B", name: "B" });
  const GF = groupFolder({ id: "GF", name: "GF", groupId: GG });
  const HF = groupFolder({ id: "HF", name: "HF", groupId: GH });
  const SF = sharedFolder({ id: "SF", name: "SF" });
  /** Personal A contains A1, B; groups G, H have no folders. */
  const BASE_SERVER = { groups: [G, H], folders: [A, A1, B] };

  /** Accessible name: aria-label first, otherwise the aria-hidden children are removed. */
  function accessibleName(el: Element): string {
    const label = el.getAttribute("aria-label");
    if (label !== null) return label;
    const clone = el.cloneNode(true) as Element;
    clone.querySelectorAll('[aria-hidden="true"]').forEach((hidden) => hidden.remove());
    return (clone.textContent ?? "").trim();
  }
  const names = (container: HTMLElement) => within(container).queryAllByRole("menuitem").map(accessibleName);
  /** Items and separators in DOM order (a separator is recorded as an em dash). */
  const entries = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('[role="menuitem"], [role="separator"]')).map((el) =>
      el.getAttribute("role") === "separator" ? "—" : accessibleName(el),
    );
  const placeBodies = (s: ReturnType<typeof stub>) => s.calls.filter((c) => c.method === "PUT" && c.url === URLS.place).map((c) => c.body);
  const subMenu = (name = "Move to…") => screen.queryByRole("menu", { name });

  /** Opens the kebab, then the Move to... submenu by keyboard (the first level of the wide stacked form), and waits for it to have the `expected` items. */
  async function openMoveSub(expected: string[]): Promise<HTMLElement> {
    const sub = await openFlyout(await openMenuReady("note-menu-move-to"));
    await waitFor(() => expect(names(sub)).toEqual(expected));
    return sub;
  }

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
    stubInlineMode(false);
  });
  afterEach(() => {
    cleanup();
    act(() => dismissAllToasts());
    vi.unstubAllGlobals();
  });

  /** If an item's first child is an svg, returns its data-icon; otherwise null. */
  const leadIcons = (container: HTMLElement) =>
    Object.fromEntries(
      within(container)
        .queryAllByRole("menuitem")
        .map((el) => [accessibleName(el), el.firstElementChild instanceof SVGElement ? el.firstElementChild.getAttribute("data-icon") : null]),
    );

  /** Stacked form: presses right on the SubTrigger named `name` at the `parent` level and returns the submenu it opens (Radix names the submenu after its trigger). */
  async function openCascade(parent: HTMLElement, name: string): Promise<HTMLElement> {
    const trigger = within(parent).getByRole("menuitem", { name });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    return screen.findByRole("menu", { name });
  }

  // The wide form is stacked (Radix nested submenus; see the WC cases in the wide-screen stacking describe below). The cases here are independent of the form
  // and stay green in the wide form (same-space move, greyed items, confirm dialog, leading icons); the wide SubTrigger has no ", open".
  it("clicking \"B\" (no subfolders): the menu closes, no confirm dialog, PUT {folderId:B}, and the moved-to toast shows", async () => {
    const s = stub(BASE_SERVER);
    renderMenu();
    const sub = await openMoveSub(["A", "B", "G", "H"]);
    fireEvent.click(within(sub).getByRole("menuitem", { name: "B" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(await screen.findByText("Moved to “B”")).toBeInTheDocument();
    expect(placeBodies(s)).toEqual([{ folderId: "B" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("Copy to... first level, picking \"Make a copy\": the CopyDialog title is Make a copy", async () => {
    stub(BASE_SERVER);
    renderMenu();
    const sub = await openFlyout(await openMenuReady("note-menu-copy-to"));
    await waitFor(() => expect(names(sub)).toEqual(["Make a copy", "A", "B", "G", "H"]));
    fireEvent.click(within(sub).getByRole("menuitem", { name: "Make a copy" }));
    const dialog = await findSettledDialog();
    expect(within(dialog).getByRole("heading", { name: "Make a copy" })).toBeInTheDocument();
  });

  it("note in B (no subfolders): the first level has Top level and the B item is aria-disabled", async () => {
    stub(BASE_SERVER);
    renderMenu({ ...NOTE, folderId: "B" });
    const sub = await openMoveSub(["Top level", "A", "B", "G", "H"]);
    expect(within(sub).getByRole("menuitem", { name: "B" })).toHaveAttribute("aria-disabled", "true");
    expect(within(sub).getByRole("menuitem", { name: "Top level" })).not.toHaveAttribute("aria-disabled");
  });

  it("group note (edit): Move to... lists only this group's folders; read-only: no Move to...; shared note: lists only shared folders", async () => {
    const IN_G: NoteDto = { ...MOVED, groupId: GG, group: { id: GG, name: "G" } };
    stub({ groups: [G, H], folders: [A, GF, HF, SF] });
    renderMenu(IN_G);
    await openMoveSub(["GF"]);
    cleanup();
    vi.unstubAllGlobals();
    stubInlineMode(false);

    stub({ groups: [G, H], folders: [A, GF, HF, SF] });
    renderMenu({ ...IN_G, role: "viewer", permissions: { ...EDITOR_PERMS, edit: false } });
    await openMenuReady("note-menu-copy-to");
    await act(async () => {});
    expect(screen.queryByTestId("note-menu-move-to")).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    stubInlineMode(false);

    stub({ groups: [G, H], folders: [A, GF, HF, SF] });
    renderMenu({ ...NOTE, role: "editor", ownerId: "someone", ownerHandle: "someone", permissions: { ...EDITOR_PERMS, moveToGroup: false } });
    await openMoveSub(["SF"]);
  });

  it("leading icons of stacked destination items: folder -> folder, group -> users; in A's submenu Move here is corner-down-right and A1 is folder; icons are aria-hidden, mr-2 h-4 w-4", async () => {
    stub(BASE_SERVER);
    renderMenu();
    const sub = await openMoveSub(["A", "B", "G", "H"]);
    expect(leadIcons(sub)).toEqual({ A: "folder", B: "folder", G: "users", H: "users" });
    for (const name of ["A", "B", "G"]) {
      const icon = within(sub).getByRole("menuitem", { name }).querySelector("svg");
      expect(icon).toHaveAttribute("aria-hidden", "true");
      expect(icon).toHaveClass("mr-2", "h-4", "w-4", "shrink-0");
    }
    const a = await openCascade(sub, "A");
    await waitFor(() => expect(names(a)).toEqual(["Move here", "A1"]));
    expect(leadIcons(a)).toEqual({ "Move here": "corner-down-right", A1: "folder" });
  });

  it("stacked Copy to...: make a copy -> copy, a group note's my-notes entry -> user, group -> users; Top level is house", async () => {
    const IN_G: NoteDto = { ...MOVED, groupId: GG, group: { id: GG, name: "G" }, folderId: "GF" };
    stub({ groups: [G, H], folders: [A, GF, HF, SF] });
    renderMenu(IN_G);
    const sub = await openFlyout(await openMenuReady("note-menu-copy-to"));
    await waitFor(() => expect(names(sub).length).toBeGreaterThan(1));
    expect(names(sub)).toEqual(["Make a copy", "Top level", "GF", "My notes", "H"]);
    expect(leadIcons(sub)).toEqual({ "Make a copy": "copy", "Top level": "house", GF: "folder", "My notes": "user", H: "users" });
  });

  it("note in A1, moving to B: the toast uses the short name B; pressing Undo PUTs back {folderId:A1}", async () => {
    const s = stub(BASE_SERVER);
    renderMenu({ ...NOTE, folderId: "A1" });
    const sub = await openMoveSub(["Top level", "A", "B", "G", "H"]);
    fireEvent.click(within(sub).getByRole("menuitem", { name: "B" }));
    expect(await screen.findByText("Moved to “B”")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(placeBodies(s)).toEqual([{ folderId: "B" }, { folderId: "A1" }]));
  });

  describe("in-place expand form (narrow viewport / touch)", () => {
    beforeEach(() => {
      stubInlineMode(true);
    });

    /** Opens the kebab, expands Move to..., and waits for the indented area to have the `expected` items. */
    async function expandMove(expected: string[]): Promise<{ trigger: HTMLElement; group: HTMLElement }> {
      const trigger = await openMenuReady("note-menu-move-to");
      fireEvent.click(trigger);
      const group = screen.getByRole("group", { name: "Move to…" });
      await waitFor(() => expect(names(group)).toEqual(expected));
      return { trigger, group };
    }

    it("expanding shows an indented A (with >) and the rest; clicking A swaps the indented area to [Back, Move here, A1], the trigger stays and focus is on Back", async () => {
      stub(BASE_SERVER);
      renderMenu();
      const { trigger, group } = await expandMove(["A, open", "B", "G", "H"]);
      const a = within(group).getByRole("menuitem", { name: "A, open" });
      expect(a).toHaveClass("pl-6");
      expect(a.querySelector('svg[data-icon="chevron-right"]')).toHaveAttribute("aria-hidden", "true");
      fireEvent.click(a);
      await waitFor(() => expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["Back", "Move here", "A1"]));
      expect(trigger).toBeInTheDocument();
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      const back = screen.getByRole("menuitem", { name: "Back" });
      expect(back).toHaveClass("pl-6");
      expect(document.activeElement).toBe(back);
      expect(screen.getAllByRole("menu")).toHaveLength(1);
    });

    it("narrow (in-place) second-level Back: the text is Back (no chevron character) with a leading chevron-left (aria-hidden, same size class as chevron-right)", async () => {
      stub(BASE_SERVER);
      renderMenu();
      const { group } = await expandMove(["A, open", "B", "G", "H"]);
      const chevronRightClass = within(group).getByRole("menuitem", { name: "A, open" }).querySelector('svg[data-icon="chevron-right"]')?.getAttribute("class");
      fireEvent.click(within(group).getByRole("menuitem", { name: "A, open" }));
      await waitFor(() => expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["Back", "Move here", "A1"]));
      const back = screen.getByRole("menuitem", { name: "Back" });
      expect(back.textContent).toBe("Back");
      const icon = back.querySelector('svg[data-icon="chevron-left"]');
      expect(icon).not.toBeNull();
      expect(icon).toHaveAttribute("aria-hidden", "true");
      expect(icon).toHaveClass("h-4", "w-4");
      expect(chevronRightClass).toContain("h-4");
      expect(chevronRightClass).toContain("w-4");
    });

    it("leading icons of in-place destination items: folder -> folder, group -> users; Back is chevron-left, Move here is corner-down-right", async () => {
      stub(BASE_SERVER);
      renderMenu();
      const { group } = await expandMove(["A, open", "B", "G", "H"]);
      expect(leadIcons(group)).toEqual({ "A, open": "folder", B: "folder", G: "users", H: "users" });
      fireEvent.click(within(group).getByRole("menuitem", { name: "A, open" }));
      await waitFor(() => expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["Back", "Move here", "A1"]));
      expect(leadIcons(screen.getByRole("group", { name: "Move to…" }))).toEqual({ Back: "chevron-left", "Move here": "corner-down-right", A1: "folder" });
    });

    it("ArrowLeft on the second level returns to the first level (still expanded); ArrowLeft on the first level collapses", async () => {
      stub(BASE_SERVER);
      renderMenu();
      const { trigger, group } = await expandMove(["A, open", "B", "G", "H"]);
      fireEvent.click(within(group).getByRole("menuitem", { name: "A, open" }));
      const back = await screen.findByRole("menuitem", { name: "Back" });
      fireEvent.keyDown(back, { key: "ArrowLeft" });
      await waitFor(() => expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["A, open", "B", "G", "H"]));
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      const first = screen.getByRole("menuitem", { name: "A, open" });
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: "ArrowLeft" });
      await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
      expect(screen.getByRole("menu")).toBeInTheDocument();
    });

    it("Esc on the second level collapses with the menu still open; expanding again gives the first level", async () => {
      stub(BASE_SERVER);
      renderMenu();
      const { trigger, group } = await expandMove(["A, open", "B", "G", "H"]);
      fireEvent.click(within(group).getByRole("menuitem", { name: "A, open" }));
      const back = await screen.findByRole("menuitem", { name: "Back" });
      fireEvent.keyDown(back, { key: "Escape" });
      await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      fireEvent.click(trigger);
      expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["A, open", "B", "G", "H"]);
    });

    it("clicking the trigger on the second level collapses it and expanding again returns to the first level; on the second level, expanding Copy to... and then going back to Move to... also gives the first level", async () => {
      stub(BASE_SERVER);
      renderMenu();
      const { trigger, group } = await expandMove(["A, open", "B", "G", "H"]);
      fireEvent.click(within(group).getByRole("menuitem", { name: "A, open" }));
      await screen.findByRole("menuitem", { name: "Back" });
      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(trigger);
      expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["A, open", "B", "G", "H"]);

      fireEvent.click(screen.getByRole("menuitem", { name: "A, open" }));
      await screen.findByRole("menuitem", { name: "Back" });
      fireEvent.click(screen.getByTestId("note-menu-copy-to"));
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(trigger);
      expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["A, open", "B", "G", "H"]);
    });

    // The flyout form has Radix `MenuSub`'s own safeguard (when the parent menu closes or unmounts it calls onOpenChange(false), which closes the submenu and resets the path);
    // the in-place form has no such Radix safeguard; these two cases guard the reset on menu close and after selection.
    it("(in-place version) clicking outside the menu on the second level closes the whole menu; reopening and expanding gives the first level", async () => {
      stub(BASE_SERVER);
      renderMenu();
      const { group } = await expandMove(["A, open", "B", "G", "H"]);
      fireEvent.click(within(group).getByRole("menuitem", { name: "A, open" }));
      await screen.findByRole("menuitem", { name: "Back" });
      fireEvent.pointerDown(document.body);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      fireEvent.click(await openMenuReady("note-menu-move-to"));
      expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["A, open", "B", "G", "H"]);
    });

    it("(in-place version) selecting on the second level (confirm dialog), then cancel, reopen and expand gives the first level", async () => {
      stub({ ...BASE_SERVER, folders: [A, A1, B, GF] });
      renderMenu();
      const { group } = await expandMove(["A, open", "B", "G, open", "H"]);
      fireEvent.click(within(group).getByRole("menuitem", { name: "G, open" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "GF" }));
      const dialog = await findSettledDialog();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(await openMenuReady("note-menu-move-to"));
      expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["A, open", "B", "G, open", "H"]);
    });

    it("narrow: group note (edit): Move to... lists only this group's folders; read-only: no Move to...; shared note: lists only shared folders", async () => {
      const IN_G: NoteDto = { ...MOVED, groupId: GG, group: { id: GG, name: "G" } };
      stub({ groups: [G, H], folders: [A, GF, HF, SF] });
      renderMenu(IN_G);
      await expandMove(["GF"]);
      cleanup();
      vi.unstubAllGlobals();
      stubInlineMode(true);

      stub({ groups: [G, H], folders: [A, GF, HF, SF] });
      renderMenu({ ...IN_G, role: "viewer", permissions: { ...EDITOR_PERMS, edit: false } });
      await openMenuReady("note-menu-copy-to");
      await act(async () => {});
      expect(screen.queryByTestId("note-menu-move-to")).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
      stubInlineMode(true);

      stub({ groups: [G, H], folders: [A, GF, HF, SF] });
      renderMenu({ ...NOTE, role: "editor", ownerId: "someone", ownerHandle: "someone", permissions: { ...EDITOR_PERMS, moveToGroup: false } });
      await expandMove(["SF"]);
    });

    // Narrow version of the flyout form - the level's path is used by the narrow form (path.length is not consulted, see `livePath`).
    const moveGroup = () => screen.getByRole("group", { name: "Move to…" });

    it("at A > A1, A1 is deleted (folders refetch): shows the A level; pressing Back goes back one level to the first level", async () => {
      const s = stub({ ...BASE_SERVER, folders: [A, A1, A2, B] });
      const qc = renderMenu();
      await expandMove(["A, open", "B", "G", "H"]);
      fireEvent.click(screen.getByRole("menuitem", { name: "A, open" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "A1, open" }));
      await waitFor(() => expect(names(moveGroup())).toEqual(["Back", "Move here", "A2"]));
      s.server.folders = [A, B];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: ["folders"] });
      });
      await waitFor(() => expect(names(moveGroup())).toEqual(["Back", "Move here"]));
      fireEvent.click(screen.getByRole("menuitem", { name: "Back" }));
      await waitFor(() => expect(names(moveGroup())).toEqual(["A", "B", "G", "H"]));
    });

    it("at the A level, A is deleted: shows the first level; ArrowLeft on the first level collapses (it does not go back to a previous level)", async () => {
      const s = stub(BASE_SERVER);
      const qc = renderMenu();
      const { trigger } = await expandMove(["A, open", "B", "G", "H"]);
      fireEvent.click(screen.getByRole("menuitem", { name: "A, open" }));
      await waitFor(() => expect(names(moveGroup())).toEqual(["Back", "Move here", "A1"]));
      s.server.folders = [B];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: ["folders"] });
      });
      await waitFor(() => expect(names(moveGroup())).toEqual(["B", "G", "H"]));
      fireEvent.keyDown(screen.getByRole("menuitem", { name: "B" }), { key: "ArrowLeft" });
      await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
      expect(screen.getByRole("menu")).toBeInTheDocument();
    });

    it("at the A level, A is deleted: clicking \"B, open\" on the first level enters the B level (not appended after the invalid A)", async () => {
      const B1 = folderDto({ id: "B1", name: "B1", parentId: "B" });
      const s = stub({ ...BASE_SERVER, folders: [A, A1, B, B1] });
      const qc = renderMenu();
      await expandMove(["A, open", "B, open", "G", "H"]);
      fireEvent.click(screen.getByRole("menuitem", { name: "A, open" }));
      await waitFor(() => expect(names(moveGroup())).toEqual(["Back", "Move here", "A1"]));
      s.server.folders = [B, B1];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: ["folders"] });
      });
      await waitFor(() => expect(names(moveGroup())).toEqual(["B, open", "G", "H"]));
      fireEvent.click(screen.getByRole("menuitem", { name: "B, open" }));
      await waitFor(() => expect(names(moveGroup())).toEqual(["Back", "Move here", "B1"]));
    });
  });

  // Wide screens (>= 48rem and hover-capable) use Radix nested submenus stacked sideways. An item with subfolders is a SubTrigger (accessible name = item text, no ", open");
  // once expanded the first item is "Move here / Copy here", for groups "Top level"; there is no "Back"; the number of levels follows the actual tree; Esc closes one level only;
  // crossing the wide/narrow criterion while the menu is open closes the whole menu.
  describe("wide-screen stacking", () => {
    const GF1 = groupFolder({ id: "GF1", name: "GF1", groupId: GG, parentId: "GF" });
    /** Personal A contains A1, B; group G has GF containing GF1; H has no folders. */
    const WIDE_SERVER = { groups: [G, H], folders: [A, A1, B, GF, GF1] };
    const haspopup = (el: Element) => el.getAttribute("aria-haspopup") === "menu";

    beforeEach(() => {
      mockWidePointer(true);
    });

    it("personal note at root: Move to... first level = [A, B, G, H] (separator between B and G); A and G are SubTriggers, B and H are not; no \", open\", no Back; each SubTrigger has one aria-hidden chevron", async () => {
      stub(WIDE_SERVER);
      renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      expect(entries(sub)).toEqual(["A", "B", "—", "G", "H"]);
      expect(Object.fromEntries(within(sub).getAllByRole("menuitem").map((el) => [accessibleName(el), haspopup(el)]))).toEqual({
        A: true,
        B: false,
        G: true,
        H: false,
      });
      expect(screen.getAllByRole("menuitem").map(accessibleName).filter((name) => name.endsWith(", open"))).toEqual([]);
      expect(screen.queryByRole("menuitem", { name: "Back" })).toBeNull();
      const triggers = Array.from(document.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]'));
      expect(triggers.map(accessibleName)).toEqual(["Export", "Move to…", "Copy to…", "A", "G"]);
      for (const trigger of triggers) {
        const chevrons = trigger.querySelectorAll('svg[data-icon="chevron-right"]');
        expect(chevrons).toHaveLength(1);
        expect(chevrons[0]).toHaveAttribute("aria-hidden", "true");
      }
    });

    it("pressing right on A opens a new submenu [Move here, A1] with focus on Move here; the Move to... submenu stays", async () => {
      stub(WIDE_SERVER);
      renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      const a = await openCascade(sub, "A");
      expect(a).not.toBe(sub);
      await waitFor(() => expect(names(a)).toEqual(["Move here", "A1"]));
      await waitFor(() => expect(within(a).getByRole("menuitem", { name: "Move here" })).toHaveFocus());
      expect(subMenu()).toBe(sub);
      expect(screen.getAllByRole("menu")).toHaveLength(3);
      // Each level of SubContent has max height, max width and scrolls (only the class presence is asserted; layout is left to manual testing in a real browser).
      for (const level of [sub, a]) {
        expect(level.className).toMatch(/(^| )max-h-\[/);
        expect(level.className).toMatch(/(^| )max-w-\[/);
        expect(level).toHaveClass("overflow-y-auto");
      }
    });

    it("note in A: the A trigger is not greyed, A's submenu \"Move here\" is aria-disabled; note in A1: in A's submenu \"A1\" is aria-disabled", async () => {
      stub(WIDE_SERVER);
      renderMenu({ ...NOTE, folderId: "A" });
      let sub = await openMoveSub(["Top level", "A", "B", "G", "H"]);
      expect(within(sub).getByRole("menuitem", { name: "A" })).not.toHaveAttribute("aria-disabled");
      let a = await openCascade(sub, "A");
      await waitFor(() => expect(names(a)).toEqual(["Move here", "A1"]));
      expect(within(a).getByRole("menuitem", { name: "Move here" })).toHaveAttribute("aria-disabled", "true");
      expect(within(a).getByRole("menuitem", { name: "A1" })).not.toHaveAttribute("aria-disabled");
      cleanup();
      vi.unstubAllGlobals();
      mockWidePointer(true);

      stub(WIDE_SERVER);
      renderMenu({ ...NOTE, folderId: "A1" });
      sub = await openMoveSub(["Top level", "A", "B", "G", "H"]);
      a = await openCascade(sub, "A");
      await waitFor(() => expect(names(a)).toEqual(["Move here", "A1"]));
      expect(within(a).getByRole("menuitem", { name: "A1" })).toHaveAttribute("aria-disabled", "true");
      expect(within(a).getByRole("menuitem", { name: "Move here" })).not.toHaveAttribute("aria-disabled");
    });

    it("opening G gives [Top level, GF] (GF is a SubTrigger); clicking Top level closes the menu and opens the move confirm describing G; opening through to GF gives [Move here, GF1] and choosing GF1 gives a description containing G > GF > GF1 and no PUT", async () => {
      const s = stub(WIDE_SERVER);
      renderMenu();
      let sub = await openMoveSub(["A", "B", "G", "H"]);
      let g = await openCascade(sub, "G");
      await waitFor(() => expect(names(g)).toEqual(["Top level", "GF"]));
      expect(haspopup(within(g).getByRole("menuitem", { name: "GF" }))).toBe(true);
      fireEvent.click(within(g).getByRole("menuitem", { name: "Top level" }));
      let dialog = await findSettledDialog();
      expect(dialog).toHaveTextContent('Move this note into "G"?');
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      sub = await openMoveSub(["A", "B", "G", "H"]);
      g = await openCascade(sub, "G");
      const gf = await openCascade(g, "GF");
      await waitFor(() => expect(names(gf)).toEqual(["Move here", "GF1"]));
      fireEvent.click(within(gf).getByRole("menuitem", { name: "GF1" }));
      dialog = await findSettledDialog();
      expect(dialog).toHaveTextContent('Move this note into "G › GF › GF1"?');
      expect(screen.queryByRole("menu")).toBeNull();
      expect(placeBodies(s)).toEqual([]);
    });

    it("a 5-level chain can be expanded at every level and the 4th level's submenu has an ordinary item D5; a 6-level chain (a deeper tree produced by a transfer) expands to E6 per the actual tree", async () => {
      stub({ groups: [G, H], folders: folderChain("D", 5) });
      renderMenu();
      let level = await openMoveSub(["D1", "G", "H"]);
      for (const name of ["D1", "D2", "D3", "D4"]) level = await openCascade(level, name);
      await waitFor(() => expect(names(level)).toEqual(["Move here", "D5"]));
      expect(haspopup(within(level).getByRole("menuitem", { name: "D5" }))).toBe(false);
      cleanup();
      vi.unstubAllGlobals();
      mockWidePointer(true);

      stub({ groups: [G, H], folders: folderChain("E", 6) });
      renderMenu();
      level = await openMoveSub(["E1", "G", "H"]);
      for (const name of ["E1", "E2", "E3", "E4", "E5"]) level = await openCascade(level, name);
      await waitFor(() => expect(names(level)).toEqual(["Move here", "E6"]));
      expect(screen.getAllByRole("menu")).toHaveLength(7);
    });

    it("Esc on the second level (A's submenu) closes only A's submenu, focus returns to A and Move to... stays open; another Esc closes Move to..., the main menu stays open and focus returns to Move to...", async () => {
      stub(WIDE_SERVER);
      renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      const a = await openCascade(sub, "A");
      const a1 = await within(a).findByRole("menuitem", { name: "A1" });
      a1.focus();
      fireEvent.keyDown(a1, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu", { name: "A" })).toBeNull());
      expect(subMenu()).toBe(sub);
      const aTrigger = within(sub).getByRole("menuitem", { name: "A" });
      expect(aTrigger).toHaveFocus();
      fireEvent.keyDown(aTrigger, { key: "Escape" });
      await waitFor(() => expect(subMenu()).toBeNull());
      expect(screen.getByRole("menu")).toBeInTheDocument();
      expect(screen.getByTestId("note-menu-move-to")).toHaveFocus();
    });

    it("left arrow on the second level closes A's submenu, focus returns to A and Move to... stays open (Radix built-in, not intercepted)", async () => {
      stub(WIDE_SERVER);
      renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      const a = await openCascade(sub, "A");
      const a1 = await within(a).findByRole("menuitem", { name: "A1" });
      a1.focus();
      fireEvent.keyDown(a1, { key: "ArrowLeft" });
      await waitFor(() => expect(screen.queryByRole("menu", { name: "A" })).toBeNull());
      expect(subMenu()).toBe(sub);
      expect(within(sub).getByRole("menuitem", { name: "A" })).toHaveFocus();
    });

    it("opening A and clicking \"A1\" (a leaf): the menu closes, PUT {folderId:A1}, the moved-to toast shows, no confirm dialog", async () => {
      const s = stub(WIDE_SERVER);
      renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      const a = await openCascade(sub, "A");
      fireEvent.click(await within(a).findByRole("menuitem", { name: "A1" }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(await screen.findByText("Moved to “A1”")).toBeInTheDocument();
      expect(placeBodies(s)).toEqual([{ folderId: "A1" }]);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("Copy to...: first level [Make a copy, A, B, G, H], G's submenu starts with Top level; note in A: A's submenu \"Copy here\" is not greyed; a group note's My notes (with personal folders) is a SubTrigger", async () => {
      stub(WIDE_SERVER);
      renderMenu();
      let sub = await openFlyout(await openMenuReady("note-menu-copy-to"));
      await waitFor(() => expect(names(sub)).toEqual(["Make a copy", "A", "B", "G", "H"]));
      const g = await openCascade(sub, "G");
      await waitFor(() => expect(names(g)).toEqual(["Top level", "GF"]));
      cleanup();
      vi.unstubAllGlobals();
      mockWidePointer(true);

      stub(WIDE_SERVER);
      renderMenu({ ...NOTE, folderId: "A" });
      sub = await openFlyout(await openMenuReady("note-menu-copy-to"));
      await waitFor(() => expect(names(sub)).toEqual(["Make a copy", "Top level", "A", "B", "G", "H"]));
      const a = await openCascade(sub, "A");
      await waitFor(() => expect(names(a)).toEqual(["Copy here", "A1"]));
      expect(within(a).getByRole("menuitem", { name: "Copy here" })).not.toHaveAttribute("aria-disabled");
      cleanup();
      vi.unstubAllGlobals();
      mockWidePointer(true);

      stub(WIDE_SERVER);
      renderMenu({ ...MOVED, groupId: GG, group: { id: GG, name: "G" } });
      sub = await openFlyout(await openMenuReady("note-menu-copy-to"));
      await waitFor(() => expect(names(sub)).toEqual(["Make a copy", "GF", "My notes", "H"]));
      expect(haspopup(within(sub).getByRole("menuitem", { name: "My notes" }))).toBe(true);
    });

    it("with GET /api/folders hanging the first level has no SubTrigger (G is an ordinary item too); after release A and G become SubTriggers", async () => {
      const s = stub({ ...WIDE_SERVER, hold: new Set([URLS.folders]) });
      renderMenu();
      const sub = await openFlyout(await openMenuReady("note-menu-move-to"));
      await waitFor(() => expect(names(sub)).toEqual(["G", "H"]));
      expect(within(sub).getAllByRole("menuitem").filter(haspopup)).toEqual([]);
      await act(async () => s.release(URLS.folders, okJson({ folders: WIDE_SERVER.folders })));
      await waitFor(() => expect(names(sub)).toEqual(["A", "B", "G", "H"]));
      expect(within(sub).getAllByRole("menuitem").filter(haspopup).map(accessibleName)).toEqual(["A", "G"]);
      // Focus was on the ordinary item "G"; when it becomes a SubTrigger the component remounts: focus must not fall to body, it is handed back to this level.
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(sub.contains(document.activeElement)).toBe(true);
    });

    it("A is deleted (folders refetch) while A's submenu is open: the A trigger and its submenu both disappear, Move to... stays open, no throw", async () => {
      const s = stub(WIDE_SERVER);
      const qc = renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      const a = await openCascade(sub, "A");
      await waitFor(() => expect(names(a)).toEqual(["Move here", "A1"]));
      s.server.folders = [B, GF, GF1];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: ["folders"] });
      });
      await waitFor(() => expect(names(sub)).toEqual(["B", "G", "H"]));
      expect(screen.queryByRole("menu", { name: "A" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Move here" })).toBeNull();
      expect(subMenu()).toBe(sub);
      // Focus was on "Move here" in A's submenu and unmounts with it: it must not fall to body, it is handed back to the Move to... level.
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(sub.contains(document.activeElement)).toBe(true);
    });

    it("while in A > A1's submenu A1 is deleted: A1's submenu disappears and focus is handed back to A's submenu (not an outer level, not body)", async () => {
      // A also has a subfolder AX: after A1 is deleted A is still a SubTrigger and A's submenu stays open.
      const AX = folderDto({ id: "AX", name: "AX", parentId: "A" });
      const s = stub({ ...WIDE_SERVER, folders: [A, A1, A2, AX, B, GF, GF1] });
      const qc = renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      const a = await openCascade(sub, "A");
      const a1 = await openCascade(a, "A1");
      await waitFor(() => expect(within(a1).getByRole("menuitem", { name: "Move here" })).toHaveFocus());
      s.server.folders = [A, AX, B, GF, GF1];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: ["folders"] });
      });
      await waitFor(() => expect(names(a)).toEqual(["Move here", "AX"]));
      expect(screen.getByRole("menu", { name: "A" })).toBe(a);
      expect(screen.queryByRole("menu", { name: "A1" })).toBeNull();
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(a.contains(document.activeElement)).toBe(true);
    });

    it("A's submenu open while folders refetch without affecting A (B renamed): A's submenu stays open and focus does not move", async () => {
      const s = stub(WIDE_SERVER);
      const qc = renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      const a = await openCascade(sub, "A");
      const a1 = await within(a).findByRole("menuitem", { name: "A1" });
      a1.focus();
      s.server.folders = [A, A1, folderDto({ id: "B", name: "B2" }), GF, GF1];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: ["folders"] });
      });
      await waitFor(() => expect(names(sub)).toEqual(["A", "B2", "G", "H"]));
      expect(screen.getByRole("menu", { name: "A" })).toBe(a);
      expect(a1).toHaveFocus();
    });

    it("crossing the wide/narrow criterion while the menu is open closes the whole menu; reopening gives the first level of the new form (wide -> narrow, narrow -> wide)", async () => {
      const mq = mockWidePointer(true);
      stub(WIDE_SERVER);
      renderMenu();
      const sub = await openMoveSub(["A", "B", "G", "H"]);
      await openCascade(sub, "A");
      act(() => mq.setWide(false));
      await waitFor(() => expect(screen.queryAllByRole("menu")).toEqual([]));
      const narrowTrigger = await openMenuReady("note-menu-move-to");
      expect(narrowTrigger).toHaveAttribute("aria-expanded", "false");
      expect(narrowTrigger).not.toHaveAttribute("aria-haspopup");
      fireEvent.click(narrowTrigger);
      await waitFor(() => expect(names(screen.getByRole("group", { name: "Move to…" }))).toEqual(["A, open", "B", "G, open", "H"]));

      fireEvent.click(screen.getByRole("menuitem", { name: "A, open" }));
      await screen.findByRole("menuitem", { name: "Back" });
      act(() => mq.setWide(true));
      await waitFor(() => expect(screen.queryAllByRole("menu")).toEqual([]));
      const wideTrigger = await openMenuReady("note-menu-move-to");
      expect(haspopup(wideTrigger)).toBe(true);
      const again = await openFlyout(wideTrigger);
      await waitFor(() => expect(names(again)).toEqual(["A", "B", "G", "H"]));
    });

    it("zh: the SubTrigger's accessible name is the folder name alone (the narrow form on the same data adds an open-next-level suffix); the submenu's first item is the move-here text; the group submenu's first item is the root text", async () => {
      await i18n.changeLanguage("zh-TW");
      stub(WIDE_SERVER);
      renderMenu();
      fireEvent.pointerDown(screen.getByRole("button", { name: "更多" }), { button: 0 });
      const sub = await openFlyout(await screen.findByTestId("note-menu-move-to"));
      await waitFor(() => expect(names(sub)).toEqual(["A", "B", "G", "H"]));
      const a = await openCascade(sub, "A");
      await waitFor(() => expect(names(a)).toEqual(["移動到這裡", "A1"]));
      fireEvent.keyDown(within(a).getByRole("menuitem", { name: "移動到這裡" }), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu", { name: "A" })).toBeNull());
      const g = await openCascade(sub, "G");
      await waitFor(() => expect(names(g)).toEqual(["根目錄", "GF"]));
      cleanup();
      vi.unstubAllGlobals();
      mockWidePointer(false);

      stub(WIDE_SERVER);
      renderMenu();
      fireEvent.pointerDown(screen.getByRole("button", { name: "更多" }), { button: 0 });
      fireEvent.click(await screen.findByTestId("note-menu-move-to"));
      await waitFor(() => expect(names(screen.getByRole("group", { name: "移動到…" }))).toEqual(["A，開啟下一層", "B", "G，開啟下一層", "H"]));
    });

    it("a folder with a very long name: the SubTrigger's name sits in a span with a truncate class", async () => {
      const LONG = "L".repeat(80);
      stub({ groups: [G, H], folders: [folderDto({ id: "LONG", name: LONG }), folderDto({ id: "LC", name: "LC", parentId: "LONG" })] });
      renderMenu();
      const sub = await openMoveSub([LONG, "G", "H"]);
      const trigger = within(sub).getByRole("menuitem", { name: LONG });
      expect(haspopup(trigger)).toBe(true);
      const label = Array.from(trigger.querySelectorAll("span")).find((el) => el.textContent === LONG);
      expect(label).toHaveClass("truncate");
    });
  });
});

describe("isSameSpaceMove", () => {
  const place = (space: DestSpace): DestinationPick["target"] => ({ kind: "place", space, folder: null });
  const pick = (kind: "move" | "copy", target: DestinationPick["target"]): DestinationPick => ({ kind, target, groups: [], index: indexFolders([]) });
  const groupNote: NoteDto = { ...NOTE, groupId: GA };
  /** A note shared with me: the upper half of the move source is "Shared with me" (`noteDestSource`). */
  const sharedWithMe: NoteDto = { ...NOTE, ownerId: "u2", role: "editor", permissions: { ...EDITOR_PERMS } };

  it("a personal note moved to my notes and a shared note moved to shared: true", () => {
    expect(isSameSpaceMove(NOTE, pick("move", place({ kind: "personal" })))).toBe(true);
    expect(isSameSpaceMove(sharedWithMe, pick("move", place({ kind: "shared" })))).toBe(true);
  });
  it("a group note moved to its own group: true", () => {
    expect(isSameSpaceMove(groupNote, pick("move", place({ kind: "group", groupId: GA, name: "A" })))).toBe(true);
  });
  it("a personal note moved to a group, a group note moved to another group: false", () => {
    expect(isSameSpaceMove(NOTE, pick("move", place({ kind: "group", groupId: GA, name: "A" })))).toBe(false);
    expect(isSameSpaceMove(groupNote, pick("move", place({ kind: "group", groupId: GC, name: "C" })))).toBe(false);
  });
  it("copy and make a copy: false", () => {
    expect(isSameSpaceMove(NOTE, pick("copy", place({ kind: "personal" })))).toBe(false);
    expect(isSameSpaceMove(NOTE, pick("copy", { kind: "makeCopy" }))).toBe(false);
    expect(isSameSpaceMove(NOTE, pick("move", { kind: "makeCopy" }))).toBe(false);
  });
});

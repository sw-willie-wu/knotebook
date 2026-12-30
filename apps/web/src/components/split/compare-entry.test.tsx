import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from "react-router";
import * as Y from "yjs";
import type { NoteDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { takeTitleFocusAfterOpen } from "@/lib/note-navigation-context";
import type { CollabState } from "@/collab/connection";
import type { SplitPanelHost } from "@/lib/split-panel-host";
import { pressTrigger } from "@/test/menu-trigger";
import { ThemeProvider } from "@/theme";
import { ActiveNoteProvider } from "@/lib/active-note";
import { AppShellLayout } from "@/components/AppShellLayout";
import { OWNER_PERMS } from "@/test/fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { createLiveSource } from "@/test/comment-fixtures";

// The root's size, as the browser would measure it; the tests resize it to hide the second note.
const size = vi.hoisted(() => ({ width: 1440, height: 900, listeners: new Set<() => void>() }));
vi.mock("@/components/split/use-element-size", async () => {
  const React = await import("react");
  const subscribe = (listener: () => void) => {
    size.listeners.add(listener);
    return () => size.listeners.delete(listener);
  };
  return {
    useElementSize: () => {
      const snapshot = React.useSyncExternalStore(subscribe, () => `${size.width}x${size.height}`);
      const [width, height] = snapshot.split("x").map(Number);
      return { width, height };
    },
  };
});

const probe = vi.hoisted(() => ({
  undone: [] as string[],
  host: null as SplitPanelHost | null,
}));

// Stands in for the editor: shows what the view handed it and drives the two window-level shortcuts through the real hooks.
vi.mock("@/components/NoteEditor", async () => {
  const React = await import("react");
  const { useVersions } = await import("@/lib/versions-context");
  const { usePageUndoShortcut } = await import("@/collab/page-undo");
  const { useSplitPanelHost } = await import("@/lib/split-panel-host");
  function NoteEditorMock({
    noteId,
    headerSlot,
    previewSlot,
    pageUndoShortcut,
  }: {
    noteId: string;
    headerSlot?: React.ReactNode;
    previewSlot?: React.ReactNode;
    pageUndoShortcut?: boolean;
  }) {
    const versions = useVersions();
    const host = useSplitPanelHost();
    if (noteId.startsWith("aaaa")) probe.host = host;
    const editor = React.useMemo(
      () => ({
        isEditable: true,
        prosemirrorView: {},
        undo: () => (probe.undone.push(noteId), true),
        redo: () => true,
        focus: () => {},
      }),
      [noteId],
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a stand-in for the editor handle
    usePageUndoShortcut(editor as any, pageUndoShortcut === true);
    return (
      <div data-testid={`editor-${noteId.slice(0, 4)}`}>
        {headerSlot}
        <span data-testid={`dialog-${noteId.slice(0, 4)}`}>{versions.dialog?.kind ?? "none"}</span>
        <button type="button" onClick={() => versions.startPreview({ seq: 1, id: "0001aaaa-0000-4000-8000-000100010000", name: null })}>
          {`start preview ${noteId.slice(0, 4)}`}
        </button>
        {previewSlot !== undefined && <div data-testid={`preview-${noteId.slice(0, 4)}`}>{previewSlot}</div>}
        <div data-testid={`blank-${noteId.slice(0, 4)}`} />
      </div>
    );
  }
  return { NoteEditor: NoteEditorMock };
});

vi.mock("@/lib/use-container-width", () => ({ useContainerWidth: () => 600 }));

const collab = vi.hoisted(() => ({
  doc: undefined as unknown as Y.Doc,
  state: { phase: "connected", role: "owner" } as CollabState,
  provider: undefined as unknown as { on: (...a: never[]) => void; off: (...a: never[]) => void; synced: boolean },
}));
vi.mock("@/collab/useCollab", () => ({
  useCollab: ({ noteId }: { noteId: string | undefined }) => ({
    state: noteId === undefined ? { phase: "connecting" } : collab.state,
    doc: noteId === undefined ? null : collab.doc,
    provider: noteId === undefined ? null : collab.provider,
    synced: noteId !== undefined,
    syncedFor: noteId ?? null,
  }),
}));
vi.mock("@/collab/link-sync", () => ({
  createLinkSync: () => ({ start: () => {}, stop: () => {}, onSynced: () => {}, onCollabState: () => {} }),
}));

const { default: NotePage } = await import("@/pages/NotePage");

const USER: UserDto = {
  id: "u-alice",
  email: "alice@example.com",
  handle: "alice",
  displayName: "Alice",
  isAdmin: false,
  mustChangePassword: false,
  hasPassword: true,
  autoVersions: true,
  noteHeaderButtons: ["favorite", "width"],
  avatar: null,
};

function makeNote(id: string, slug: string, title: string): NoteDto {
  return {
    id,
    title,
    ownerId: "u-alice",
    role: "owner",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    slug,
    slugIsCustom: true,
    prevSlug: null,
    ownerHandle: "alice",
    lastEdited: null,
    group: null,
    groupId: null,
    folderId: null,
    permissions: OWNER_PERMS,
  };
}

const NOTE_A = makeNote("aaaaaaaa-1111-4111-8111-111111111111", "note-a", "Note A");
const NOTE_B = makeNote("bbbbbbbb-2222-4222-8222-222222222222", "note-b", "Note B");
const NOTE_C = makeNote("cccccccc-3333-4333-8333-333333333333", "note-c", "Note C");
const NOTES = [NOTE_A, NOTE_B, NOTE_C];
// Listed in the sidebar, but its own GET finds nothing: deleted after the list loaded.
const NOTE_GONE = makeNote("dddddddd-4444-4444-8444-444444444444", "note-gone", "Note Gone");
let listed: NoteDto[] = NOTES;

const json = (body: unknown, status = 200) =>
  Promise.resolve(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? "GET").toUpperCase() !== "GET") return json(null, 204);
      if (url === "/api/auth/me") return json(USER);
      if (url === "/api/auth/config") return json({ providers: [], registration: { enabled: true, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true });
      if (url === "/api/groups" || url === "/api/favorites") return json([]);
      if (url === "/api/notes") return json(listed);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      const byPath = /^\/api\/notes\/by-path\/alice\/([^/?]+)$/.exec(url);
      if (byPath) {
        const note = NOTES.find((candidate) => candidate.slug === decodeURIComponent(byPath[1]!));
        if (note) return json(note);
      }
      const rest = url.startsWith("/api/notes/") ? url.slice("/api/notes/".length) : null;
      if (rest !== null && !rest.includes("/")) {
        const ref = decodeURIComponent(rest);
        const note = NOTES.find((candidate) => candidate.id === ref || candidate.slug === ref);
        if (note) return json(note);
      }
      return json({ error: { code: "not_found", message: "Not found" } }, 404);
    }),
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="where">{`${useNavigationType()} ${location.pathname}${location.search}`}</output>;
}

function renderShell(entry: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ActiveNoteProvider>
            <LocationProbe />
            <Routes>
              <Route element={<AppShellLayout />}>
                <Route path="/notes/:ref" element={<NotePage />} />
                <Route path="/n/:handle/:slug" element={<NotePage />} />
              </Route>
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

const where = () => screen.getByTestId("where").textContent;
const region = (name: string) => screen.getByRole("region", { name });
const titleOf = (container: HTMLElement) => within(container).getByLabelText("Note title");
const firstLoaded = () => waitFor(() => expect(titleOf(screen.getByTestId("editor-aaaa"))).toHaveValue("Note A"));
const secondShows = (title: string) => waitFor(() => expect(titleOf(region("Second note"))).toHaveValue(title));

const ctrlS = () => {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
  });
};

async function openHeaderMenu(container: HTMLElement): Promise<HTMLElement> {
  pressTrigger(within(container).getByRole("button", { name: "More" }));
  return screen.findByRole("menu");
}

async function openRowMenu(scope: HTMLElement, title: string): Promise<HTMLElement> {
  pressTrigger(await within(scope).findByRole("button", { name: `Note actions for ${title}` }));
  return screen.findByRole("menu");
}

describe("opening the compare view from the menus", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    collab.doc = new Y.Doc();
    collab.state = { phase: "connected", role: "owner" };
    collab.provider = Object.assign(createLiveSource(), { synced: true });
    probe.undone = [];
    probe.host = null;
    size.width = 1440;
    size.height = 900;
    listed = NOTES;
    stubFetch();
  });
  afterEach(() => {
    collab.doc.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    takeTitleFocusAfterOpen("");
  });

  it("from the canonical path, the picker opens the second note beside the first with its title focused", async () => {
    stubLayoutTier("docked");
    renderShell(`/n/alice/${NOTE_A.slug}`);
    await firstLoaded();
    const menu = await openHeaderMenu(screen.getByTestId("editor-aaaa"));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Compare side by side…" }));
    const picker = await screen.findByRole("dialog", { name: "Compare with…" });
    expect(within(picker).queryByRole("button", { name: /Note A/ })).toBeNull();
    fireEvent.click(await within(picker).findByRole("button", { name: /Note B/ }));
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/${NOTE_A.slug}?pane=${NOTE_B.id}`));
    await secondShows("Note B");
    await waitFor(() => expect(titleOf(region("Second note"))).toHaveFocus());
    expect(titleOf(region("First note"))).toHaveValue("Note A");
  });

  it("with no room for two notes, the chosen note waits hidden and the first note's title takes the focus", async () => {
    stubLayoutTier("docked");
    size.width = 700;
    size.height = 400;
    // jsdom has no stylesheet: an input under `hidden` (`display: none`) refuses focus, as a browser's would.
    const focus = HTMLInputElement.prototype.focus;
    vi.spyOn(HTMLInputElement.prototype, "focus").mockImplementation(function (this: HTMLInputElement, options?: FocusOptions) {
      if (this.closest(".hidden") === null) focus.call(this, options);
    });
    renderShell(`/notes/${NOTE_A.slug}`);
    await firstLoaded();
    const row = await openRowMenu(screen.getByRole("tabpanel"), "Note C");
    fireEvent.click(within(row).getByRole("menuitem", { name: "Open alongside" }));
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/${NOTE_A.slug}?pane=${NOTE_C.id}`));
    await waitFor(() => expect(titleOf(screen.getByTestId("editor-cccc"))).toHaveValue("Note C"));
    await waitFor(() => expect(titleOf(screen.getByTestId("editor-aaaa"))).toHaveFocus());
  });

  it("when the chosen note can't be opened, the view drops it, the first note's title takes the focus and nothing waits for it", async () => {
    stubLayoutTier("docked");
    listed = [...NOTES, NOTE_GONE];
    renderShell(`/notes/${NOTE_A.slug}`);
    await firstLoaded();
    const row = await openRowMenu(screen.getByRole("tabpanel"), "Note Gone");
    fireEvent.click(within(row).getByRole("menuitem", { name: "Open alongside" }));
    await waitFor(() => expect(where()).toBe(`REPLACE /n/alice/${NOTE_A.slug}`));
    await waitFor(() => expect(titleOf(screen.getByTestId("editor-aaaa"))).toHaveFocus());
    expect(takeTitleFocusAfterOpen(NOTE_GONE.id)).toBe(false);
  });

  it("the first note's ⋮ picks the second note: it opens beside the first with its title focused, and its own ⋮ has no such item", async () => {
    stubLayoutTier("docked");
    renderShell(`/notes/${NOTE_A.slug}`);
    await firstLoaded();
    const menu = await openHeaderMenu(screen.getByTestId("editor-aaaa"));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Compare side by side…" }));
    const picker = await screen.findByRole("dialog", { name: "Compare with…" });
    await within(picker).findByRole("button", { name: /Note B/ });
    expect(within(picker).queryByRole("button", { name: /Note A/ })).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: /Note B/ }));

    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/${NOTE_A.slug}?pane=${NOTE_B.id}`));
    await secondShows("Note B");
    await waitFor(() => expect(titleOf(region("Second note"))).toHaveFocus());
    // The focus landed after the compare view started listening: the shortcuts follow it to the second note.
    ctrlS();
    await waitFor(() => expect(screen.getByTestId("dialog-bbbb").textContent).toBe("save"));
    expect(screen.getByTestId("dialog-aaaa").textContent).toBe("none");

    const secondMenu = await openHeaderMenu(region("Second note"));
    expect(within(secondMenu).getByRole("menuitem", { name: "Present" })).toBeInTheDocument();
    expect(within(secondMenu).queryByRole("menuitem", { name: "Compare side by side…" })).toBeNull();
  });

  it("while comparing, the picker offers neither open note and replaces the second one", async () => {
    stubLayoutTier("docked");
    renderShell(`/notes/${NOTE_A.slug}?pane=${NOTE_B.id}`);
    await secondShows("Note B");
    await waitFor(() => expect(titleOf(region("First note"))).toHaveValue("Note A"));
    const menu = await openHeaderMenu(region("First note"));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Compare side by side…" }));
    const picker = await screen.findByRole("dialog", { name: "Compare with…" });
    await within(picker).findByRole("button", { name: /Note C/ });
    expect(within(picker).queryByRole("button", { name: /Note A/ })).toBeNull();
    expect(within(picker).queryByRole("button", { name: /Note B/ })).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: /Note C/ }));
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/${NOTE_A.slug}?pane=${NOTE_C.id}`));
    await secondShows("Note C");
    await waitFor(() => expect(titleOf(region("Second note"))).toHaveFocus());
    expect(titleOf(region("First note"))).toHaveValue("Note A");
  });

  it("a sidebar row's Open alongside opens that note second, with its title focused; the open notes' rows have no such item", async () => {
    stubLayoutTier("docked");
    renderShell(`/notes/${NOTE_A.slug}`);
    await firstLoaded();
    const sidebar = screen.getByRole("tabpanel");
    const rowA = await openRowMenu(sidebar, "Note A");
    expect(within(rowA).queryByRole("menuitem", { name: "Open alongside" })).toBeNull();
    fireEvent.keyDown(rowA, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    const rowC = await openRowMenu(sidebar, "Note C");
    fireEvent.click(within(rowC).getByRole("menuitem", { name: "Open alongside" }));
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/${NOTE_A.slug}?pane=${NOTE_C.id}`));
    await secondShows("Note C");
    await waitFor(() => expect(titleOf(region("Second note"))).toHaveFocus());

    const rowAgain = await openRowMenu(sidebar, "Note C");
    expect(within(rowAgain).queryByRole("menuitem", { name: "Open alongside" })).toBeNull();
  });

  it("at 1024 px, Open alongside from the drawer closes the drawer and opens the second note", async () => {
    stubLayoutTier("overlay");
    size.width = 1024;
    size.height = 768;
    renderShell(`/notes/${NOTE_A.slug}`);
    await firstLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Open sidebar" }));
    const drawer = await screen.findByRole("dialog", { name: "Navigation" });
    const row = await openRowMenu(drawer, "Note B");
    fireEvent.click(within(row).getByRole("menuitem", { name: "Open alongside" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/${NOTE_A.slug}?pane=${NOTE_B.id}`));
    await secondShows("Note B");
  });
});

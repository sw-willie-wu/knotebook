import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from "react-router";
import * as Y from "yjs";
import type { ReactNode } from "react";
import { EMPTY_YDOC_UPDATE_B64, type NoteDto, type TrashPreviewDto, type UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { CollabState } from "@/collab/connection";
import { ThemeProvider } from "@/theme";
import { ActiveNoteProvider } from "@/lib/active-note";
import { AppShellLayout } from "@/components/AppShellLayout";
import { SidebarNoteMenu } from "@/components/NoteMenu";
import * as toastModule from "@/components/ui/toast";
import { OWNER_PERMS } from "@/test/fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { trashItem } from "@/test/trash-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { createLiveSource } from "@/test/comment-fixtures";
import { installFakeFullscreen, type FakeFullscreen } from "@/test/fake-fullscreen";

const editors = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock("@/components/NoteEditor", async () => {
  const React = await import("react");
  function NoteEditorMock({ headerSlot, noteId }: { headerSlot?: ReactNode; noteId: string }) {
    React.useEffect(() => {
      editors.opened.push(noteId);
    }, [noteId]);
    return <div data-testid="note-editor">{headerSlot}</div>;
  }
  return { NoteEditor: NoteEditorMock };
});

vi.mock("@/lib/use-container-width", () => ({ useContainerWidth: () => 600 }));
// Room for two notes side by side; jsdom measures every element as 0.
vi.mock("@/components/split/use-element-size", () => ({ useElementSize: () => ({ width: 1440, height: 900 }) }));

const CONNECTED: CollabState = { phase: "connected", role: "owner" };

// Per note, and like the real hook: the state is read in an effect after the id changes, so the render that brings a new id
// still carries the previous note's state.
const collab = vi.hoisted(() => ({
  states: new Map<string, CollabState>(),
  listeners: new Set<() => void>(),
  connected: [] as string[],
  doc: undefined as unknown as Y.Doc,
  provider: undefined as unknown as { on: (...a: never[]) => void; off: (...a: never[]) => void; synced: boolean },
}));
vi.mock("@/collab/useCollab", async () => {
  const React = await import("react");
  return {
    useCollab: ({ noteId }: { noteId: string | undefined }) => {
      const [state, setState] = React.useState<CollabState>({ phase: "connecting" });
      React.useEffect(() => {
        if (!noteId) return;
        collab.connected.push(noteId);
        const read = () => setState(collab.states.get(noteId) ?? CONNECTED);
        collab.listeners.add(read);
        read();
        return () => {
          collab.listeners.delete(read);
        };
      }, [noteId]);
      return {
        state,
        doc: noteId === undefined ? null : collab.doc,
        provider: noteId === undefined ? null : collab.provider,
        synced: noteId !== undefined,
        syncedFor: noteId ?? null,
      };
    },
  };
});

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
const MISSING = "dddddddd-4444-4444-8444-444444444444";

const json = (body: unknown, status = 200) =>
  Promise.resolve(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

/** Notes in `live` are served; DELETE takes a note out of it. */
function stubServer(live: Set<NoteDto>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const rest = url.startsWith("/api/notes/") ? decodeURIComponent(url.slice("/api/notes/".length)) : null;
      if (method === "DELETE" && rest !== null) {
        for (const note of live) if (note.id === rest) live.delete(note);
        return json(null, 204);
      }
      if (method !== "GET") return json(null, 204);
      if (url === "/api/auth/me") return json(USER);
      if (url === "/api/auth/config") return json({ providers: [], registration: { enabled: true, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true });
      if (url === "/api/groups" || url === "/api/favorites" || url === "/api/notes") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      if (rest !== null && !rest.includes("/")) {
        const note = [...live].find((candidate) => candidate.id === rest || candidate.slug === rest);
        if (note) return json(note);
      }
      return json({ error: { code: "not_found", message: "Not found" } }, 404);
    }),
  );
}

function NavHandle() {
  const location = useLocation();
  const type = useNavigationType();
  return (
    <span data-testid="url" data-type={type}>
      {`${location.pathname}${location.search}`}
    </span>
  );
}

/** The sidebar row's ⋮ of note B; it reads the open views from the shell, as a row does. */
function SidebarRowB() {
  return <SidebarNoteMenu note={NOTE_B} />;
}

function renderAt(entry: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (
    <>
      <NotePage />
      <SidebarRowB />
    </>
  );
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ActiveNoteProvider>
            <NavHandle />
            <Routes>
              <Route element={<AppShellLayout />}>
                <Route path="/notes/:ref" element={page} />
                <Route path="/n/:handle/:slug" element={page} />
                <Route path="/" element={<div>home landing</div>} />
              </Route>
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

function setCollab(noteId: string, state: CollabState) {
  act(() => {
    collab.states.set(noteId, state);
    for (const listener of [...collab.listeners]) listener();
  });
}

const region = (name: string) => screen.getByRole("region", { name });
const url = () => screen.getByTestId("url");
const titles = () => screen.getAllByLabelText("Note title").map((input) => (input as HTMLInputElement).value);
const bothLoaded = () =>
  waitFor(() => {
    expect(within(region("First note")).getByLabelText("Note title")).toHaveValue("Note A");
    expect(within(region("Second note")).getByLabelText("Note title")).toHaveValue("Note B");
  });

async function choose(trigger: HTMLElement, item: string) {
  fireEvent.pointerDown(trigger, { button: 0 });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

// Up to four waits in a row per test, each allowed 10 s (test/setup.ts): the default 30 s would time out a slow run instead of
// failing on the wait that was slow.
describe("the compare view's exits", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    // The compare view's lazy chunk, so its cold import isn't timed inside the first test.
    await import("@/components/split/SplitCompare");
  });
  let toastSpy: MockInstance<typeof toastModule.toast>;
  const toasted = (title: string) => toastSpy.mock.calls.filter(([options]) => options.title === title).length;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    stubLayoutTier("docked");
    collab.doc = new Y.Doc();
    collab.provider = Object.assign(createLiveSource(), { synced: true });
    collab.states.clear();
    collab.listeners.clear();
    collab.connected = [];
    editors.opened = [];
    toastSpy = vi.spyOn(toastModule, "toast");
  });
  afterEach(() => {
    // Unmount before the stubs and the shared doc go, or the mounted tree briefly runs against the real fetch and a destroyed doc.
    cleanup();
    collab.doc.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("the second note's access revoked: one access-revoked toast, its id dropped with replace, the first note untouched", async () => {
    stubServer(new Set([NOTE_A, NOTE_B]));
    renderAt(`/notes/note-a?pane=${NOTE_B.id}`);
    await bothLoaded();

    setCollab(NOTE_B.id, { phase: "kicked" });
    await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/note-a$/));
    expect(url()).toHaveAttribute("data-type", "REPLACE");
    expect(titles()).toEqual(["Note A"]);
    expect(toasted("You no longer have access to this note.")).toBe(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("home landing")).toBeNull();
  });

  it("the second note deleted while open (its note request now 404s): one deleted toast, its id dropped", async () => {
    const live = new Set([NOTE_A, NOTE_B]);
    stubServer(live);
    const queryClient = renderAt(`/notes/note-a?pane=${NOTE_B.id}`);
    await bothLoaded();

    live.delete(NOTE_B);
    await act(() => queryClient.invalidateQueries({ queryKey: ["note", NOTE_B.id] }));
    await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/note-a$/));
    expect(url()).toHaveAttribute("data-type", "REPLACE");
    expect(titles()).toEqual(["Note A"]);
    expect(toasted("This note has been deleted.")).toBe(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("a second id that doesn't open: one invalid-link toast, its id dropped, and no editor or connection for it at any point", async () => {
    stubServer(new Set([NOTE_A]));
    renderAt(`/notes/note-a?pane=${MISSING}`);
    await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/note-a$/));
    expect(url()).toHaveAttribute("data-type", "REPLACE");
    expect(toasted("This link is invalid or the note doesn't exist.")).toBe(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(titles()).toEqual(["Note A"]));
    expect(editors.opened).not.toContain(MISSING);
    expect(collab.connected).not.toContain(MISSING);
  });

  it("the first note deleted while comparing: one deleted toast, the second note becomes the single note by replace, and its own exits still work", async () => {
    stubServer(new Set([NOTE_A, NOTE_B]));
    renderAt(`/notes/note-a?pane=${NOTE_B.id}`);
    await bothLoaded();

    setCollab(NOTE_A.id, { phase: "deleted" });
    await waitFor(() => {
      expect(url()).toHaveTextContent(/^\/n\/alice\/note-b$/);
      expect(titles()).toEqual(["Note B"]);
    });
    expect(url()).toHaveAttribute("data-type", "REPLACE");
    expect(screen.queryByRole("region", { name: "Second note" })).toBeNull();
    expect(toasted("This note has been deleted.")).toBe(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);

    setCollab(NOTE_B.id, { phase: "kicked" });
    expect(await screen.findByText("home landing")).toBeInTheDocument();
    expect(toasted("You no longer have access to this note.")).toBe(1);
  });

  it("the first note deleted while the second is still opening: home, one toast", async () => {
    stubServer(new Set([NOTE_A]));
    const served = vi.mocked(fetch).getMockImplementation()!;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input) === `/api/notes/${MISSING}`) await held;
      return served(input, init);
    });
    renderAt(`/notes/note-a?pane=${MISSING}`);
    await waitFor(() => expect(within(region("First note")).getByLabelText("Note title")).toHaveValue("Note A"));
    setCollab(NOTE_A.id, { phase: "deleted" });
    expect(await screen.findByText("home landing")).toBeInTheDocument();
    release();
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("deleting the second note from its own ⋮ drops its id and keeps the first note open", async () => {
    stubServer(new Set([NOTE_A, NOTE_B]));
    renderAt(`/notes/note-a?pane=${NOTE_B.id}`);
    await bothLoaded();

    await choose(within(region("Second note")).getByRole("button", { name: "More" }), "Delete");
    await waitFor(() => {
      expect(url()).toHaveTextContent(/^\/n\/alice\/note-a$/);
      expect(titles()).toEqual(["Note A"]);
    });
    expect(url()).toHaveAttribute("data-type", "REPLACE");
    expect(toasted("Moved to the trash")).toBe(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("deleting the second note from its sidebar row's ⋮ drops its id and keeps the first note open", async () => {
    stubServer(new Set([NOTE_A, NOTE_B]));
    renderAt(`/notes/note-a?pane=${NOTE_B.id}`);
    await bothLoaded();

    await choose(screen.getByRole("button", { name: "Note actions for Note B" }), "Delete");
    await waitFor(() => {
      expect(url()).toHaveTextContent(/^\/n\/alice\/note-a$/);
      expect(titles()).toEqual(["Note A"]);
    });
    expect(toasted("Moved to the trash")).toBe(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  describe("the first note's address failing to open while comparing", () => {
    /** The first note's by-path resolve, held until the second note has opened, then answered with `reply`. */
    function holdResolve(reply: () => Promise<Response>) {
      const served = vi.mocked(fetch).getMockImplementation()!;
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (String(input).startsWith("/api/notes/by-path/alice/gone")) {
          await held;
          return reply();
        }
        return served(input, init);
      });
      return release;
    }
    const secondOpened = () =>
      waitFor(() => expect(within(region("Second note")).getByLabelText("Note title")).toHaveValue("Note B"));

    it("an invalid link hands the page to the second note, with one invalid-link toast", async () => {
      stubServer(new Set([NOTE_A, NOTE_B]));
      const release = holdResolve(() => json({ error: { code: "not_found", message: "Not found" } }, 404));
      renderAt(`/n/alice/gone?pane=${NOTE_B.id}`);
      await secondOpened();

      release();
      await waitFor(() => {
        expect(url()).toHaveTextContent(/^\/n\/alice\/note-b$/);
        expect(titles()).toEqual(["Note B"]);
      });
      expect(toasted("This link is invalid or the note doesn't exist.")).toBe(1);
      expect(toastSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("home landing")).toBeNull();
    });

    it("a note in the trash purged from its card hands the page to the second note", async () => {
      const TRASHED = "eeeeeeee-5555-4555-8555-555555555555";
      const preview: TrashPreviewDto = { ...trashItem({ id: TRASHED, title: "Gone Note" }, { deletedDaysAgo: 1 }), ydoc: EMPTY_YDOC_UPDATE_B64 };
      stubServer(new Set([NOTE_A, NOTE_B]));
      const release = holdResolve(() => json({ error: { code: "in_trash", message: "In trash" }, noteId: TRASHED }, 404));
      const served = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (String(input) === `/api/trash/${TRASHED}`) return json(preview);
        if (String(input) === "/api/trash/purge") return json({ purged: [TRASHED], skipped: [] });
        return served(input, init);
      });
      renderAt(`/n/alice/gone?pane=${NOTE_B.id}`);
      await secondOpened();
      release();

      fireEvent.click(await screen.findByRole("button", { name: "Delete permanently" }));
      const dialog = await screen.findByRole("dialog", { name: "Permanently delete 1 note?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete permanently" }));
      await waitFor(() => {
        expect(url()).toHaveTextContent(/^\/n\/alice\/note-b$/);
        expect(titles()).toEqual(["Note B"]);
      });
      expect(screen.queryByText("home landing")).toBeNull();
    });
  });

  describe("presenting", () => {
    let fake: FakeFullscreen | null = null;
    beforeEach(() => {
      fake = installFakeFullscreen();
    });
    afterEach(async () => {
      await fake?.uninstall();
      fake = null;
    });

    it("Present in the second note's ⋮ presents that note as the single note", async () => {
      stubServer(new Set([NOTE_A, NOTE_B]));
      renderAt(`/notes/note-a?pane=${NOTE_B.id}`);
      await bothLoaded();

      await choose(within(region("Second note")).getByRole("button", { name: "More" }), "Present");
      await waitFor(() => expect(url()).toHaveTextContent(/^\/n\/alice\/note-b\?present$/));
      expect(url()).toHaveAttribute("data-type", "PUSH");
    });
  });
});

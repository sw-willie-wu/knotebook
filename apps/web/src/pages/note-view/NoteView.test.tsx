import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import * as Y from "yjs";
import type { ReactNode } from "react";
import type { NoteDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { CollabState } from "@/collab/connection";
import { ThemeProvider } from "@/theme";
import { ActiveNoteProvider } from "@/lib/active-note";
import { AppShellLayout } from "@/components/AppShellLayout";
import * as toastModule from "@/components/ui/toast";
import { OWNER_PERMS, VIEWER_PERMS } from "@/test/fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { createLiveSource } from "@/test/comment-fixtures";

vi.mock("@/components/NoteEditor", async () => {
  const { useComments } = await import("@/lib/comments-context");
  function NoteEditorMock({ headerSlot, tourEditor = true }: { headerSlot?: ReactNode; tourEditor?: boolean }) {
    const comments = useComments();
    return (
      <div data-testid="note-editor" data-tour-editor={String(tourEditor)}>
        {headerSlot}
        <span data-testid="comments">{JSON.stringify({ noteId: comments.noteId, mode: comments.mode })}</span>
        <button type="button" onClick={() => comments.open()}>
          mock-open-comments
        </button>
      </div>
    );
  }
  return { NoteEditor: NoteEditorMock };
});

vi.mock("@/lib/use-container-width", () => ({ useContainerWidth: () => 600 }));
// Room for two notes side by side; jsdom measures every element as 0.
vi.mock("@/components/split/use-element-size", () => ({ useElementSize: () => ({ width: 1440, height: 900 }) }));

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

const linkSync = vi.hoisted(() => ({ created: [] as string[], started: [] as string[] }));
vi.mock("@/collab/link-sync", () => ({
  createLinkSync: ({ noteId }: { noteId: string }) => {
    linkSync.created.push(noteId);
    return {
      start: () => linkSync.started.push(noteId),
      stop: () => {},
      onSynced: () => {},
      onCollabState: () => {},
    };
  },
}));

// Counts mounts of the real view: the route layer must keep one instance across note changes.
const views = vi.hoisted(() => ({ mounts: 0 }));
vi.mock("./NoteView", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./NoteView")>();
  const React = await import("react");
  function CountingNoteView(props: React.ComponentProps<typeof mod.NoteView>) {
    React.useEffect(() => {
      views.mounts += 1;
    }, []);
    return <mod.NoteView {...props} />;
  }
  return { ...mod, NoteView: CountingNoteView };
});

const { default: NotePage } = await import("@/pages/NotePage");
const { NoteView } = await import("./NoteView");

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
const VIEWER_NOTE: NoteDto = { ...NOTE_A, role: "viewer", ownerId: "u-bob", ownerHandle: "bob", permissions: VIEWER_PERMS };

const json = (body: unknown, status = 200) =>
  Promise.resolve(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

/** Resolving `/api/notes/note-b` waits for `releaseB()`, so the route layer's transition (note id undefined) can be observed. */
function stubFetch(notes: readonly NoteDto[], aliases: Readonly<Record<string, NoteDto>> = {}) {
  let releaseB: () => void = () => {};
  const bGate = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") return json(null, 204);
      if (url === "/api/auth/me") return json(USER);
      if (url === "/api/auth/config") return json({ providers: [], registration: { enabled: true, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true });
      if (url === "/api/groups" || url === "/api/favorites" || url === "/api/notes") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      const rest = url.startsWith("/api/notes/") ? url.slice("/api/notes/".length) : null;
      if (rest !== null && !rest.includes("/")) {
        const ref = decodeURIComponent(rest);
        if (ref === NOTE_B.slug) await bGate;
        const note = aliases[ref] ?? notes.find((candidate) => candidate.id === ref || candidate.slug === ref);
        if (note) return json(note);
      }
      return json({ error: { code: "not_found", message: "Not found" } }, 404);
    }),
  );
  return { releaseB };
}

const nav: { go: (to: string) => void } = { go: () => {} };
function NavHandle() {
  const navigate = useNavigate();
  const location = useLocation();
  nav.go = (to) => void navigate(to);
  return (
    <>
      <span data-testid="router-path">{location.pathname}</span>
      <span data-testid="router-search">{location.search}</span>
    </>
  );
}

function renderNotePage(entry: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ActiveNoteProvider>
            <NavHandle />
            <Routes>
              <Route element={<AppShellLayout />}>
                <Route path="/notes/:ref" element={<NotePage />} />
                <Route path="/n/:handle/:slug" element={<NotePage />} />
                <Route path="/" element={<div>home landing</div>} />
              </Route>
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

type ViewProps = Parameters<typeof NoteView>[0];
const noop = () => {};
function viewProps(overrides: Partial<ViewProps>): ViewProps {
  return {
    noteId: undefined,
    side: "first",
    resolveError: null,
    paramsKey: "ref:x",
    resolveRef: undefined,
    presenting: false,
    isNavigatingAway: () => false,
    requests: {
      openEdits: false,
      openReferences: false,
      openChat: null,
      comment: null,
      consumeOpenEdits: noop,
      consumeOpenReferences: noop,
      consumeOpenChat: noop,
      consumeComment: noop,
    },
    leavingRef: { current: false },
    focusTitleAfterRestoreRef: { current: null },
    ...overrides,
  };
}

function renderView(props: ViewProps, seed: readonly NoteDto[] = []) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const note of seed) queryClient.setQueryData(["note", note.id], note);
  const tree = (p: ViewProps) => (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={["/view"]}>
          <ActiveNoteProvider>
            <Routes>
              <Route element={<AppShellLayout />}>
                <Route path="/view" element={<NoteView {...p} />} />
              </Route>
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>
  );
  const result = render(tree(props));
  return { rerender: (next: ViewProps) => result.rerender(tree(next)) };
}

const commentsProbe = () => JSON.parse(screen.getByTestId("comments").textContent!) as { noteId: string | null; mode: string | null };

describe("NoteView", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    collab.doc = new Y.Doc();
    collab.state = { phase: "connected", role: "owner" };
    collab.provider = Object.assign(createLiveSource(), { synced: true });
    views.mounts = 0;
    linkSync.created = [];
    linkSync.started = [];
  });
  afterEach(() => {
    collab.doc.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("changing from note A to note B with the comments panel open keeps the panel open for B, and the view is mounted once throughout", async () => {
    stubLayoutTier("docked");
    const { releaseB } = stubFetch([NOTE_A, NOTE_B]);
    renderNotePage(`/notes/${NOTE_A.slug}`);
    fireEvent.click(await screen.findByRole("button", { name: "mock-open-comments" }));
    expect(commentsProbe()).toEqual({ noteId: NOTE_A.id, mode: "panel" });

    act(() => nav.go(`/notes/${NOTE_B.slug}`));
    await waitFor(() => expect(screen.queryByTestId("note-editor")).toBeNull());
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(views.mounts).toBe(1);

    await act(async () => releaseB());
    await waitFor(() => expect(commentsProbe()).toEqual({ noteId: NOTE_B.id, mode: "panel" }));
    expect(screen.getByLabelText("Note title")).toHaveValue("Note B");
    expect(views.mounts).toBe(1);
  });

  it("resolving another address of the open note does not request the note again", async () => {
    stubLayoutTier("docked");
    stubFetch([NOTE_A, NOTE_B], { "note-a-alias": NOTE_A });
    renderNotePage(`/notes/${NOTE_A.slug}`);
    await screen.findByTestId("note-editor");
    await waitFor(() => expect(screen.getByTestId("router-path")).toHaveTextContent(`/n/alice/${NOTE_A.slug}`));
    const residentGets = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === `/api/notes/${NOTE_A.id}`).length;
    await waitFor(() => expect(residentGets()).toBe(1));

    act(() => nav.go("/notes/note-a-alias"));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === "/api/notes/note-a-alias")).toBe(true));
    await waitFor(() => expect(screen.getByTestId("router-path")).toHaveTextContent(`/n/alice/${NOTE_A.slug}`));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByLabelText("Note title")).toHaveValue("Note A");
    expect(residentGets()).toBe(1);
    expect(views.mounts).toBe(1);
  });

  it("without a note id it renders the loading card, the route's body when given, or the resolve error; it stays mounted when the id arrives", async () => {
    stubLayoutTier("docked");
    stubFetch([NOTE_A]);
    const { rerender } = renderView(viewProps({}), [NOTE_A]);
    expect(await screen.findByText("Loading…")).toBeInTheDocument();

    rerender(viewProps({ routeBody: <p>route body</p> }));
    expect(screen.getByText("route body")).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).toBeNull();

    rerender(viewProps({ resolveError: new Error("boom") }));
    expect(screen.getByRole("alert")).toHaveTextContent("An unexpected error occurred.");

    rerender(viewProps({ noteId: NOTE_A.id }));
    expect(await screen.findByTestId("note-editor")).toBeInTheDocument();
    expect(views.mounts).toBe(1);
  });

  it("link sync is created for the open note but started only with edit rights", async () => {
    stubLayoutTier("docked");
    stubFetch([NOTE_A]);
    renderView(viewProps({ noteId: NOTE_A.id }), [NOTE_A]);
    await screen.findByTestId("note-editor");
    expect(linkSync.created).toEqual([NOTE_A.id]);
    expect(linkSync.started).toEqual([NOTE_A.id]);
  });

  it("a viewer's link sync is created but never started", async () => {
    stubLayoutTier("docked");
    collab.state = { phase: "connected", role: "viewer" };
    stubFetch([VIEWER_NOTE]);
    renderView(viewProps({ noteId: VIEWER_NOTE.id }), [VIEWER_NOTE]);
    await screen.findByTestId("note-editor");
    expect(linkSync.created).toEqual([VIEWER_NOTE.id]);
    expect(linkSync.started).toEqual([]);
  });

  it("the collab `deleted` terminal state leaves for the home page with one toast", async () => {
    stubLayoutTier("docked");
    stubFetch([NOTE_A]);
    const toastSpy = vi.spyOn(toastModule, "toast");
    renderNotePage(`/notes/${NOTE_A.slug}`);
    await screen.findByTestId("note-editor");

    collab.state = { phase: "deleted" };
    act(() => nav.go(`/n/alice/${NOTE_A.slug}?x=1`));
    expect(await screen.findByText("home landing")).toBeInTheDocument();
    expect(toastSpy.mock.calls.filter(([options]) => options.title === "This note has been deleted.")).toHaveLength(1);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  describe("as the second note of the compare view", () => {
    const region = (name: string) => screen.getByRole("region", { name });
    const bothLoaded = () =>
      waitFor(() => {
        expect(within(region("First note")).getByLabelText("Note title")).toHaveValue("Note A");
        expect(within(region("Second note")).getByLabelText("Note title")).toHaveValue("Note B");
      });

    it("both views mount with ✕ in their headers; only the first has the sidebar button and drives the feature tour", async () => {
      stubLayoutTier("docked");
      stubFetch([NOTE_A, NOTE_B]);
      renderNotePage(`/notes/${NOTE_A.slug}?pane=${NOTE_B.id}`);
      await bothLoaded();
      expect(within(region("First note")).getByRole("button", { name: "Close this note" })).toBeInTheDocument();
      expect(within(region("Second note")).getByRole("button", { name: "Close this note" })).toBeInTheDocument();
      expect(within(region("First note")).getByRole("button", { name: "Open sidebar" })).toBeInTheDocument();
      expect(within(region("Second note")).queryByRole("button", { name: "Open sidebar" })).toBeNull();
      expect(within(region("First note")).getByTestId("note-editor")).toHaveAttribute("data-tour-editor", "true");
      expect(within(region("Second note")).getByTestId("note-editor")).toHaveAttribute("data-tour-editor", "false");
      expect(views.mounts).toBe(2);
    });

    it("✕ on the second note closes it and focuses the first title", async () => {
      stubLayoutTier("docked");
      stubFetch([NOTE_A, NOTE_B]);
      renderNotePage(`/notes/${NOTE_A.slug}?pane=${NOTE_B.id}`);
      await bothLoaded();
      fireEvent.click(within(region("Second note")).getByRole("button", { name: "Close this note" }));
      await waitFor(() => expect(screen.getByTestId("router-search")).toBeEmptyDOMElement());
      await waitFor(() => {
        expect(screen.getAllByLabelText("Note title")).toHaveLength(1);
        expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
      });
      expect(screen.getByLabelText("Note title")).toHaveValue("Note A");
      expect(screen.queryByRole("button", { name: "Close this note" })).toBeNull();
    });

    it("✕ on the first note makes the second the single note, at its own address, with its title focused", async () => {
      stubLayoutTier("docked");
      stubFetch([NOTE_A, NOTE_B]);
      renderNotePage(`/notes/${NOTE_A.slug}?pane=${NOTE_B.id}`);
      await bothLoaded();
      fireEvent.click(within(region("First note")).getByRole("button", { name: "Close this note" }));
      await waitFor(() => expect(screen.getByTestId("router-path")).toHaveTextContent(`/n/alice/${NOTE_B.slug}`));
      expect(screen.getByTestId("router-search")).toBeEmptyDOMElement();
      await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note B"));
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
  });
});

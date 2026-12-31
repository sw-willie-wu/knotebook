import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import * as Y from "yjs";
import type { NoteDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { CollabState } from "@/collab/connection";
import type { SplitPanelHost } from "@/lib/split-panel-host";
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
      if (url === "/api/groups" || url === "/api/favorites" || url === "/api/notes") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      const rest = url.startsWith("/api/notes/") ? url.slice("/api/notes/".length) : null;
      if (rest !== null && !rest.includes("/")) {
        const ref = decodeURIComponent(rest);
        const note = [NOTE_A, NOTE_B].find((candidate) => candidate.id === ref || candidate.slug === ref);
        if (note) return json(note);
      }
      return json({ error: { code: "not_found", message: "Not found" } }, 404);
    }),
  );
}

const nav: { go: (to: string) => void } = { go: () => {} };
function NavHandle() {
  const navigate = useNavigate();
  nav.go = (to) => void navigate(to);
  return null;
}

function renderCompare() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[`/notes/${NOTE_A.slug}?pane=${NOTE_B.id}`]}>
          <ActiveNoteProvider>
            <NavHandle />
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

const region = (name: string) => screen.getByRole("region", { name });
const first = () => region("First note");
const second = () => region("Second note");
const bothLoaded = () =>
  waitFor(() => {
    expect(within(first()).getByLabelText("Note title")).toHaveValue("Note A");
    expect(within(second()).getByLabelText("Note title")).toHaveValue("Note B");
  });

function resize(width: number, height: number) {
  act(() => {
    size.width = width;
    size.height = height;
    size.listeners.forEach((listener) => listener());
  });
}

const ctrl = (key: string) => {
  const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
};

const dialogOf = (view: "aaaa" | "bbbb") => screen.getByTestId(`dialog-${view}`).textContent;

describe("the active view while comparing", () => {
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
    stubLayoutTier("docked");
    stubFetch();
  });
  afterEach(() => {
    collab.doc.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Ctrl+S with nothing pressed yet saves the first note only", async () => {
    renderCompare();
    await bothLoaded();
    const event = ctrl("s");
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(dialogOf("aaaa")).toBe("save"));
    expect(dialogOf("bbbb")).toBe("none");
    expect(await screen.findAllByRole("dialog", { name: "Save current version" })).toHaveLength(1);
  });

  it("a press in the second note, even on blank space, makes Ctrl+S save that note only", async () => {
    renderCompare();
    await bothLoaded();
    fireEvent.pointerDown(screen.getByTestId("blank-bbbb"));
    ctrl("s");
    await waitFor(() => expect(dialogOf("bbbb")).toBe("save"));
    expect(dialogOf("aaaa")).toBe("none");
    expect(await screen.findAllByRole("dialog", { name: "Save current version" })).toHaveLength(1);
  });

  it("focus moving into the second note, with no press, makes it the active one", async () => {
    renderCompare();
    await bothLoaded();
    act(() => within(second()).getByLabelText("Note title").focus());
    ctrl("s");
    await waitFor(() => expect(dialogOf("bbbb")).toBe("save"));
    expect(dialogOf("aaaa")).toBe("none");
  });

  it("focus in the panel owned by the first note saves the first note, whichever note was active before", async () => {
    renderCompare();
    await bothLoaded();
    fireEvent.pointerDown(screen.getByTestId("blank-bbbb"));
    await waitFor(() => expect(probe.host?.element).not.toBeNull());
    const host = probe.host!;
    act(() => host.claimPanel("first"));
    const inPanel = document.createElement("button");
    host.element!.append(inPanel);
    act(() => inPanel.focus());
    ctrl("s");
    await waitFor(() => expect(dialogOf("aaaa")).toBe("save"));
    expect(dialogOf("bbbb")).toBe("none");
  });

  it("focus in the host while no panel is owned changes nothing", async () => {
    renderCompare();
    await bothLoaded();
    fireEvent.pointerDown(screen.getByTestId("blank-bbbb"));
    await waitFor(() => expect(probe.host?.element).not.toBeNull());
    const inHost = document.createElement("button");
    probe.host!.element!.append(inHost);
    act(() => inHost.focus());
    ctrl("s");
    await waitFor(() => expect(dialogOf("bbbb")).toBe("save"));
    expect(dialogOf("aaaa")).toBe("none");
  });

  it("Ctrl+Z on blank space undoes the note last pressed in, and only that one", async () => {
    renderCompare();
    await bothLoaded();
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.pointerDown(screen.getByTestId("blank-bbbb"));
    ctrl("z");
    expect(probe.undone).toEqual([NOTE_B.id]);
    fireEvent.pointerDown(screen.getByTestId("blank-aaaa"));
    ctrl("z");
    expect(probe.undone).toEqual([NOTE_B.id, NOTE_A.id]);
  });

  it("with the second note hidden for lack of room, the first handles Ctrl+S and Ctrl+Z even if the second was last active", async () => {
    renderCompare();
    await bothLoaded();
    fireEvent.pointerDown(screen.getByTestId("blank-bbbb"));
    resize(500, 300);
    await waitFor(() => expect(document.querySelector('[data-split-layout]')).toBeNull());
    expect(screen.getByTestId("editor-bbbb")).toBeInTheDocument();
    (document.activeElement as HTMLElement | null)?.blur();
    ctrl("z");
    expect(probe.undone).toEqual([NOTE_A.id]);
    ctrl("s");
    await waitFor(() => expect(dialogOf("aaaa")).toBe("save"));
    expect(dialogOf("bbbb")).toBe("none");
  });

  it("Esc leaves the preview of the active note only", async () => {
    renderCompare();
    await bothLoaded();
    fireEvent.click(screen.getByRole("button", { name: "start preview aaaa" }));
    fireEvent.click(screen.getByRole("button", { name: "start preview bbbb" }));
    await screen.findByTestId("preview-aaaa");
    await screen.findByTestId("preview-bbbb");

    fireEvent.pointerDown(screen.getByTestId("blank-bbbb"));
    expect(fireEvent.keyDown(window, { key: "Escape" })).toBe(false);
    await waitFor(() => expect(screen.queryByTestId("preview-bbbb")).toBeNull());
    expect(screen.getByTestId("preview-aaaa")).toBeInTheDocument();

    fireEvent.pointerDown(screen.getByTestId("blank-aaaa"));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("preview-aaaa")).toBeNull());
  });

  it("closing the compare view and opening it again starts with the first note active", async () => {
    renderCompare();
    await bothLoaded();
    fireEvent.pointerDown(screen.getByTestId("blank-bbbb"));
    act(() => nav.go(`/n/alice/${NOTE_A.slug}`));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    act(() => nav.go(`/n/alice/${NOTE_A.slug}?pane=${NOTE_B.id}`));
    await bothLoaded();
    ctrl("s");
    await waitFor(() => expect(dialogOf("aaaa")).toBe("save"));
    expect(dialogOf("bbbb")).toBe("none");
  });
});

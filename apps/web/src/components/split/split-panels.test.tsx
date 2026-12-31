import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import * as Y from "yjs";
import type { NoteDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { CollabState } from "@/collab/connection";
import type { SplitPanelHost } from "@/lib/split-panel-host";
import type { CommentsContextValue } from "@/lib/comments-context";
import { ThemeProvider } from "@/theme";
import { ActiveNoteProvider } from "@/lib/active-note";
import { AppShellLayout } from "@/components/AppShellLayout";
import { OWNER_PERMS } from "@/test/fixtures";
import { chatKeys } from "@/api/ai-chat-status";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { createLiveSource } from "@/test/comment-fixtures";

// The root's size, as the browser would measure it.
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

const CONVERSATION = "cccc0000-0000-4000-8000-000000000001";
const probe = vi.hoisted(() => ({ host: null as SplitPanelHost | null, comments: new Map<string, CommentsContextValue>() }));

// Stands in for the editor: buttons that open each panel through the view's real controllers, and the open panel rendered where
// the real editor renders it (into the host while one is provided, else inline).
vi.mock("@/components/NoteEditor", async () => {
  const React = await import("react");
  const { createPortal } = await import("react-dom");
  const { useVersions } = await import("@/lib/versions-context");
  const { useComments } = await import("@/lib/comments-context");
  const { useReferences } = await import("@/lib/references-context");
  const { useChatPanel } = await import("@/lib/chat-panel-context");
  const { useSplitPanelHost } = await import("@/lib/split-panel-host");
  const { PanelOwnerLabel } = await import("@/components/split/panel-owner");
  function NoteEditorMock({ noteId, headerSlot, previewSlot }: { noteId: string; headerSlot?: React.ReactNode; previewSlot?: React.ReactNode }) {
    const versions = useVersions();
    const comments = useComments();
    const references = useReferences();
    const chat = useChatPanel();
    const host = useSplitPanelHost();
    if (host !== null) probe.host = host;
    const tag = noteId.slice(0, 4);
    probe.comments.set(tag, comments);
    const kind = versions.panelOpen
      ? "versions"
      : comments.panelOpen
        ? "comments"
        : references.panelOpen
          ? "references"
          : chat.panelOpen
            ? `chat:${chat.conversationId ?? "list"}`
            : null;
    const panel =
      kind === null ? null : (
        <aside data-testid="panel" data-note={tag} data-kind={kind}>
          <PanelOwnerLabel />
          <button
            type="button"
            onClick={() => {
              versions.close();
              comments.close();
              references.close();
              chat.close();
            }}
          >
            {`close panel ${tag}`}
          </button>
        </aside>
      );
    return (
      <div data-testid={`editor-${tag}`}>
        {headerSlot}
        <button type="button" onClick={() => versions.open()}>{`versions ${tag}`}</button>
        <button type="button" onClick={() => comments.open()}>{`comments ${tag}`}</button>
        <button type="button" onClick={() => references.open()}>{`references ${tag}`}</button>
        <button type="button" onClick={() => chat.open(CONVERSATION)}>{`chat ${tag}`}</button>
        <button type="button" onClick={() => comments.open({ draftAnchor: { blockId: "b1", quote: "picked" } })}>{`comment on selection ${tag}`}</button>
        <button type="button" onClick={() => versions.startPreview({ seq: 1, id: "0001aaaa-0000-4000-8000-000100010000", name: null })}>{`start preview ${tag}`}</button>
        {previewSlot !== undefined && previewSlot !== null && (
          <div data-testid={`preview-${tag}`}>
            <button type="button" onClick={() => versions.onApplied()}>{`apply preview ${tag}`}</button>
          </div>
        )}
        <div data-testid={`blank-${tag}`} tabIndex={-1} />
        {panel !== null && (host?.element ? createPortal(panel, host.element) : panel)}
      </div>
    );
  }
  return { NoteEditor: NoteEditorMock };
});

vi.mock("@/lib/use-container-width", () => ({ useContainerWidth: () => 600 }));

const collab = vi.hoisted(() => ({
  doc: undefined as unknown as Y.Doc,
  states: new Map<string, CollabState>(),
  /** Notes whose connection in each view starts as "connecting" and connects a moment later, as a real one does. */
  lagging: new Set<string>(),
  listeners: new Set<() => void>(),
  provider: undefined as unknown as { on: (...a: never[]) => void; off: (...a: never[]) => void; synced: boolean },
}));
vi.mock("@/collab/useCollab", async () => {
  const React = await import("react");
  const subscribe = (listener: () => void) => {
    collab.listeners.add(listener);
    return () => collab.listeners.delete(listener);
  };
  return {
    useCollab: ({ noteId }: { noteId: string | undefined }) => {
      const state = React.useSyncExternalStore(subscribe, () =>
        noteId === undefined ? undefined : (collab.states.get(noteId) ?? undefined),
      );
      const [connectedFor, setConnectedFor] = React.useState<string | undefined>(undefined);
      React.useEffect(() => {
        if (noteId === undefined) return;
        const timer = setTimeout(() => setConnectedFor(noteId), 30);
        return () => clearTimeout(timer);
      }, [noteId]);
      const connecting = noteId === undefined || (collab.lagging.has(noteId) && connectedFor !== noteId);
      const live = JSON.stringify(connecting ? { phase: "connecting" } : (state ?? { phase: "connected", role: "owner" }));
      // As in the real hook the state is read in an effect, so the render that changes the note still has the previous note's state.
      const [read, setRead] = React.useState<{ noteId: string; state: CollabState } | null>(null);
      React.useEffect(() => {
        if (noteId !== undefined) setRead({ noteId, state: JSON.parse(live) as CollabState });
      }, [noteId, live]);
      return {
        state: read?.state ?? { phase: "connecting" },
        stateFor: read?.noteId ?? null,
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
const NOTE_C = makeNote("cccccccc-3333-4333-8333-333333333333", "note-c", "Note C");

const json = (body: unknown, status = 200) =>
  Promise.resolve(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

let noteGets: string[] = [];
/** What the server answers for a note instead of the fixture. */
const served = new Map<string, NoteDto>();
/** A note the server answers only once its promise settles. */
const holds = new Map<string, Promise<void>>();

function stubFetch() {
  noteGets = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? "GET").toUpperCase() !== "GET") return json(null, 204);
      if (url === "/api/auth/me") return json(USER);
      if (url === "/api/auth/config") return json({ providers: [], registration: { enabled: true, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true });
      if (url === "/api/ai/chat/status") return json({ enabled: true, available: true, questionMaxChars: 4000 });
      if (url === "/api/groups" || url === "/api/favorites" || url === "/api/notes") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      const rest = url.startsWith("/api/notes/") ? url.slice("/api/notes/".length) : null;
      if (rest !== null && !rest.includes("/")) {
        const ref = decodeURIComponent(rest);
        const note = [NOTE_A, NOTE_B, NOTE_C].find((candidate) => candidate.id === ref || candidate.slug === ref);
        if (note) {
          noteGets.push(note.id);
          await holds.get(note.id);
          return json(served.get(note.id) ?? note);
        }
      }
      return json({ error: { code: "not_found", message: "Not found" } }, 404);
    }),
  );
}

const nav: { go: (to: string) => void; path: string } = { go: () => {}, path: "" };
function NavHandle() {
  const navigate = useNavigate();
  const location = useLocation();
  nav.go = (to) => void navigate(to);
  nav.path = location.pathname + location.search;
  return null;
}

let queryClient: QueryClient;
function renderAt(entry: string) {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
              </Route>
              <Route path="/" element={<p>home</p>} />
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}
const renderCompare = (pane: NoteDto = NOTE_B) => renderAt(`/notes/${NOTE_A.slug}?pane=${pane.id}`);

const region = (name: string) => screen.getByRole("region", { name });
const firstPart = () => region("First note");
const secondPart = () => region("Second note");
const titleIn = (part: HTMLElement) => within(part).getByLabelText("Note title");
const bothLoaded = (first = "Note A", second = "Note B") =>
  waitFor(() => {
    expect(titleIn(firstPart())).toHaveValue(first);
    expect(titleIn(secondPart())).toHaveValue(second);
  });
const hostElement = () => document.querySelector<HTMLElement>("[data-split-layout] > div:last-child");
const layoutOf = () => document.querySelector("[data-split-layout]")?.getAttribute("data-split-layout") ?? null;
const panels = () => screen.queryAllByTestId("panel");
const onlyPanel = () => {
  const all = panels();
  expect(all).toHaveLength(1);
  return all[0];
};
const panelIs = (note: string, kind: string) => {
  const panel = onlyPanel();
  expect(panel).toHaveAttribute("data-note", note);
  expect(panel).toHaveAttribute("data-kind", kind);
  return panel;
};
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

function resize(width: number, height: number) {
  act(() => {
    size.width = width;
    size.height = height;
    size.listeners.forEach((listener) => listener());
  });
}

/** Every layout the root shows from now on, also one that lasted only within a single flush, so a flap in between can't go unseen. */
function recordLayouts(): { seen: () => string[] } {
  const root = document.querySelector("[data-split-layout]")!;
  const values: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) values.push(record.oldValue ?? "none");
  });
  observer.observe(root, { attributes: true, attributeFilter: ["data-split-layout"], attributeOldValue: true });
  onTestFinished(() => observer.disconnect());
  return {
    seen: () => {
      for (const record of observer.takeRecords()) values.push(record.oldValue ?? "none");
      return [...values, root.getAttribute("data-split-layout") ?? "none"].filter((value, i, all) => i === 0 || all[i - 1] !== value);
    },
  };
}

describe("the one panel of the compare view", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    collab.doc = new Y.Doc();
    collab.states = new Map();
    collab.lagging = new Set();
    served.clear();
    holds.clear();
    collab.listeners = new Set();
    collab.provider = Object.assign(createLiveSource(), { synced: true });
    probe.host = null;
    probe.comments.clear();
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

  it("opening a panel from the second note closes the first note's and makes the second the owner, named in the panel", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    expect(hostElement()).toContainElement(onlyPanel());
    expect(within(onlyPanel()).getByTestId("panel-owner")).toHaveTextContent("For Note A");

    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    expect(hostElement()).toContainElement(onlyPanel());
    expect(probe.host?.panelOwner).toBe("second");
    expect(within(onlyPanel()).getByTestId("panel-owner")).toHaveTextContent("For Note B");
  });

  it("a click or focus in the first note's editor leaves the panel with the second note", async () => {
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    fireEvent.pointerDown(screen.getByTestId("blank-aaaa"));
    act(() => screen.getByTestId("blank-aaaa").focus());
    fireEvent.click(screen.getByTestId("blank-aaaa"));
    panelIs("bbbb", "references");
    expect(probe.host?.panelOwner).toBe("second");
  });

  it("commenting on a selection in the first note switches the panel to the first note's comments", async () => {
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    click("comment on selection aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    expect(probe.host?.panelOwner).toBe("first");
  });

  it("the first note's version preview shows in the first note, and applying it refreshes only that note", async () => {
    renderCompare();
    await bothLoaded();
    click("versions aaaa");
    await waitFor(() => panelIs("aaaa", "versions"));
    click("start preview aaaa");
    const preview = await screen.findByTestId("preview-aaaa");
    expect(firstPart()).toContainElement(preview);
    expect(screen.queryByTestId("preview-bbbb")).toBeNull();
    const before = noteGets.length;
    fireEvent.click(within(preview).getByRole("button", { name: "apply preview aaaa" }));
    await waitFor(() => expect(noteGets.slice(before)).toContain(NOTE_A.id));
    expect(noteGets.slice(before)).not.toContain(NOTE_B.id);
  });

  it("a swap takes the panel with its note to the other side, and the layout never drops the panel on the way", async () => {
    // Too narrow for two notes beside a 320 px panel, wide enough without one: losing the owner for a moment would show as row.
    size.width = 1100;
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    expect(layoutOf()).toBe("stacked");
    const layouts = recordLayouts();

    click("Swap");
    await bothLoaded("Note B", "Note A");
    await waitFor(() => panelIs("bbbb", "references"));
    expect(within(firstPart()).getByTestId("editor-bbbb")).toBeInTheDocument();
    expect(probe.host?.panelOwner).toBe("first");
    expect(within(onlyPanel()).getByTestId("panel-owner")).toHaveTextContent("For Note B");
    expect(layouts.seen()).toEqual(["stacked"]);
  });

  it("a panel handed over by a swap waits until the note's rights are known in its new view", async () => {
    // Viewer by the note's record, editor once connected: the version history is unavailable while each view connects.
    served.set(NOTE_B.id, { ...NOTE_B, role: "viewer" });
    collab.lagging.add(NOTE_B.id);
    renderCompare();
    await bothLoaded();
    await waitFor(() => {
      click("versions bbbb");
      panelIs("bbbb", "versions");
    });
    click("Swap");
    await bothLoaded("Note B", "Note A");
    await waitFor(() => panelIs("bbbb", "versions"));
    expect(within(firstPart()).getByTestId("editor-bbbb")).toBeInTheDocument();
  });

  it("a panel handed over by a swap to a note whose rights don't allow it gives its room back, and doesn't open later", async () => {
    size.width = 1100;
    served.set(NOTE_B.id, { ...NOTE_B, role: "viewer" });
    collab.lagging.add(NOTE_B.id);
    renderCompare();
    await bothLoaded();
    await waitFor(() => {
      click("versions bbbb");
      panelIs("bbbb", "versions");
    });
    expect(layoutOf()).toBe("stacked");
    // Read only when the first view connects to B after the swap.
    collab.states.set(NOTE_B.id, { phase: "connected", role: "viewer" });
    click("Swap");
    // A reader sees the title as a heading, not a field.
    await waitFor(() => expect(within(firstPart()).getByRole("heading", { name: "Note B" })).toBeInTheDocument());
    expect(titleIn(secondPart())).toHaveValue("Note A");
    await waitFor(() => expect(probe.host?.panelOwner).toBeNull());
    expect(layoutOf()).toBe("row");
    expect(panels()).toHaveLength(0);

    act(() => {
      collab.states.set(NOTE_B.id, { phase: "connected", role: "editor" });
      collab.listeners.forEach((listener) => listener());
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(panels()).toHaveLength(0);
  });

  it("a swap keeps the chat panel on its conversation", async () => {
    renderCompare();
    await bothLoaded();
    click("chat aaaa");
    await waitFor(() => panelIs("aaaa", `chat:${CONVERSATION}`));
    click("Swap");
    await bothLoaded("Note B", "Note A");
    await waitFor(() => panelIs("aaaa", `chat:${CONVERSATION}`));
    expect(probe.host?.panelOwner).toBe("second");
  });

  it("a swap keeps an open chat panel also after chat stopped being able to answer", async () => {
    renderCompare();
    await bothLoaded();
    click("chat aaaa");
    await waitFor(() => panelIs("aaaa", `chat:${CONVERSATION}`));
    await act(async () => {
      queryClient.setQueryData(chatKeys.status(USER.id), { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3, hasConversations: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    panelIs("aaaa", `chat:${CONVERSATION}`);
    click("Swap");
    await bothLoaded("Note B", "Note A");
    await waitFor(() => panelIs("aaaa", `chat:${CONVERSATION}`));
  });

  it("an unsent comment and its passage move with the panel on a swap and when the first note closes", async () => {
    renderCompare();
    await bothLoaded();
    click("comment on selection aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    act(() => probe.comments.get("aaaa")!.saveDraft({ text: "half a thought" }));

    click("Swap");
    await bothLoaded("Note B", "Note A");
    await waitFor(() => panelIs("aaaa", "comments"));
    expect(probe.comments.get("aaaa")!.readDraft().text).toBe("half a thought");
    expect(probe.comments.get("aaaa")!.draftAnchor).toEqual({ blockId: "b1", quote: "picked" });

    fireEvent.click(within(firstPart()).getByRole("button", { name: "Close this note" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    await waitFor(() => panelIs("aaaa", "comments"));
    expect(probe.comments.get("aaaa")!.readDraft().text).toBe("half a thought");
  });

  it("a comment carried away by a swap does not come back in the view it left", async () => {
    renderCompare();
    await bothLoaded();
    click("comment on selection aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    act(() => probe.comments.get("aaaa")!.saveDraft({ text: "half a thought" }));
    click("Swap");
    await bothLoaded("Note B", "Note A");
    await waitFor(() => panelIs("aaaa", "comments"));
    act(() => {
      probe.comments.get("aaaa")!.saveDraft({ text: "" });
      probe.comments.get("aaaa")!.clearDraftAnchor();
    });
    fireEvent.click(within(firstPart()).getByRole("button", { name: "Close this note" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    await waitFor(() => panelIs("aaaa", "comments"));
    expect(probe.comments.get("aaaa")!.readDraft().text).toBe("");
    expect(probe.comments.get("aaaa")!.draftAnchor).toBeNull();
  });

  it("opening a panel from the second note closes the first note's while the first view is still finding its next note", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    let answerC = () => {};
    holds.set(NOTE_C.id, new Promise<void>((resolve) => (answerC = resolve)));
    act(() => nav.go(`/notes/${NOTE_C.slug}?pane=${NOTE_B.id}`));
    await waitFor(() => expect(noteGets).toContain(NOTE_C.id));
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    act(() => answerC());
    await bothLoaded("Note C", "Note B");
    panelIs("bbbb", "references");
    expect(probe.host?.panelOwner).toBe("second");
  });

  it("closing the first note while the second owns the panel reopens that panel beside the second note, now the only one", async () => {
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    fireEvent.click(within(firstPart()).getByRole("button", { name: "Close this note" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note B"));
    await waitFor(() => panelIs("bbbb", "references"));
    expect(within(onlyPanel()).queryByTestId("panel-owner")).toBeNull();
  });

  it("closing the second note keeps the first note's panel, now inline, and takes the second note's own panel with it", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    fireEvent.click(within(secondPart()).getByRole("button", { name: "Close this note" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    await waitFor(() => expect(screen.getByTestId("editor-aaaa")).toContainElement(panelIs("aaaa", "comments")));
    expect(within(onlyPanel()).queryByTestId("panel-owner")).toBeNull();

    act(() => nav.go(`/n/alice/${NOTE_A.slug}?pane=${NOTE_B.id}`));
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    fireEvent.click(within(secondPart()).getByRole("button", { name: "Close this note" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note A"));
    expect(panels()).toHaveLength(0);
  });

  it("the panel's line naming its note follows a rename", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    expect(within(await waitFor(() => panelIs("aaaa", "comments"))).getByTestId("panel-owner")).toHaveTextContent("For Note A");
    act(() => queryClient.setQueryData<NoteDto>(["note", NOTE_A.id], (note) => (note === undefined ? note : { ...note, title: "Trip plan" })));
    await waitFor(() => expect(within(onlyPanel()).getByTestId("panel-owner")).toHaveTextContent("For Trip plan"));
  });

  it("closing the note that owns the panel closes the panel", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    fireEvent.click(within(firstPart()).getByRole("button", { name: "Close this note" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note B"));
    expect(panels()).toHaveLength(0);
  });

  it("the first note deleted while the second owns the panel: the second note takes the page with its panel", async () => {
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    act(() => {
      collab.states.set(NOTE_A.id, { phase: "deleted" });
      collab.listeners.forEach((listener) => listener());
    });
    await waitFor(() => expect(nav.path).toBe(`/n/alice/${NOTE_B.slug}`));
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note B"));
    await waitFor(() => panelIs("bbbb", "references"));
  });

  it("the first note made unreadable while the second owns the panel: the second note takes the page with its panel", async () => {
    renderCompare();
    await bothLoaded();
    click("comments bbbb");
    await waitFor(() => panelIs("bbbb", "comments"));
    act(() => {
      collab.states.set(NOTE_A.id, { phase: "kicked" });
      collab.listeners.forEach((listener) => listener());
    });
    await waitFor(() => expect(nav.path).toBe(`/n/alice/${NOTE_B.slug}`));
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note B"));
    await waitFor(() => panelIs("bbbb", "comments"));
  });

  // Version history needs edit rights: A, a reader, has none; B, its owner, has them. The view B moves into had A's connection.
  async function versionsOpenOnBesideReaderA() {
    collab.states.set(NOTE_A.id, { phase: "connected", role: "viewer" });
    renderCompare();
    await waitFor(() => expect(within(firstPart()).getByRole("heading", { name: "Note A" })).toBeInTheDocument());
    await waitFor(() => expect(titleIn(secondPart())).toHaveValue("Note B"));
    click("versions bbbb");
    await waitFor(() => panelIs("bbbb", "versions"));
  }

  it("a swap opens the panel by the rights of the note it moved with, not of the note the view showed before", async () => {
    await versionsOpenOnBesideReaderA();
    click("Swap");
    await waitFor(() => expect(titleIn(firstPart())).toHaveValue("Note B"));
    await waitFor(() => panelIs("bbbb", "versions"));
    expect(probe.host?.panelOwner).toBe("first");
  });

  it("✕ on the first note reopens the second note's panel by the second note's rights, not the closed note's", async () => {
    await versionsOpenOnBesideReaderA();
    fireEvent.click(within(firstPart()).getByRole("button", { name: "Close this note" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Second note" })).toBeNull());
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note B"));
    await waitFor(() => panelIs("bbbb", "versions"));
  });

  it("the first note deleted while it owns the panel: the second note takes the page without it", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    act(() => {
      collab.states.set(NOTE_A.id, { phase: "deleted" });
      collab.listeners.forEach((listener) => listener());
    });
    await waitFor(() => expect(nav.path).toBe(`/n/alice/${NOTE_B.slug}`));
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note B"));
    expect(panels()).toHaveLength(0);
  });

  it("a panel opened side by side stays open, the same element, when the notes re-flow to stacked", async () => {
    renderCompare();
    await bothLoaded();
    click("comments bbbb");
    await waitFor(() => panelIs("bbbb", "comments"));
    expect(layoutOf()).toBe("row");
    const panel = onlyPanel();
    resize(1100, 900);
    expect(layoutOf()).toBe("stacked");
    expect(onlyPanel()).toBe(panel);
    expect(hostElement()).toContainElement(panel);
  });

  it("with the second note hidden for lack of room its panel hides with it, the owner stays, and both come back", async () => {
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    // Room for two notes side by side without the panel, not with it, and too short to stack: a lost owner would flip to row.
    const layouts = recordLayouts();
    resize(1000, 300);
    await waitFor(() => expect(layoutOf()).toBeNull());
    const hidden = panelIs("bbbb", "references");
    expect(screen.getByTestId("editor-bbbb")).toContainElement(hidden);
    expect(probe.host?.panelOwner).toBe("second");
    expect(layouts.seen()).toEqual(["row", "none"]);

    resize(1440, 900);
    await waitFor(() => expect(layoutOf()).toBe("row"));
    await waitFor(() => expect(hostElement()).toContainElement(panelIs("bbbb", "references")));
  });

  it("focus in the second note's panel goes to the first note's title when the second note hides for lack of room", async () => {
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    act(() => screen.getByRole("button", { name: "close panel bbbb" }).focus());
    resize(1000, 300);
    await waitFor(() => expect(layoutOf()).toBeNull());
    // With one note shown the first part is no longer a labelled region.
    await waitFor(() => expect(titleIn(document.querySelector<HTMLElement>('[data-split-side="first"]')!)).toHaveFocus());
  });

  it("with nothing focused, the second note hiding while the first owns the panel leaves the focus and the first note's scroll alone", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    // A title's focus() without preventScroll is what scrolls the first note to its top.
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    resize(1000, 300);
    await waitFor(() => expect(layoutOf()).toBeNull());
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(document.activeElement).toBe(document.body);
    expect(focus).not.toHaveBeenCalled();
  });

  it("closing the panel gives its room back to the notes", async () => {
    size.width = 1100;
    renderCompare();
    await bothLoaded();
    expect(layoutOf()).toBe("row");
    click("comments aaaa");
    await waitFor(() => expect(layoutOf()).toBe("stacked"));
    click("close panel aaaa");
    await waitFor(() => expect(layoutOf()).toBe("row"));
    expect(probe.host?.panelOwner).toBeNull();
  });

  it("a panel already open when the compare view opens belongs to the first note and takes its room", async () => {
    size.width = 1100;
    renderAt(`/notes/${NOTE_A.slug}`);
    await waitFor(() => expect(screen.getByLabelText("Note title")).toHaveValue("Note A"));
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    act(() => nav.go(`/n/alice/${NOTE_A.slug}?pane=${NOTE_B.id}`));
    await bothLoaded();
    await waitFor(() => expect(layoutOf()).toBe("stacked"));
    expect(probe.host?.panelOwner).toBe("first");
    expect(hostElement()).toContainElement(panelIs("aaaa", "comments"));
  });

  it("another note opened as the second leaves the first note's panel with the first", async () => {
    renderCompare();
    await bothLoaded();
    click("comments aaaa");
    await waitFor(() => panelIs("aaaa", "comments"));
    act(() => nav.go(`/n/alice/${NOTE_A.slug}?pane=${NOTE_C.id}`));
    await bothLoaded("Note A", "Note C");
    panelIs("aaaa", "comments");
    expect(probe.host?.panelOwner).toBe("first");
  });

  it("the second note's panel stays open, for the next note, when a link moves the second view on", async () => {
    renderCompare();
    await bothLoaded();
    click("references bbbb");
    await waitFor(() => panelIs("bbbb", "references"));
    act(() => nav.go(`/n/alice/${NOTE_A.slug}?pane=${NOTE_C.id}`));
    await bothLoaded("Note A", "Note C");
    await waitFor(() => panelIs("cccc", "references"));
    expect(probe.host?.panelOwner).toBe("second");
  });
});

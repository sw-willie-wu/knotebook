import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import * as Y from "yjs";
import type { NoteDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { CollabState } from "@/collab/connection";
import { ThemeProvider } from "@/theme";
import { ActiveNoteProvider } from "@/lib/active-note";
import { AppShellLayout } from "@/components/AppShellLayout";
import { OWNER_PERMS } from "@/test/fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { createLiveSource } from "@/test/comment-fixtures";
import { referencesDto } from "@/test/reference-fixtures";
import { useNotePageControls, type NotePageControls } from "@/lib/note-page-controls";

// The editor is a stand-in (as in NotePage.test.tsx): it hosts the corner stack, the references panel slot and the floating-panel Esc handler.
vi.mock("@/components/NoteEditor", async () => {
  const { useVersions } = await import("@/lib/versions-context");
  const { useComments } = await import("@/lib/comments-context");
  const { useReferences } = await import("@/lib/references-context");
  const { CornerStack } = await import("@/components/CornerStack");
  const { useFloatingPanelDismiss } = await import("@/components/versions/floating-panel");
  const { ReferencesPanel } = await import("@/components/references/ReferencesLazy");
  function NoteEditorMock({ headerSlot }: { headerSlot?: React.ReactNode }) {
    const versions = useVersions();
    const comments = useComments();
    const references = useReferences();
    const { onKeyDown } = useFloatingPanelDismiss();
    return (
      <div data-testid="note-editor" onKeyDown={onKeyDown}>
        {headerSlot}
        <ControlsProbe />
        <span data-testid="panels">
          {JSON.stringify({ versionsOpen: versions.panelOpen, commentsOpen: comments.panelOpen, referencesMode: references.mode, referencesEnabled: references.enabled })}
        </span>
        <button type="button" onClick={() => versions.open()}>mock-open-versions</button>
        <button type="button" onClick={() => comments.open()}>mock-open-comments</button>
        {references.panelOpen && (
          <div data-references-panel-slot="" className="contents">
            <ReferencesPanel width={320} onWidthChange={() => {}} />
          </div>
        )}
        <CornerStack />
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
    state: collab.state,
    doc: collab.doc,
    provider: collab.provider,
    synced: true,
    syncedFor: noteId ?? null,
  }),
}));

const { default: NotePage } = await import("./NotePage");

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

const NOTE_ID = "11111111-1111-4111-8111-111111111111";
const ownerNote: NoteDto = {
  id: NOTE_ID,
  title: "My Note",
  ownerId: "u-alice",
  role: "owner",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  slug: "my-note",
  slugIsCustom: true,
  prevSlug: null,
  ownerHandle: "alice",
  lastEdited: null,
  group: null,
  groupId: null,
  folderId: null,
  permissions: OWNER_PERMS,
};

const json = (body: unknown, status = 200) =>
  Promise.resolve(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

function stubFetch(note: NoteDto) {
  const comments = `/api/notes/${NOTE_ID}/comments`;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url === `${comments}/read`) return json(null, 204);
      if (method !== "GET") return json({}, 204);
      if (url === "/api/auth/me") return json(USER);
      if (url === "/api/auth/config") return json({ providers: [], registration: { enabled: true, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true });
      if (url === "/api/groups" || url === "/api/favorites" || url === "/api/notes") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      if (url === `${comments}?limit=50`) return json({ comments: [], olderCursor: null, newerCursor: null });
      if (url === `${comments}/unread-count`) return json({ count: 0 });
      if (url === `/api/notes/${NOTE_ID}/references`) return json(referencesDto(3));
      if (url.startsWith(`/api/notes/${NOTE_ID}/versions`)) return json({ versions: [], current: { baseSeq: null, base: null, dirty: false, nextSeq: 1, autoEnabled: true }, nextBefore: null });
      if (url.endsWith("/backlinks")) return json({ backlinks: [] });
      if (url.startsWith("/api/notes/") && !url.slice("/api/notes/".length).includes("/")) return json(note);
      return json({ error: { code: "not_found", message: "Not found" } }, 404);
    }),
  );
}

// The mocked collab state is read on render: a navigation re-renders the page.
const nav: { go: (to: string) => void } = { go: () => {} };

function SearchProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  nav.go = (to) => navigate(to);
  return <span data-testid="search">{location.search}</span>;
}

let lastLocation: { key: string; pathname: string; state: unknown } = { key: "", pathname: "", state: null };
const controlsRef: { current: NotePageControls | null } = { current: null };
function ControlsProbe() {
  controlsRef.current = useNotePageControls();
  return null;
}

function LocationProbe() {
  const location = useLocation();
  lastLocation = { key: location.key, pathname: location.pathname, state: location.state };
  return null;
}

function renderPage(entry: string | { pathname: string; state: unknown } = "/notes/my-note") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ActiveNoteProvider>
            <SearchProbe />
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

const panels = () => JSON.parse(screen.getByTestId("panels").textContent!) as { versionsOpen: boolean; commentsOpen: boolean; referencesMode: string | null; referencesEnabled: boolean };

describe("NotePage references", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    collab.doc = new Y.Doc();
    collab.state = { phase: "connected", role: "owner" };
    collab.provider = Object.assign(createLiveSource(), { synced: true });
  });
  afterEach(() => {
    collab.doc.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("opening references closes versions and comments; Esc closes it and focus returns to the bubble", async () => {
    stubLayoutTier("overlay");
    stubFetch(ownerNote);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "mock-open-versions" }));
    expect(panels()).toMatchObject({ versionsOpen: true, commentsOpen: false, referencesMode: null });
    fireEvent.click(screen.getByRole("button", { name: "mock-open-comments" }));
    expect(panels()).toMatchObject({ versionsOpen: false, commentsOpen: true });

    const bubble = await screen.findByRole("button", { name: "References (3)" });
    fireEvent.click(bubble);
    expect(panels()).toMatchObject({ versionsOpen: false, commentsOpen: false, referencesMode: "panel" });
    const panel = await screen.findByRole("complementary", { name: "References" });

    fireEvent.keyDown(within(panel).getByRole("button", { name: "Change log" }), { key: "Escape" });
    await waitFor(() => expect(panels().referencesMode).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "References (3)" })).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "mock-open-comments" }));
    expect(panels()).toMatchObject({ commentsOpen: true, referencesMode: null });
    fireEvent.click(screen.getByRole("button", { name: "References (3)" }));
    fireEvent.click(screen.getByRole("button", { name: "mock-open-versions" }));
    expect(panels()).toMatchObject({ versionsOpen: true, referencesMode: null });
  });

  it("each panel closes the others when it opens: versions -> references closes versions; comments while references is open closes references", async () => {
    stubLayoutTier("docked");
    stubFetch(ownerNote);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "mock-open-versions" }));
    expect(panels()).toMatchObject({ versionsOpen: true, referencesMode: null });
    fireEvent.click(await screen.findByRole("button", { name: "References (3)" }));
    expect(panels()).toMatchObject({ versionsOpen: false, commentsOpen: false, referencesMode: "panel" });
    fireEvent.click(screen.getByRole("button", { name: "mock-open-comments" }));
    expect(panels()).toMatchObject({ commentsOpen: true, referencesMode: null });
  });

  it("phone: ⋮ 'References' opens the full-page sheet; Back closes it", async () => {
    stubLayoutTier("phone");
    stubFetch(ownerNote);
    renderPage();
    await screen.findByTestId("panels");
    pressTrigger(screen.getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "References" }));
    const sheet = await screen.findByRole("dialog", { name: "References" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "References" })).toBeNull());
    expect(panels().referencesMode).toBeNull();
  });

  it("openReferences state opens the panel once and is cleared", async () => {
    stubLayoutTier("docked");
    stubFetch(ownerNote);
    renderPage({ pathname: "/notes/my-note", state: { openReferences: true, other: 1 } });
    await waitFor(() => expect(panels().referencesMode).toBe("panel"));
    await waitFor(() => expect(lastLocation.state).not.toHaveProperty("openReferences"));
    expect(lastLocation.state).toMatchObject({ other: 1 });
    fireEvent.click(await screen.findByRole("button", { name: "mock-open-comments" }));
    expect(panels()).toMatchObject({ commentsOpen: true, referencesMode: null });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(panels().referencesMode).toBeNull();
  });

  it("openReferences state does nothing while references are unavailable", async () => {
    stubLayoutTier("docked");
    stubFetch(ownerNote);
    collab.state = { phase: "outdated" };
    renderPage({ pathname: "/notes/my-note", state: { openReferences: true } });
    await waitFor(() => expect(lastLocation.pathname).toBe("/n/alice/my-note"));
    expect(panels()).toMatchObject({ referencesEnabled: false, referencesMode: null });
    expect(lastLocation.state).toMatchObject({ openReferences: true });
  });

  it("phone: openReferences state opens the sheet", async () => {
    stubLayoutTier("phone");
    stubFetch(ownerNote);
    renderPage({ pathname: "/notes/my-note", state: { openReferences: true } });
    expect(await screen.findByRole("dialog", { name: "References" })).toBeInTheDocument();
  });

  it("openReferences from the page controls opens the panel without navigating", async () => {
    stubLayoutTier("docked");
    stubFetch(ownerNote);
    renderPage("/notes/my-note");
    await screen.findByTestId("panels");
    await waitFor(() => expect(lastLocation.pathname).toBe("/n/alice/my-note"));
    const keyBefore = lastLocation.key;
    expect(panels().referencesEnabled).toBe(true);
    await act(async () => {
      controlsRef.current?.openReferences();
    });
    expect(panels().referencesMode).toBe("panel");
    expect(lastLocation.key).toBe(keyBefore);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from "react-router";
import * as Y from "yjs";
import { AI_CHAT_SSE_EVENTS, type ChatConversationDto, type ChatStatusDto, type NoteDto, type UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import type { CollabState } from "@/collab/connection";
import { ThemeProvider } from "@/theme";
import { chatKeys } from "@/api/ai-chat-status";
import { ActiveNoteProvider } from "@/lib/active-note";
import { rememberChatPlace } from "@/lib/chat-return";
import { AppShellLayout } from "@/components/AppShellLayout";
import { __resetCornerStackForTests } from "@/components/corner-stack-state";
import { OWNER_PERMS } from "@/test/fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { createLiveSource } from "@/test/comment-fixtures";
import { referencesDto } from "@/test/reference-fixtures";

vi.mock("@/lib/use-container-width", () => ({ useContainerWidth: () => 600 }));

const collab = vi.hoisted(() => ({
  doc: undefined as unknown as Y.Doc,
  state: { phase: "connected", role: "owner" } as CollabState,
  provider: undefined as unknown as { on: (...a: never[]) => void; off: (...a: never[]) => void; synced: boolean; awareness: null },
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

const NOTE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C1 = "c1c1c1c1-1111-4111-8111-111111111111";
const C2 = "c2c2c2c2-2222-4222-8222-222222222222";
const UMID = "d4d4d4d4-4444-4444-8444-444444444444";

function noteDto(id: string, title: string, slug: string): NoteDto {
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
const NOTES: Record<string, NoteDto> = { [NOTE_A]: noteDto(NOTE_A, "My Note", "my-note"), [NOTE_B]: noteDto(NOTE_B, "Other Note", "other-note") };
const PATH_A = "/n/alice/my-note";
const PATH_B = "/n/alice/other-note";

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const NO_MODEL: ChatStatusDto = { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3, hasConversations: true };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000, answeringMax: 3 };
const STATUS = "/api/ai/chat/status";
const CONVERSATIONS = "/api/ai/chat/conversations";

const json = (body: unknown, status = 200) =>
  status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const notFound = () => json({ error: { code: "not_found", message: "Not found" } }, 404);
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

interface Call {
  method: string;
  url: string;
}
interface Asked {
  signal: AbortSignal;
  send(chunk: string): Promise<void>;
}
let calls: Call[];
let asked: Asked[];
let status: ChatStatusDto;
let statusGate: Promise<void> | null;
let statusFails: boolean;
const conversations: Record<string, ChatConversationDto> = {};

function openStream(init: RequestInit | undefined): Response {
  const encoder = new TextEncoder();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (body = c) });
  asked.push({
    signal: init!.signal!,
    send: async (chunk) => {
      await act(async () => {
        body.enqueue(encoder.encode(chunk));
        await new Promise((r) => setTimeout(r, 0));
      });
    },
  });
  return { ok: true, status: 200, body: stream } as unknown as Response;
}

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url });
      if (url === STATUS) {
        if (statusGate) await statusGate;
        return statusFails ? json({ error: { code: "internal", message: "Internal" } }, 500) : json(status);
      }
      if (url === `${CONVERSATIONS}?note=${NOTE_A}`) return json({ conversations: [{ id: C1, title: "Trip", updatedAt: new Date().toISOString(), unread: false }] });
      if (url.startsWith(`${CONVERSATIONS}?note=`)) return json({ conversations: [] });
      if (url === "/api/ai/chat/questions" && method === "POST") return openStream(init);
      for (const id of Object.keys(conversations)) {
        if (url === `${CONVERSATIONS}/${id}/references`) {
          return json({ references: [{ id: `r-${id}`, kind: "note", accessible: true, noteId: NOTE_A, title: "My Note", path: PATH_A }] });
        }
        if (url === `${CONVERSATIONS}/${id}`) return json(conversations[id]);
      }
      if (method === "POST" && url.endsWith("/comments/read")) return json(null, 204);
      if (method !== "GET") return json({}, 204);
      if (url === "/api/auth/me") return json(USER);
      if (url === "/api/auth/config") return json({ providers: [], registration: { enabled: true, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true });
      if (url === "/api/groups" || url === "/api/favorites" || url === "/api/notes") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      if (url === "/api/ai/actions") return json({ actions: [] });
      const pathMatch = /^\/api\/notes\/by-path\/alice\/([^/?]+)$/.exec(url);
      if (pathMatch) {
        const note = Object.values(NOTES).find((n) => n.slug === pathMatch[1]);
        return note ? json(note) : notFound();
      }
      const noteMatch = /^\/api\/notes\/([^/?]+)(.*)$/.exec(url);
      if (noteMatch) {
        const [, ref, rest] = noteMatch;
        const note = Object.values(NOTES).find((n) => n.id === ref || n.slug === ref);
        if (!note) return notFound();
        if (rest === "") return json(note);
        if (rest === "/comments?limit=50") return json({ comments: [], olderCursor: null, newerCursor: null });
        if (rest === "/comments/unread-count") return json({ count: 0 });
        if (rest === "/references") return json(referencesDto(2));
        if (rest.startsWith("/versions")) return json({ versions: [], current: { baseSeq: null, base: null, dirty: false, nextSeq: 1, autoEnabled: true }, nextBefore: null });
        if (rest === "/backlinks") return json({ backlinks: [] });
      }
      return notFound();
    }),
  );
}

let lastLocation: { pathname: string; hash: string; state: unknown } = { pathname: "", hash: "", state: null };
let navigate: NavigateFunction;
function LocationProbe() {
  const location = useLocation();
  navigate = useNavigate();
  lastLocation = { pathname: location.pathname, hash: location.hash, state: location.state };
  return null;
}

function renderPage(entry: string | { pathname: string; hash?: string; state: unknown } = PATH_A) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ActiveNoteProvider>
            <LocationProbe />
            <Routes>
              <Route element={<AppShellLayout />}>
                <Route path="/" element={<p>home</p>} />
                <Route path="/notes/:ref" element={<NotePage />} />
                <Route path="/n/:handle/:slug" element={<NotePage />} />
              </Route>
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

/** React Query tells its readers of new data in a later task. */
const answerStatus = (set: () => unknown) =>
  act(async () => {
    set();
    await new Promise((r) => setTimeout(r, 0));
  });

const chatPanel = () => screen.queryByTestId("chat-panel");
const chatHeading = () => within(screen.getByTestId("chat-panel")).getByRole("heading", { level: 2 });
const count = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url).length;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  window.localStorage.clear();
  __resetCornerStackForTests();
  calls = [];
  asked = [];
  status = ON;
  statusGate = null;
  statusFails = false;
  for (const id of Object.keys(conversations)) delete conversations[id];
  conversations[C1] = { id: C1, title: "Trip", referencesOnly: false, messages: [] };
  conversations[C2] = { id: C2, title: "Budget", referencesOnly: false, messages: [] };
  collab.doc = new Y.Doc();
  collab.state = { phase: "connected", role: "owner" };
  collab.provider = Object.assign(createLiveSource(), { synced: true, awareness: null });
  stubServer();
});
afterEach(() => {
  collab.doc.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Waits until the loaded note page is on screen: its title field carries the note's title. */
async function noteShown(title: string) {
  expect(await screen.findByDisplayValue(title)).toBeInTheDocument();
}

async function openPanelOnTrip() {
  fireEvent.click(await screen.findByTestId("chat-bubble"));
  fireEvent.click(await within(await screen.findByTestId("chat-panel")).findByRole("button", { name: /Trip/ }));
  await waitFor(() => expect(chatHeading()).toHaveTextContent("Trip"));
}

async function askAndStream(): Promise<Asked> {
  const input = await within(screen.getByTestId("chat-panel")).findByRole("textbox", { name: "Ask a question…" });
  fireEvent.change(input, { target: { value: "Where to go?" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(asked).toHaveLength(1));
  const run = asked[0]!;
  await run.send(frame(AI_CHAT_SSE_EVENTS.conversation, { id: C1, title: "Trip", userMessageId: UMID }));
  await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: "Part one" }));
  expect(await within(screen.getByTestId("chat-panel")).findByText("Part one")).toBeInTheDocument();
  return run;
}

describe("NotePage chat panel: one right-hand panel at a time", () => {
  it("the Chat button opens the panel; References closes it, and Chat closes References", async () => {
    stubLayoutTier("docked");
    renderPage();
    fireEvent.click(await screen.findByTestId("chat-bubble"));
    expect(await screen.findByTestId("chat-panel")).toBeInTheDocument();
    expect(screen.getByTestId("chat-bubble")).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByTestId("references-bubble"));
    expect(await screen.findByTestId("references-panel")).toBeInTheDocument();
    expect(chatPanel()).toBeNull();

    fireEvent.click(screen.getByTestId("chat-bubble"));
    expect(await screen.findByTestId("chat-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("references-panel")).toBeNull();
  });

  it("Chat closes Version history, and Version history closes Chat", async () => {
    stubLayoutTier("docked");
    renderPage();
    fireEvent.click(await screen.findByTestId("versions-bubble"));
    expect(await screen.findByTestId("versions-panel")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("chat-bubble"));
    expect(await screen.findByTestId("chat-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("versions-panel")).toBeNull();
    fireEvent.click(screen.getByTestId("versions-bubble"));
    expect(await screen.findByTestId("versions-panel")).toBeInTheDocument();
    expect(chatPanel()).toBeNull();
  });

  it("Chat closes Comments, and Comments closes Chat", async () => {
    stubLayoutTier("docked");
    renderPage();
    fireEvent.click(await screen.findByTestId("comments-bubble"));
    expect(await screen.findByTestId("comments-panel")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("chat-bubble"));
    expect(await screen.findByTestId("chat-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("comments-panel")).toBeNull();
    fireEvent.click(screen.getByTestId("comments-bubble"));
    expect(await screen.findByTestId("comments-panel")).toBeInTheDocument();
    expect(chatPanel()).toBeNull();
  });

  it("the panel sits in its own slot in the note's row, and Esc in the floating panel closes it", async () => {
    stubLayoutTier("overlay");
    renderPage();
    fireEvent.click(await screen.findByTestId("chat-bubble"));
    const panel = await screen.findByTestId("chat-panel");
    const slot = panel.parentElement!;
    expect(slot).toHaveAttribute("data-chat-panel-slot");
    expect(slot).toHaveClass("contents");
    fireEvent.keyDown(within(panel).getByRole("button", { name: "Close the chat panel" }), { key: "Escape" });
    await waitFor(() => expect(chatPanel()).toBeNull());
    await waitFor(() => expect(screen.getByTestId("chat-bubble")).toHaveFocus());
  });
});

describe("NotePage chat panel: chat that can't answer", () => {
  it.each([true, false])("no Chat button, and a conversation named in the navigation state opens nothing (has conversations: %s)", async (hasConversations) => {
    stubLayoutTier("docked");
    status = { ...NO_MODEL, hasConversations };
    renderPage({ pathname: PATH_A, state: { openChat: C1, other: 1 } });
    await noteShown("My Note");
    expect(await screen.findByTestId("references-bubble")).toBeInTheDocument();
    await waitFor(() => expect(lastLocation.state).not.toHaveProperty("openChat"));
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
    expect(chatPanel()).toBeNull();
  });

  it("a panel already open stays with its conversation, answer and text until it is closed; the button is back once chat answers", async () => {
    stubLayoutTier("docked");
    const queryClient = renderPage();
    await openPanelOnTrip();
    const run = await askAndStream();
    await answerStatus(() => queryClient.setQueryData(chatKeys.status(USER.id), NO_MODEL));
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
    const panel = screen.getByTestId("chat-panel");
    expect(run.signal.aborted).toBe(false);
    expect(within(panel).getByText("Part one")).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Back to list" }));
    expect(within(panel).getByRole("button", { name: "New chat (chat isn't available right now)" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(within(panel).getByRole("button", { name: "Close the chat panel" }));
    await waitFor(() => expect(chatPanel()).toBeNull());
    await answerStatus(() => queryClient.setQueryData(chatKeys.status(USER.id), ON));
    expect(await screen.findByTestId("chat-bubble")).toBeInTheDocument();
  });
});

describe("NotePage chat panel: a conversation named in the navigation state", () => {
  it("opens beside the note on that conversation, then the key is dropped and the rest of the state and the hash stay", async () => {
    stubLayoutTier("docked");
    renderPage({ pathname: `/notes/${NOTE_A}`, hash: "#b-x1", state: { openChat: C1.toUpperCase(), other: 1 } });
    await waitFor(() => expect(chatHeading()).toHaveTextContent("Trip"));
    await waitFor(() => expect(lastLocation.pathname).toBe(PATH_A));
    await waitFor(() => expect(lastLocation.state).not.toHaveProperty("openChat"));
    expect(lastLocation.state).toMatchObject({ other: 1 });
    expect(lastLocation.hash).toBe("#b-x1");
    expect(count("GET", `${CONVERSATIONS}/${C1}`)).toBeGreaterThan(0);
  });

  it("on a phone: no panel and no sheet open, and the key is dropped", async () => {
    stubLayoutTier("phone");
    renderPage({ pathname: PATH_A, state: { openChat: C1, other: 1 } });
    await noteShown("My Note");
    await waitFor(() => expect(lastLocation.state).toEqual({ other: 1 }));
    expect(chatPanel()).toBeNull();
    expect(screen.queryByTestId("chat-sheet")).toBeNull();
  });

  describe("a note opened from a change listed in a conversation", () => {
    const state = { fromChat: { id: C1, key: "chat-entry", idx: 0 } };
    const header = () => document.querySelector<HTMLElement>("[data-note-header-slot]")!;
    const back = () => within(header()).queryByRole("link", { name: "Chat" });
    beforeEach(() => rememberChatPlace("chat-entry", null));

    it("on a phone the way back is in the pinned header, and stays once the address is the note's own; a viewer has it too", async () => {
      stubLayoutTier("phone");
      collab.state = { phase: "connected", role: "viewer" };
      renderPage({ pathname: `/notes/${NOTE_A}`, hash: "#b-x1", state });
      await waitFor(() => expect(back()).not.toBeNull());
      await waitFor(() => expect(lastLocation.pathname).toBe(PATH_A));
      expect(back()).toHaveAttribute("href", `/chat/${C1}`);
    });

    it("not when the note was opened directly, nor from 640 px up", async () => {
      stubLayoutTier("phone");
      renderPage();
      await noteShown("My Note");
      expect(back()).toBeNull();
      cleanup();
      stubLayoutTier("docked");
      renderPage({ pathname: PATH_A, state });
      await noteShown("My Note");
      expect(back()).toBeNull();
    });
  });

  it("chat switched off: no Chat button, and the key is dropped", async () => {
    stubLayoutTier("docked");
    status = OFF;
    renderPage({ pathname: PATH_A, state: { openChat: C1 } });
    await noteShown("My Note");
    await waitFor(() => expect(lastLocation.state).toBeNull());
    expect(await screen.findByTestId("references-bubble")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
    expect(chatPanel()).toBeNull();
  });

  it("while the chat status is still on its way the key stays, and the panel opens once it arrives", async () => {
    stubLayoutTier("docked");
    const gate = deferred();
    statusGate = gate.promise;
    renderPage({ pathname: PATH_A, state: { openChat: C1 } });
    await noteShown("My Note");
    await screen.findByTestId("references-bubble");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(lastLocation.state).toEqual({ openChat: C1 });
    expect(chatPanel()).toBeNull();
    await act(async () => gate.resolve());
    await waitFor(() => expect(chatHeading()).toHaveTextContent("Trip"));
    await waitFor(() => expect(lastLocation.state).toBeNull());
  });
});

describe("NotePage chat panel: across notes and closing", () => {
  it("moving to another note with the panel open keeps the conversation, and a note not in its references gets the hint without any request to add it", async () => {
    stubLayoutTier("docked");
    renderPage();
    await openPanelOnTrip();
    act(() => void navigate(PATH_B));
    await noteShown("Other Note");
    await waitFor(() => expect(chatHeading()).toHaveTextContent("Trip"));
    expect(await within(screen.getByTestId("chat-panel")).findByText("This note isn't in this conversation's references.")).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "POST" && c.url.startsWith(CONVERSATIONS))).toEqual([]);
  });

  it("an answer keeps running when the panel closes and reopens, and when the note changes with the panel open", async () => {
    stubLayoutTier("docked");
    renderPage();
    await openPanelOnTrip();
    const run = await askAndStream();

    fireEvent.click(within(screen.getByTestId("chat-panel")).getByRole("button", { name: "Close the chat panel" }));
    await waitFor(() => expect(chatPanel()).toBeNull());
    expect(run.signal.aborted).toBe(false);
    await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: " and two" }));

    fireEvent.click(screen.getByTestId("chat-bubble"));
    expect(await within(await screen.findByTestId("chat-panel")).findByText("Part one and two")).toBeInTheDocument();
    expect(chatHeading()).toHaveTextContent("Trip");

    act(() => void navigate(PATH_B));
    await noteShown("Other Note");
    await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: " and three" }));
    expect(await within(await screen.findByTestId("chat-panel")).findByText("Part one and two and three")).toBeInTheDocument();
    expect(run.signal.aborted).toBe(false);
    expect(asked).toHaveLength(1);
  });
});

describe("NotePage chat on a phone", () => {
  it("⋮ Chat opens the sheet, Back returns focus to ⋮, and moving to another note closes it", async () => {
    stubLayoutTier("phone");
    renderPage();
    await noteShown("My Note");
    pressTrigger(screen.getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Chat" }));
    const sheet = await screen.findByTestId("chat-sheet");
    fireEvent.click(within(sheet).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByTestId("chat-sheet")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "More" })).toHaveFocus());

    pressTrigger(screen.getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Chat" }));
    expect(await screen.findByTestId("chat-sheet")).toBeInTheDocument();
    act(() => void navigate(PATH_B));
    await noteShown("Other Note");
    expect(screen.queryByTestId("chat-sheet")).toBeNull();
  });
});

describe("NotePage with chat switched off", () => {
  it("has no Chat button and no Chat item in the phone menu", async () => {
    status = OFF;
    stubLayoutTier("docked");
    renderPage();
    await noteShown("My Note");
    expect(await screen.findByTestId("references-bubble")).toBeInTheDocument();
    await waitFor(() => expect(count("GET", STATUS)).toBe(1));
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
  });

  it("phone: the note menu has no Chat item", async () => {
    status = OFF;
    stubLayoutTier("phone");
    renderPage();
    await noteShown("My Note");
    await waitFor(() => expect(count("GET", STATUS)).toBe(1));
    pressTrigger(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "References" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Chat" })).toBeNull();
  });

  it("with the chat status failed, opening a note does not ask for it again", async () => {
    statusFails = true;
    stubLayoutTier("docked");
    renderPage("/");
    expect(await screen.findByText("home")).toBeInTheDocument();
    await waitFor(() => expect(count("GET", STATUS)).toBe(1));
    act(() => void navigate(PATH_A));
    await noteShown("My Note");
    await screen.findByTestId("references-bubble");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(count("GET", STATUS)).toBe(1);
    expect(screen.queryByTestId("chat-bubble")).toBeNull();
  });

  it("opening a note sends no chat request beyond the status the shell already read", async () => {
    status = OFF;
    stubLayoutTier("docked");
    renderPage("/");
    expect(await screen.findByText("home")).toBeInTheDocument();
    await waitFor(() => expect(count("GET", STATUS)).toBe(1));
    act(() => void navigate(PATH_A));
    await noteShown("My Note");
    await screen.findByTestId("references-bubble");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(calls.filter((c) => c.url.startsWith("/api/ai/chat/"))).toEqual([{ method: "GET", url: STATUS }]);
  });
});

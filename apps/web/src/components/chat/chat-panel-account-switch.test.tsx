import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router";
import * as Y from "yjs";
import { AI_CHAT_SSE_EVENTS, type ChatConversationDto, type ChatStatusDto, type NoteDto, type UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { RequireAuth } from "@/auth/guards";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import type { CollabState } from "@/collab/connection";
import { AppShellLayout } from "@/components/AppShellLayout";
import { __resetCornerStackForTests } from "@/components/corner-stack-state";
import { ActiveNoteProvider } from "@/lib/active-note";
import { useChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { CHAT_ROUTE } from "@/lib/chat-path";
import { ThemeProvider } from "@/theme";
import { OWNER_PERMS } from "@/test/fixtures";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { createLiveSource } from "@/test/comment-fixtures";
import { referencesDto } from "@/test/reference-fixtures";
import { ChatPage } from "./ChatPage";
import type { ChatStore } from "./store";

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

const { default: NotePage } = await import("@/pages/NotePage");

const ALICE: UserDto = {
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
const BOB: UserDto = { ...ALICE, id: "u-bob", email: "bob@example.com", handle: "bob", displayName: "Bob" };

const NOTE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTE: NoteDto = {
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
const CID = "a1b2c3d4-1111-4111-8111-111111111111";
const UMID = "c3d4e5f6-3333-4333-8333-333333333333";
const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const ALICE_CONVERSATION: ChatConversationDto = { id: CID, title: "Alice plan", referencesOnly: false, messages: [] };
const CONVERSATIONS = "/api/ai/chat/conversations";
const NOT_FOUND = "Conversation not found.";
const RELATED = "Conversations with this note";

const json = (body: unknown, status = 200) =>
  status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const notFound = () => json({ error: { code: "not_found", message: "Not found" } }, 404);
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

interface Asked {
  signal: AbortSignal;
  send(chunk: string): Promise<void>;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

let me: UserDto;
let asked: Asked[];
let bobStatus: Promise<void> | null;
let bobList: Promise<void> | null;
let bobContent: Promise<void> | null;
let bobContentAsked: number;
let navigate: NavigateFunction;
const holders: ChatHolder[] = [];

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
      const alice = me.id === ALICE.id;
      if (url === "/api/auth/me") return json(me);
      if (url === "/api/ai/chat/status") {
        if (!alice && bobStatus) await bobStatus;
        return json(ON);
      }
      if (url === `${CONVERSATIONS}?note=${NOTE_ID}` || (url === CONVERSATIONS && method === "GET")) {
        if (alice) return json({ conversations: [{ id: CID, title: "Alice plan", updatedAt: new Date().toISOString(), unread: false }] });
        if (bobList) await bobList;
        return json({ conversations: [] });
      }
      if (url === "/api/ai/chat/questions" && method === "POST") return openStream(init);
      if (url === `${CONVERSATIONS}/${CID}/references`) {
        return alice ? json({ references: [{ id: "r1", kind: "note", accessible: true, noteId: NOTE_ID, title: "My Note", path: "/n/alice/my-note" }] }) : notFound();
      }
      if (url === `${CONVERSATIONS}/${CID}`) {
        if (alice) return json(ALICE_CONVERSATION);
        bobContentAsked += 1;
        if (bobContent) await bobContent;
        return notFound();
      }
      if (method === "POST" && url.endsWith("/comments/read")) return json(null, 204);
      if (method !== "GET") return json({}, 204);
      if (url === "/api/auth/config") return json({ providers: [], registration: { enabled: true, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true });
      if (url === "/api/groups" || url === "/api/favorites" || url === "/api/notes") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      if (url === "/api/ai/actions") return json({ actions: [] });
      if (url === "/api/notes/by-path/alice/my-note" || url === `/api/notes/${NOTE_ID}`) return json(NOTE);
      if (url === `/api/notes/${NOTE_ID}/comments?limit=50`) return json({ comments: [], olderCursor: null, newerCursor: null });
      if (url === `/api/notes/${NOTE_ID}/comments/unread-count`) return json({ count: 0 });
      if (url === `/api/notes/${NOTE_ID}/references`) return json(referencesDto(0));
      if (url.startsWith(`/api/notes/${NOTE_ID}/versions`)) return json({ versions: [], current: { baseSeq: null, base: null, dirty: false, nextSeq: 1, autoEnabled: true }, nextBefore: null });
      if (url === `/api/notes/${NOTE_ID}/backlinks`) return json({ backlinks: [] });
      return notFound();
    }),
  );
}

function Probe() {
  navigate = useNavigate();
  const holder = useChatHolder();
  if (holder.userId !== null && !holders.includes(holder)) holders.push(holder);
  return null;
}

function WithProbe({ children }: { children: ReactNode }) {
  return (
    <>
      <Probe />
      {children}
    </>
  );
}

function setup(entry: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, me);
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ActiveNoteProvider>
            <Routes>
              <Route path="/login" element={<p>login page</p>} />
              <Route element={<RequireAuth />}>
                <Route element={<AppShellLayout />}>
                  <Route path={CHAT_ROUTE} element={<WithProbe><ChatPage /></WithProbe>} />
                  <Route path="/notes/:ref" element={<WithProbe><NotePage /></WithProbe>} />
                  <Route path="/n/:handle/:slug" element={<WithProbe><NotePage /></WithProbe>} />
                </Route>
              </Route>
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

const panel = () => screen.getByTestId("chat-panel");
const heading = () => within(panel()).getByRole("heading", { level: 2 });

async function noteShown() {
  return screen.findByDisplayValue("My Note");
}

/** Asks in the given place and streams the first part of the answer. */
async function ask(where: HTMLElement): Promise<Asked> {
  const input = await within(where).findByRole("textbox", { name: "Ask a question…" });
  fireEvent.change(input, { target: { value: "Question from alice" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(asked).toHaveLength(1));
  const run = asked[0]!;
  await run.send(frame(AI_CHAT_SSE_EVENTS.conversation, { id: CID, title: "Question from alice", userMessageId: UMID }));
  await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: "Alice answer part" }));
  expect(await within(where).findByText("Alice answer part")).toBeInTheDocument();
  return run;
}

/** Alice on the note page with the panel open on her conversation, a question streaming and an unsent draft. */
async function aliceAskingInPanel(): Promise<Asked> {
  await noteShown();
  fireEvent.click(await screen.findByTestId("chat-bubble"));
  fireEvent.click(await within(panel()).findByRole("button", { name: /Alice plan/ }));
  await waitFor(() => expect(heading()).toHaveTextContent("Alice plan"));
  const run = await ask(panel());
  const store = holders[holders.length - 1]!.store as ChatStore;
  act(() => store.setDraft(CID, "alice unsent words"));
  return run;
}

function expectNothingOfAlice() {
  expect(screen.queryByText("Question from alice")).toBeNull();
  expect(screen.queryByText(/Alice answer part/)).toBeNull();
  expect(screen.queryByDisplayValue("alice unsent words")).toBeNull();
  expect(screen.queryByText(/Alice plan/)).toBeNull();
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  window.localStorage.clear();
  __resetCornerStackForTests();
  stubLayoutTier("docked");
  me = ALICE;
  asked = [];
  bobStatus = null;
  bobList = null;
  bobContent = null;
  bobContentAsked = 0;
  holders.length = 0;
  collab.doc = new Y.Doc();
  collab.state = { phase: "connected", role: "owner" };
  collab.provider = Object.assign(createLiveSource(), { synced: true, awareness: null });
  stubServer();
});

afterEach(() => {
  collab.doc.destroy();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("the chat panel beside a note", () => {
  it("going from a conversation's page to a note with that conversation named: the answer keeps running and the panel shows its new text", async () => {
    setup(`/chat/${CID}`);
    const run = await ask(document.body);
    act(() => void navigate(`/notes/${NOTE_ID}`, { state: { openChat: CID } }));
    await noteShown();
    await waitFor(() => expect(heading()).toHaveTextContent(/Alice plan|Question from alice/));
    expect(run.signal.aborted).toBe(false);
    await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: " and more" }));
    expect(await within(panel()).findByText("Alice answer part and more")).toBeInTheDocument();
    expect(run.signal.aborted).toBe(false);
    expect(asked).toHaveLength(1);
  });
});

describe("the chat panel when the account in the tab changes", () => {
  it("another account takes the tab with the panel open: the question stops, nothing of the first account shows, and the panel goes back to its list", async () => {
    const queryClient = setup("/n/alice/my-note");
    const run = await aliceAskingInPanel();
    const title = await noteShown();
    const content = deferred();
    bobContent = content.promise;
    me = BOB;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, BOB));
    await waitFor(() => expect(run.signal.aborted).toBe(true));
    await waitFor(() => expect(bobContentAsked).toBe(1));
    expect(await noteShown()).toBe(title);
    expect(panel()).toBeInTheDocument();
    expectNothingOfAlice();

    await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: "late alice text" }));
    expectNothingOfAlice();

    await act(async () => content.resolve());
    await waitFor(() => expect(within(panel()).getByTestId("chat-panel-notice")).toHaveTextContent(NOT_FOUND));
    expect(heading()).toHaveTextContent(RELATED);
    expect(await within(panel()).findByText(i18n.t("chat.panel.empty"))).toBeInTheDocument();
    expectNothingOfAlice();
  });

  it("another account takes the tab with the panel closed: reopening it shows the list and never asks for the first account's conversation", async () => {
    const queryClient = setup("/n/alice/my-note");
    await noteShown();
    fireEvent.click(await screen.findByTestId("chat-bubble"));
    fireEvent.click(await within(panel()).findByRole("button", { name: /Alice plan/ }));
    await waitFor(() => expect(heading()).toHaveTextContent("Alice plan"));
    fireEvent.click(within(panel()).getByRole("button", { name: "Close the chat panel" }));
    await waitFor(() => expect(screen.queryByTestId("chat-panel")).toBeNull());
    me = BOB;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, BOB));
    fireEvent.click(await screen.findByTestId("chat-bubble"));
    await waitFor(() => expect(heading()).toHaveTextContent(RELATED));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(bobContentAsked).toBe(0);
    expect(within(panel()).queryByText(NOT_FOUND)).toBeNull();
    expectNothingOfAlice();
  });

  it("the next account's list of this note's conversations not back yet: the panel shows none of the first account's", async () => {
    const queryClient = setup("/n/alice/my-note");
    await noteShown();
    fireEvent.click(await screen.findByTestId("chat-bubble"));
    expect(await within(panel()).findByRole("button", { name: /Alice plan/ })).toBeInTheDocument();
    bobList = deferred().promise;
    me = BOB;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, BOB));
    await waitFor(() => expect(within(within(panel()).getByTestId("chat-panel-body")).getByText(i18n.t("app.loading"))).toBeInTheDocument());
    expect(heading()).toHaveTextContent(RELATED);
    expectNothingOfAlice();
  });

  it("the next account's chat status not back yet: the panel stays open with nothing of the first account, then reads under the new account and goes back to its list", async () => {
    const queryClient = setup("/n/alice/my-note");
    const run = await aliceAskingInPanel();
    const status = deferred();
    bobStatus = status.promise;
    me = BOB;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, BOB));
    await waitFor(() => expect(run.signal.aborted).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(panel()).toBeInTheDocument();
    expect(within(within(panel()).getByTestId("chat-panel-body")).getByText(i18n.t("app.loading"))).toBeInTheDocument();
    expectNothingOfAlice();
    expect(bobContentAsked).toBe(0);

    await act(async () => status.resolve());
    await waitFor(() => expect(within(panel()).getByTestId("chat-panel-notice")).toHaveTextContent(NOT_FOUND));
    expect(bobContentAsked).toBe(1);
    expect(heading()).toHaveTextContent(RELATED);
    expectNothingOfAlice();
  });
});

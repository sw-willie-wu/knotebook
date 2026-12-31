import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router";
import { AI_CHAT_SSE_EVENTS, type ChatConversationDto, type ChatStatusDto, type UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { RequireAuth } from "@/auth/guards";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { AppShellLayout } from "@/components/AppShellLayout";
import { ActiveNoteProvider } from "@/lib/active-note";
import { useChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { CHAT_ROUTE } from "@/lib/chat-path";
import { ThemeProvider } from "@/theme";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { ChatPage } from "./ChatPage";
import type { ChatStore } from "./store";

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

const CID = "a1b2c3d4-1111-4111-8111-111111111111";
const UMID = "c3d4e5f6-3333-4333-8333-333333333333";
const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const ALICE_CONVERSATION: ChatConversationDto = { id: CID, title: "Alice plan", referencesOnly: false, messages: [] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const notFound = () => json({ error: { code: "not_found", message: "Not found" } }, 404);
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

interface Asked {
  signal: AbortSignal;
  send(chunk: string): Promise<void>;
  fail(): Promise<void>;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

let me: UserDto;
let asked: Asked[];
let bobList: Promise<void> | null;
let bobContent: Promise<void> | null;
let navigate: NavigateFunction;
const holders: ChatHolder[] = [];

// Not tied to the signal: the stream keeps delivering after an abort, so a late frame from the old account really reaches the client.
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
    fail: async () => {
      await act(async () => {
        body.error(new TypeError("network"));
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
      if (url === "/api/groups" && method === "GET") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      if (url === "/api/notes" && method === "GET") return json([]);
      if (url === "/api/ai/chat/status") return json(ON);
      if (url === "/api/ai/chat/conversations" && method === "GET") {
        if (alice) return json({ conversations: [{ id: CID, title: "Alice plan", updatedAt: new Date().toISOString(), unread: false }] });
        if (bobList) await bobList;
        return json({ conversations: [] });
      }
      if (url === "/api/ai/chat/questions" && method === "POST") return openStream(init);
      if (url === `/api/ai/chat/conversations/${CID}/references`) return alice ? json({ references: [] }) : notFound();
      if (url === `/api/ai/chat/conversations/${CID}`) {
        if (alice) return json(ALICE_CONVERSATION);
        if (bobContent) await bobContent;
        return notFound();
      }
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

function renderApp(queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[`/chat/${CID}`]}>
          <ActiveNoteProvider>
            <Routes>
              <Route path="/login" element={<p>login page</p>} />
              <Route element={<RequireAuth />}>
                <Route element={<AppShellLayout />}>
                  <Route
                    path={CHAT_ROUTE}
                    element={
                      <>
                        <Probe />
                        <ChatPage />
                      </>
                    }
                  />
                  <Route
                    path="/notes/:ref"
                    element={
                      <>
                        <Probe />
                        <p>note page</p>
                      </>
                    }
                  />
                  <Route path="/*" element={<Probe />} />
                </Route>
              </Route>
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, me);
  renderApp(queryClient);
  return queryClient;
}

const aside = () => document.querySelector("aside[data-sidebar-instance]") as HTMLElement;
const aliceRow = () => document.querySelector(`li[data-node-id="${CID}"]`);
const box = () => screen.queryByRole("textbox", { name: "Ask a question…" });

/** Alice on her conversation's page, with a question streaming and an unsent draft. */
async function aliceAsking(): Promise<Asked> {
  const input = await screen.findByRole("textbox", { name: "Ask a question…" });
  fireEvent.change(input, { target: { value: "Question from alice" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(asked).toHaveLength(1));
  const run = asked[0]!;
  await run.send(frame(AI_CHAT_SSE_EVENTS.conversation, { id: CID, title: "Question from alice", userMessageId: UMID }));
  await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: "Alice answer part" }));
  expect(await screen.findByText("Alice answer part")).toBeInTheDocument();
  const store = holders[holders.length - 1]!.store as ChatStore;
  act(() => store.setDraft(CID, "alice unsent words"));
  await within(aside()).findByRole("link", { name: /Alice plan|Question from alice/ });
  return run;
}

function expectNothingOfAlice() {
  expect(screen.queryByText("Question from alice")).toBeNull();
  expect(screen.queryByText(/Alice answer part|late alice text/)).toBeNull();
  expect(screen.queryByDisplayValue("alice unsent words")).toBeNull();
  expect(aliceRow()).toBeNull();
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  me = ALICE;
  asked = [];
  bobList = null;
  bobContent = null;
  holders.length = 0;
  localStorage.setItem("sidebar.tab", "chat");
  stubServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("chat when the account in the tab changes", () => {
  it("sign out from a note page, then another account: the running question is stopped and nothing of the first account shows", async () => {
    const queryClient = setup();
    const run = await aliceAsking();

    fireEvent.click(within(aside()).getByRole("tab", { name: "My notes" }));
    act(() => void navigate("/notes/n1"));
    expect(await screen.findByText("note page")).toBeInTheDocument();
    expect(box()).toBeNull();
    expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "false");
    expect(run.signal.aborted).toBe(false);

    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, null));
    expect(await screen.findByText("login page")).toBeInTheDocument();
    expect(run.signal.aborted).toBe(true);

    const list = deferred();
    const content = deferred();
    bobList = list.promise;
    bobContent = content.promise;
    me = BOB;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, BOB));
    act(() => void navigate(`/chat/${CID}`));
    await within(aside()).findByRole("button", { name: "Bob" });
    await waitFor(() => expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true"));
    expectNothingOfAlice();

    await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: "late alice text" }));
    await run.fail();
    expectNothingOfAlice();

    await act(async () => content.resolve());
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    await act(async () => list.resolve());
    expect(await within(aside()).findByText(i18n.t("chat.sidebar.empty"))).toBeInTheDocument();
    expectNothingOfAlice();
  });

  it("another account takes the tab without a sign-out, on the chat page: the question is stopped and the page says not found", async () => {
    const queryClient = setup();
    const run = await aliceAsking();
    const list = deferred();
    const content = deferred();
    bobList = list.promise;
    bobContent = content.promise;
    me = BOB;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, BOB));
    await within(aside()).findByRole("button", { name: "Bob" });
    expect(run.signal.aborted).toBe(true);
    expectNothingOfAlice();

    await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: "late alice text" }));
    expectNothingOfAlice();

    await act(async () => content.resolve());
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    await act(async () => list.resolve());
    expect(await within(aside()).findByText(i18n.t("chat.sidebar.empty"))).toBeInTheDocument();
    expectNothingOfAlice();
  });

  it("the next account's list not back yet: the sidebar shows none of the first account's conversations", async () => {
    const queryClient = setup();
    await within(aside()).findByRole("link", { name: /Alice plan/ });
    bobList = deferred().promise;
    me = BOB;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, BOB));
    await within(aside()).findByRole("button", { name: "Bob" });
    await waitFor(() => expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true"));
    expect(within(within(aside()).getByRole("tabpanel")).getByText(i18n.t("app.loading"))).toBeInTheDocument();
    expect(aliceRow()).toBeNull();
  });

  it("the same account with a new session object: the question keeps running and the page keeps updating", async () => {
    const queryClient = setup();
    const run = await aliceAsking();
    const renamed = { ...ALICE, displayName: "Alice Two" };
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, renamed));
    await within(aside()).findByRole("button", { name: "Alice Two" });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: SESSION_QUERY_KEY });
    });
    await within(aside()).findByRole("button", { name: "Alice" });
    expect(run.signal.aborted).toBe(false);
    await run.send(frame(AI_CHAT_SSE_EVENTS.delta, { step: 1, text: " and more" }));
    expect(await screen.findByText("Alice answer part and more")).toBeInTheDocument();
    expect(holders).toHaveLength(1);
  });
});

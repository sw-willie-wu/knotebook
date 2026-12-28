import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from "react-router";
import {
  AI_CHAT_SSE_EVENTS,
  type ChatConversationDto,
  type ChatMessageDto,
  type ChatStatusDto,
  type NoteReferenceDto,
} from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys, useChatStatus } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder, useChatHolder } from "@/lib/chat-holder";
import { CHAT_ROUTE } from "@/lib/chat-path";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { stubLayoutTier } from "@/test/layout-tier";
import { mockWidePointer } from "@/test/wide-pointer";
import { pressTrigger } from "@/test/menu-trigger";
import { TITLE_DEBOUNCE_MS } from "@/components/TitleInput";
import { Toaster, dismissAllToasts } from "@/components/ui/toast";
import { __resetCornerStackForTests, CORNER_STACK_COLLAPSED_STORAGE_KEY } from "@/components/corner-stack-state";
import { conversationColumn } from "@/components/ui/article-column";
import { ChatPage } from "./ChatPage";
import { ChatTabPanel } from "./ChatTabPanel";
import { getChatStore, type ChatStore } from "./store";

const USER = "alice";
const CID = "a1b2c3d4-1111-4111-8111-111111111111";
const C2 = "b2c3d4e5-2222-4222-8222-222222222222";
const UMID = "c3d4e5f6-3333-4333-8333-333333333333";
const AMID = "d4e5f6a7-4444-4444-8444-444444444444";

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000, answeringMax: 3 };
const NO_MODEL: ChatStatusDto = { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3 };
const READING_UNAVAILABLE: ChatStatusDto = { enabled: true, available: false, reason: "reading_unavailable", questionMaxChars: 4000, answeringMax: 3 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const notFound = () => json({ error: { code: "not_found", message: "Not found" } }, 404);
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const KEEP_ALIVE = ": keep-alive\n\n";

function message(id: string, role: "user" | "assistant", text: string, extra: Partial<ChatMessageDto> = {}): ChatMessageDto {
  return { id, role, text, status: "complete", createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0, ...extra };
}

interface Asked {
  question: string;
  signal: AbortSignal;
  send(...chunks: string[]): Promise<void>;
}

let status: ChatStatusDto | "fail";
let conversations: Map<string, ChatConversationDto>;
let references: NoteReferenceDto[];
let referencesHold: Promise<void> | null;
let contentHold: Promise<void> | null;
let asked: Asked[];
let requests: { method: string; url: string }[];
let visits: string[];
/** One entry per scope change the server got; it answers when `answer` is called. */
let scopeSaves: { value: boolean; answer(ok?: boolean): Promise<void> }[];

const contentReads = (id = CID) => requests.filter((r) => r.method === "GET" && r.url === `/api/ai/chat/conversations/${id}`).length;
const deletes = () => requests.filter((r) => r.method === "DELETE").length;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function openStream(init: RequestInit | undefined): Response {
  const encoder = new TextEncoder();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (body = c) });
  const signal = init!.signal!;
  // As a browser does: aborting the request errors the body being read.
  signal.addEventListener("abort", () => body.error(signal.reason));
  const { question } = JSON.parse(String(init!.body)) as { question: string };
  asked.push({
    question,
    signal,
    send: async (...chunks) => {
      await act(async () => {
        for (const chunk of chunks) body.enqueue(encoder.encode(chunk));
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
      requests.push({ method, url });
      if (url === "/api/ai/chat/status") return status === "fail" ? json({ error: { code: "internal", message: "boom" } }, 500) : json(status);
      if (url === "/api/ai/chat/conversations" && method === "GET") {
        return json({ conversations: [...conversations.values()].map((c) => ({ id: c.id, title: c.title, updatedAt: new Date().toISOString(), unread: false })) });
      }
      if (url === "/api/ai/chat/questions" && method === "POST") return openStream(init);
      const refs = /^\/api\/ai\/chat\/conversations\/([^/]+)\/references$/.exec(url);
      if (refs && method === "GET") {
        if (referencesHold) await referencesHold;
        return json({ references });
      }
      const one = /^\/api\/ai\/chat\/conversations\/([^/]+)$/.exec(url);
      if (one) {
        // The server lowercases the id, as here.
        const id = decodeURIComponent(one[1]!).toLowerCase();
        if (method === "DELETE") {
          if (!conversations.delete(id)) return notFound();
          return new Response(null, { status: 204 });
        }
        const change = method === "PATCH" ? (JSON.parse(String(init!.body)) as { references_only?: boolean }).references_only : undefined;
        if (change !== undefined) {
          return new Promise<Response>((resolve) => {
            scopeSaves.push({
              value: change,
              answer: (ok = true) =>
                act(async () => {
                  if (ok) conversations.set(id, { ...conversations.get(id)!, referencesOnly: change });
                  resolve(ok ? json({ id, title: conversations.get(id)!.title, referencesOnly: change }) : json({ error: { code: "internal", message: "boom" } }, 500));
                  await new Promise((r) => setTimeout(r, 0));
                }),
            });
          });
        }
        if (contentHold) await contentHold;
        const found = conversations.get(id);
        return found ? json(found) : notFound();
      }
      return notFound();
    }),
  );
}

function Sidebar() {
  const chat = useChatStatus(useChatHolder().userId);
  return chat.data?.enabled === true ? <ChatTabPanel status={chat.data} /> : null;
}

function NavProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  useEffect(() => {
    visits.push(location.pathname);
  }, [location.key, location.pathname]);
  return (
    <>
      <span data-testid="location">{location.pathname}</span>
      <span data-testid="location-state">{JSON.stringify(location.state)}</span>
      <span data-testid="location-detail">{`${navigationType}|${location.search}|${location.hash}`}</span>
    </>
  );
}

const DRAWER = { setOpen: () => {}, dock: () => {} };

function renderPage(path: string | { pathname: string; search?: string; hash?: string; state: unknown } = `/chat/${CID}`) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder = createChatHolder(USER);
  const store: ChatStore = getChatStore(holder, queryClient);
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <SidebarDrawerContext.Provider value={DRAWER}>
          <MemoryRouter initialEntries={[path]}>
            <aside data-testid="sidebar">
              <Sidebar />
            </aside>
            <NavProbe />
            <main data-testid="page">
              <Routes>
                <Route path={CHAT_ROUTE} element={<ChatPage />} />
                <Route path="*" element={<p>home</p>} />
              </Routes>
            </main>
            <Toaster />
          </MemoryRouter>
        </SidebarDrawerContext.Provider>
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, queryClient, store };
}

/** React Query tells its readers of new data in a later task. */
const answerStatus = (set: () => unknown) =>
  act(async () => {
    set();
    await new Promise((r) => setTimeout(r, 0));
  });

const titleField = () => screen.findByRole("textbox", { name: i18n.t("chat.page.titleLabel") });
const titleIs = async (value: string) => waitFor(() => expect(screen.getByRole("textbox", { name: i18n.t("chat.page.titleLabel") })).toHaveValue(value));
// hidden: an open menu or sheet marks the rest of the page aria-hidden.
const moreButton = () => screen.getByRole("button", { name: "More", hidden: true });

async function openMenu(): Promise<HTMLElement> {
  pressTrigger(await screen.findByRole("button", { name: "More" }));
  return screen.findByRole("menu");
}

const bubble = () => screen.getByTestId("references-bubble");
const box = () => screen.getByRole("textbox", { name: "Ask a question…" });
const sidebar = () => screen.getByTestId("sidebar");
const page = () => screen.getByTestId("page");
const location = () => screen.getByTestId("location").textContent;
const list = () => screen.getByRole("region", { name: "Chat" });

async function ask(text: string): Promise<Asked> {
  const input = await screen.findByRole("textbox", { name: "Ask a question…" });
  await waitFor(() => expect(contentReads()).toBeGreaterThan(0));
  const before = asked.length;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(asked).toHaveLength(before + 1));
  return asked[asked.length - 1]!;
}

const conversationEvent = (id = CID) => frame(AI_CHAT_SSE_EVENTS.conversation, { id, title: "What changed?", userMessageId: UMID });
const delta = (step: number, text: string) => frame(AI_CHAT_SSE_EVENTS.delta, { step, text });
const search = (step: number) => frame(AI_CHAT_SSE_EVENTS.tool, { step, display: { kind: "search", query: "plan", count: 2 } });
const end = (data: Record<string, unknown>) => frame(AI_CHAT_SSE_EVENTS.end, data);

beforeEach(async () => {
  await i18n.changeLanguage("en");
  status = ON;
  conversations = new Map([[CID, { id: CID, title: "Weekly plan", referencesOnly: false, messages: [] }]]);
  references = [];
  referencesHold = null;
  contentHold = null;
  asked = [];
  requests = [];
  visits = [];
  scopeSaves = [];
  __resetCornerStackForTests();
  dismissAllToasts();
  stubServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("ChatPage: when chat can't be used", () => {
  it("chat off: says so and reads no conversation", async () => {
    status = OFF;
    renderPage();
    expect(await screen.findByText(i18n.t("chat.page.off"))).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(contentReads()).toBe(0);
  });

  it("no note editing service: says so and reads no conversation", async () => {
    status = READING_UNAVAILABLE;
    renderPage();
    expect(await within(page()).findByText(i18n.t("chat.reason.reading_unavailable"))).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(contentReads()).toBe(0);
  });

  it("the status request failed: an error and a retry that brings the conversation", async () => {
    status = "fail";
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("errors.fallback"));
    expect(contentReads()).toBe(0);
    status = ON;
    fireEvent.click(within(alert).getByRole("button", { name: i18n.t("app.retry") }));
    expect(await screen.findByDisplayValue("Weekly plan")).toBeInTheDocument();
  });

  it("can't answer: an existing conversation is shown with a disabled box; what was typed is there when chat answers again", async () => {
    conversations.set(CID, { id: CID, title: "Weekly plan", referencesOnly: true, messages: [message(UMID, "user", "Old question"), message(AMID, "assistant", "Old answer")] });
    const { queryClient } = renderPage();
    expect(await screen.findByText("Old answer")).toBeInTheDocument();
    expect(await screen.findByTestId("scope-notice")).toBeInTheDocument();
    act(() => box().focus());
    fireEvent.change(box(), { target: { value: "Half a question" } });
    const field = box();
    await answerStatus(() => queryClient.setQueryData(chatKeys.status(USER), { ...NO_MODEL, hasConversations: true }));
    expect(box()).toBe(field);
    expect(field).toBeDisabled();
    expect(field).toHaveValue("Half a question");
    expect(within(page()).getByText("Chat isn't available right now. AI isn't set up on this site. Ask the site admin.")).toBeInTheDocument();
    expect(screen.getByText("Old answer")).toBeInTheDocument();
    expect(screen.queryByTestId("scope-notice")).toBeNull();
    act(() => field.blur());
    await answerStatus(() => queryClient.setQueryData(chatKeys.status(USER), ON));
    expect(field).toBeEnabled();
    expect(field).toHaveValue("Half a question");
    expect(field).toHaveFocus();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("an answer that is being written when chat stops being available runs on and can still be stopped", async () => {
    const { queryClient } = renderPage();
    const run = await ask("What changed?");
    await run.send(conversationEvent(), delta(1, "Part one"));
    await answerStatus(() => queryClient.setQueryData(chatKeys.status(USER), { ...NO_MODEL, hasConversations: true }));
    expect(run.signal.aborted).toBe(false);
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    await run.send(delta(1, " and two"));
    expect(await screen.findByText("Part one and two")).toBeInTheDocument();
  });

  it("can't answer and no conversation: a typed address gives not found, and no question box while it is looked up", async () => {
    status = { ...NO_MODEL, hasConversations: false };
    conversations.clear();
    const gate = deferred();
    contentHold = gate.promise;
    renderPage();
    await waitFor(() => expect(contentReads()).toBe(1));
    expect(screen.queryByRole("textbox")).toBeNull();
    await act(async () => gate.resolve());
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("a question refused because chat can't answer stays in the box, and the refusal is gone once chat answers again", async () => {
    const { queryClient } = renderPage();
    await titleField();
    fireEvent.change(box(), { target: { value: "What changed?" } });
    status = { ...NO_MODEL, hasConversations: true };
    vi.mocked(fetch).mockImplementationOnce(async () => json({ error: { code: "ai_chat_unavailable", message: "x", reason: "no_model" } }, 503));
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(box()).toHaveAttribute("placeholder", "Chat isn't available right now"));
    expect(box()).toHaveValue("What changed?");
    expect(screen.queryByRole("alert")).toBeNull();
    await answerStatus(() => queryClient.setQueryData(chatKeys.status(USER), ON));
    expect(box()).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("can't answer and no conversation: when a typed address can't be looked up, an error with a retry and no question box", async () => {
    status = { ...NO_MODEL, hasConversations: false };
    conversations.clear();
    const real = vi.mocked(fetch).getMockImplementation()!;
    let down = true;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      down && String(input) === `/api/ai/chat/conversations/${CID}` ? json({ error: { code: "internal", message: "boom" } }, 500) : real(input, init),
    );
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("errors.fallback"));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
    down = false;
    fireEvent.click(within(alert).getByRole("button", { name: i18n.t("app.retry") }));
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("no note editing service and no conversation: not found", async () => {
    status = { ...READING_UNAVAILABLE, hasConversations: false };
    renderPage();
    expect(await within(page()).findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
  });

  it("deleting a conversation while chat can't answer reads the status again", async () => {
    status = { ...NO_MODEL, hasConversations: true };
    renderPage();
    await screen.findByDisplayValue("Weekly plan");
    fireEvent.click(await within(sidebar()).findByRole("button", { name: "Delete ‹Weekly plan›" }));
    status = { ...NO_MODEL, hasConversations: false };
    const reads = () => requests.filter((r) => r.url === "/api/ai/chat/status").length;
    const before = reads();
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(location()).toBe("/"));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("opened with chat off, the sentence takes no focus", async () => {
    status = OFF;
    renderPage();
    expect(await screen.findByText(i18n.t("chat.page.off"))).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });
});

describe("ChatPage: not found", () => {
  it("a conversation the server doesn't have: not found, and the store forgets it", async () => {
    conversations.clear();
    const { store } = renderPage();
    const forget = vi.spyOn(store, "forgetConversation");
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    await waitFor(() => expect(forget).toHaveBeenCalledWith(CID));
  });

  it("a reread that answers 404 after the content showed replaces it with not found", async () => {
    conversations.set(CID, { id: CID, title: "Weekly plan", referencesOnly: false, messages: [message(UMID, "user", "Old question"), message(AMID, "assistant", "Old answer")] });
    const { queryClient, store } = renderPage();
    expect(await screen.findByText("Old answer")).toBeInTheDocument();
    const forget = vi.spyOn(store, "forgetConversation");
    conversations.clear();
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.conversation(USER, CID) });
    });
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    expect(screen.queryByText("Old answer")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(forget).toHaveBeenCalledWith(CID);
  });

  it("opened as not found, the sentence takes the focus the conversation took while loading", async () => {
    conversations.clear();
    renderPage();
    const sentence = await screen.findByText(i18n.t("chat.page.notFound"));
    await waitFor(() => expect(sentence).toHaveFocus());
  });

  async function rereadGone(queryClient: QueryClient) {
    conversations.clear();
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.conversation(USER, CID) });
    });
    return within(page()).findByText(i18n.t("chat.page.notFound"));
  }

  it("focus in the input when a reread answers 404 goes to the not-found sentence", async () => {
    const { queryClient } = renderPage();
    await titleIs("Weekly plan");
    act(() => box().focus());
    expect(box()).toHaveFocus();
    const sentence = await rereadGone(queryClient);
    await waitFor(() => expect(sentence).toHaveFocus());
  });

  it("focus in the sidebar when a reread answers 404 stays there", async () => {
    const { queryClient } = renderPage();
    await titleIs("Weekly plan");
    act(() => box().focus());
    const row = await within(sidebar()).findByRole("link", { name: /Weekly plan/ });
    act(() => row.focus());
    const sentence = await rereadGone(queryClient);
    await act(async () => {});
    expect(sentence).not.toHaveFocus();
    expect(row).toHaveFocus();
  });

  it("focus left for the page body, then put on the sidebar: a reread that answers 404 leaves it on the sidebar", async () => {
    const { queryClient } = renderPage();
    await titleIs("Weekly plan");
    act(() => box().focus());
    act(() => box().blur());
    const row = await within(sidebar()).findByRole("link", { name: /Weekly plan/ });
    act(() => row.focus());
    const sentence = await rereadGone(queryClient);
    await act(async () => {});
    expect(sentence).not.toHaveFocus();
    expect(row).toHaveFocus();
  });

  it("focus left the input for the page body: a reread that answers 404 still puts it on the not-found sentence", async () => {
    const { queryClient } = renderPage();
    await titleIs("Weekly plan");
    act(() => box().focus());
    act(() => box().blur());
    const sentence = await rereadGone(queryClient);
    await waitFor(() => expect(sentence).toHaveFocus());
  });
});

describe("ChatPage: the top bar", () => {
  it("a title with line breaks is shown on one line", async () => {
    conversations.set(CID, { id: CID, title: "First line\nsecond line", referencesOnly: false, messages: [] });
    renderPage();
    await titleIs("First line second line");
  });

  it("after the title field come the width button and the menu, in that order; where answers look is chosen in the question box", async () => {
    renderPage();
    const field = await titleField();
    const header = field.closest("header")!;
    const after = within(header)
      .getAllByRole("button")
      .filter((b) => field.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after).toEqual([screen.getByRole("button", { name: /^Width:/ }), moreButton()]);
    expect(within(header).queryByRole("heading")).toBeNull();
    expect(box().closest("form")).toContainElement(screen.getByRole("button", { name: "Looking in: All notes" }));
  });

  it("an edit not yet saved is saved for its own conversation when another opens, and does not carry over to it", async () => {
    conversations.set(C2, { id: C2, title: "Second chat", referencesOnly: false, messages: [] });
    renderPage();
    await titleIs("Weekly plan");
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Second chat/ }));
    await titleIs("Second chat");
    // The first conversation is cached by now, so its content is there at once and nothing unmounts the field in between.
    fireEvent.change(await titleField(), { target: { value: "Half-typed" } });
    fireEvent.click(within(sidebar()).getByRole("link", { name: /Weekly plan/ }));
    await titleIs("Weekly plan");
    await act(async () => new Promise((r) => setTimeout(r, TITLE_DEBOUNCE_MS + 100)));
    expect(requests.filter((r) => r.method === "PATCH")).toEqual([{ method: "PATCH", url: `/api/ai/chat/conversations/${C2}` }]);
    expect(screen.getByRole("textbox", { name: i18n.t("chat.page.titleLabel") })).toHaveValue("Weekly plan");
  });

  it("a conversation with no title shows the placeholder, not a title", async () => {
    conversations.set(CID, { id: CID, title: null, referencesOnly: false, messages: [] });
    renderPage();
    const field = await titleField();
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("placeholder", i18n.t("chat.sidebar.untitled"));
  });

  it("the menu lists Width, References and then Delete conversation, and no References count until the list arrives", async () => {
    references = [
      { id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" },
      { id: "r-two", kind: "note", accessible: false },
    ];
    const gate = deferred();
    referencesHold = gate.promise;
    renderPage();
    await titleField();
    let menu = await openMenu();
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Width", "References", i18n.t("chat.sidebar.delete")]);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await act(async () => gate.resolve());
    menu = await openMenu();
    await waitFor(() => expect(within(menu).getAllByRole("menuitem")[1]).toHaveTextContent("References (2)"));
  });

  it("References opens and closes the panel beside the conversation, and the menu closes with it", async () => {
    references = [{ id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" }];
    renderPage();
    await titleField();
    let menu = await openMenu();
    const item = await within(menu).findByRole("menuitem", { name: "References (1)" });
    expect(item.querySelector("svg")).toHaveAttribute("data-icon", "library");
    fireEvent.click(item);
    const panel = await screen.findByTestId("references-panel");
    expect(await within(panel).findByText("One")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByTestId("references-sheet")).toBeNull();
    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "References (1)" }));
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
  });

  it("opened from the menu on a desktop, the panel takes focus", async () => {
    references = [{ id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" }];
    renderPage();
    await titleField();
    fireEvent.click(await within(await openMenu()).findByRole("menuitem", { name: "References (1)" }));
    const panel = await screen.findByTestId("references-panel");
    await waitFor(() => expect(panel).toHaveFocus());
  });

  it("640–1279: Esc inside the references panel closes it and focus goes to the References bubble", async () => {
    stubLayoutTier("overlay");
    references = [{ id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" }];
    renderPage();
    await titleField();
    const menu = await openMenu();
    fireEvent.click(await within(menu).findByRole("menuitem", { name: "References (1)" }));
    const panel = await screen.findByTestId("references-panel");
    await within(panel).findByText("One");
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
    expect(bubble()).toHaveFocus();
  });

  it("closing the menu without choosing returns focus to the menu button", async () => {
    renderPage();
    await titleField();
    const menu = await openMenu();
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(moreButton()).toHaveFocus();
  });

  it("phone: the menu is a sheet titled with the conversation, and References opens the full-page sheet, not the panel", async () => {
    stubLayoutTier("phone");
    references = [{ id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" }];
    renderPage();
    await titleField();
    const menu = await openMenu();
    expect(menu).toHaveAttribute("data-menu-sheet");
    expect(within(menu).getByText("Weekly plan")).toBeInTheDocument();
    const refocus = vi.spyOn(moreButton(), "focus");
    fireEvent.click(await within(menu).findByRole("menuitem", { name: "References (1)" }));
    const sheet = await screen.findByTestId("references-sheet");
    await within(sheet).findByText("One");
    expect(screen.queryByTestId("references-panel")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(sheet).toContainElement(document.activeElement as HTMLElement);
    expect(refocus).not.toHaveBeenCalled();
  });

  it("the delete dialog opens from the menu, and cancelling it returns focus to the menu button", async () => {
    renderPage();
    await titleField();
    const menu = await openMenu();
    const refocus = vi.spyOn(moreButton(), "focus");
    fireEvent.click(within(menu).getByRole("menuitem", { name: i18n.t("chat.sidebar.delete") }));
    const dialog = await screen.findByRole("dialog");
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    // The menu's own focus return would otherwise pull focus out of the dialog as it closes.
    expect(refocus).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: /^Cancel$/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(moreButton()).toHaveFocus();
    expect(deletes()).toBe(0);
  });

  it("deleting from the menu goes home once, replacing the page", async () => {
    renderPage();
    await titleField();
    const menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: i18n.t("chat.sidebar.delete") }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: i18n.t("chat.delete.confirm") }));
    await waitFor(() => expect(location()).toBe("/"));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(deletes()).toBe(1);
    expect(visits.filter((p) => p === "/")).toHaveLength(1);
    expect(screen.getByText("home")).toBeInTheDocument();
  });

  it("arriving with the open-references request opens the panel once and clears the request", async () => {
    references = [{ id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" }];
    renderPage({ pathname: `/chat/${CID}`, search: "?x=1", hash: "#h", state: { openReferences: true, keep: "me" } });
    const panel = await screen.findByTestId("references-panel");
    await within(panel).findByText("One");
    await waitFor(() => expect(screen.getByTestId("location-state").textContent).toBe('{"keep":"me"}'));
    expect(location()).toBe(`/chat/${CID}`);
    expect(screen.getByTestId("location-detail").textContent).toBe("REPLACE|?x=1|#h");
  });

  it("phone: the open-references request opens nothing, and is cleared", async () => {
    stubLayoutTier("phone");
    renderPage({ pathname: `/chat/${CID}`, state: { openReferences: true } });
    await titleField();
    await waitFor(() => expect(screen.getByTestId("location-state").textContent).toBe("null"));
    expect(screen.queryByTestId("references-panel")).toBeNull();
    expect(screen.queryByTestId("references-sheet")).toBeNull();
  });
});

const ONE_REF: NoteReferenceDto = { id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" };

describe("ChatPage: the References bubble", () => {
  beforeEach(() => {
    references = [ONE_REF, { id: "r-two", kind: "note", accessible: false }];
  });

  const loadedBubble = () => screen.findByRole("button", { name: "References (2)" });

  it("carries the conversation's count and is the only button besides the arrow", async () => {
    renderPage();
    expect(await loadedBubble()).toBe(bubble());
    expect(within(screen.getByTestId("corner-stack")).getAllByRole("button")).toEqual([screen.getByTestId("corner-toggle"), bubble()]);
    expect(screen.getByRole("button", { name: "Panel buttons" })).toBe(screen.getByTestId("corner-toggle"));
  });

  it("opens the panel, is pressed while it is open, and closes it", async () => {
    renderPage();
    fireEvent.click(await loadedBubble());
    expect(await screen.findByTestId("references-panel")).toBeInTheDocument();
    expect(bubble()).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(bubble());
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
    expect(bubble()).toHaveAttribute("aria-pressed", "false");
  });

  async function closeWith(way: "x" | "esc") {
    const panel = await screen.findByTestId("references-panel");
    await within(panel).findByText("One");
    if (way === "x") fireEvent.click(within(panel).getByRole("button", { name: "Close references" }));
    else fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
  }

  it.each(["x", "esc"] as const)("640–1279: closing the panel (%s) gives the bubble the focus, or the arrow while collapsed", async (way) => {
    stubLayoutTier("overlay");
    renderPage();
    fireEvent.click(await loadedBubble());
    await closeWith(way);
    await waitFor(() => expect(bubble()).toHaveFocus());
    fireEvent.click(bubble());
    await screen.findByTestId("references-panel");
    fireEvent.click(screen.getByTestId("corner-toggle"));
    await closeWith(way);
    await waitFor(() => expect(screen.getByTestId("corner-toggle")).toHaveFocus());
  });

  it("collapsed on a note means collapsed here, and the menu still opens the references", async () => {
    localStorage.setItem(CORNER_STACK_COLLAPSED_STORAGE_KEY, "1");
    renderPage();
    await titleField();
    expect(screen.getByTestId("corner-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("references-bubble")).toBeNull();
    fireEvent.click(await within(await openMenu()).findByRole("menuitem", { name: "References (2)" }));
    expect(await screen.findByTestId("references-panel")).toBeInTheDocument();
  });

  it("phone: no stack, and the menu opens the sheet", async () => {
    stubLayoutTier("phone");
    renderPage();
    await titleField();
    expect(screen.queryByTestId("corner-stack")).toBeNull();
    fireEvent.click(await within(await openMenu()).findByRole("menuitem", { name: "References (2)" }));
    expect(await screen.findByTestId("references-sheet")).toBeInTheDocument();
  });

  it("the column is the same with the stack expanded, collapsed, and without references", async () => {
    const columns = () => [list(), box().closest(".shrink-0")!].map((el) => el.firstElementChild!.className);
    const first = renderPage();
    await loadedBubble();
    expect(columns()).toEqual([conversationColumn("standard"), conversationColumn("standard")]);
    fireEvent.click(screen.getByTestId("corner-toggle"));
    expect(columns()).toEqual([conversationColumn("standard"), conversationColumn("standard")]);
    first.unmount();
    references = [];
    renderPage();
    await titleField();
    expect(columns()).toEqual([conversationColumn("standard"), conversationColumn("standard")]);
  });
});

describe("ChatPage: the conversation's width", () => {
  const KEY = `conversation.width.${CID}`;
  const toggle = () => screen.getByRole("button", { name: /^Width:/, hidden: true });
  // An open menu marks the rest of the page aria-hidden, and the list itself rather than a parent, as its parents hold a live region: a role query then computes no name for it.
  const columns = () =>
    [screen.getByLabelText("Chat", { selector: '[role="region"]' }), screen.getByRole("textbox", { name: "Ask a question…", hidden: true }).closest(".shrink-0")!].map(
      (el) => el.firstElementChild!.className,
    );
  const all = (width: "standard" | "wide" | "full") => [conversationColumn(width), conversationColumn(width)];

  it("the button is in a container header, just before More; each press takes the next width and the messages and the box follow", async () => {
    renderPage();
    await titleField();
    expect(toggle().nextElementSibling).toBe(moreButton());
    expect(toggle().closest("header")).toHaveClass("@container");
    expect(columns()).toEqual(all("standard"));
    fireEvent.click(toggle());
    expect(localStorage.getItem(KEY)).toBe("wide");
    expect(columns()).toEqual(all("wide"));
    fireEvent.click(toggle());
    expect(columns()).toEqual(all("full"));
    fireEvent.click(toggle());
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(columns()).toEqual(all("standard"));
  });

  it("isn't offered until the conversation has loaded", async () => {
    const gate = deferred();
    contentHold = gate.promise;
    renderPage();
    const menu = await openMenu();
    expect(screen.queryByRole("button", { name: /^Width:/, hidden: true })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Width" })).toBeNull();
    await act(async () => gate.resolve());
    expect(await within(menu).findByRole("menuitem", { name: "Width" })).toBeInTheDocument();
    expect(toggle()).toBeInTheDocument();
  });

  it("belongs to one conversation: another one stays standard", async () => {
    conversations.set(C2, { id: C2, title: "Budget", referencesOnly: false, messages: [] });
    localStorage.setItem(KEY, "full");
    const first = renderPage();
    await titleField();
    expect(columns()).toEqual(all("full"));
    first.unmount();
    renderPage(`/chat/${C2}`);
    await titleField();
    expect(columns()).toEqual(all("standard"));
  });

  it("wide window with a mouse: Width comes first in the menu and opens a submenu", async () => {
    mockWidePointer(true);
    renderPage();
    await titleField();
    const menu = await openMenu();
    const item = within(menu).getAllByRole("menuitem")[0]!;
    expect(item).toHaveTextContent("Width");
    expect(item).toHaveAttribute("aria-haspopup", "menu");
    item.focus();
    fireEvent.keyDown(item, { key: "ArrowRight" });
    const sub = await screen.findByRole("menu", { name: "Width" });
    fireEvent.click(within(sub).getByRole("menuitemradio", { name: "Wide" }));
    expect(localStorage.getItem(KEY)).toBe("wide");
    expect(columns()).toEqual(all("wide"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("narrow window or touch: the widths open in place, Esc folds them before it closes the menu, and a reopened menu starts folded", async () => {
    stubLayoutTier("overlay");
    renderPage();
    await titleField();
    const menu = await openMenu();
    const item = within(menu).getByRole("menuitem", { name: "Width" });
    fireEvent.click(item);
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Full width" }));
    expect(columns()).toEqual(all("full"));
    fireEvent.keyDown(within(menu).getByRole("menuitemradio", { name: "Full width" }), { key: "Escape" });
    expect(within(menu).queryByRole("menuitemradio")).toBeNull();
    expect(item).toBeInTheDocument();
    fireEvent.click(item);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^References/ }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const again = await openMenu();
    expect(within(again).getByRole("menuitem", { name: "Width" })).toHaveAttribute("aria-expanded", "false");
  });

  it("switching between the two menu forms closes the menu", async () => {
    const pointer = mockWidePointer(false);
    renderPage();
    await titleField();
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Width" }));
    act(() => pointer.setWide(true));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("phone: no Width in the menu, as on a note", async () => {
    stubLayoutTier("phone");
    renderPage();
    await titleField();
    const menu = await openMenu();
    expect(within(menu).getByRole("menuitem", { name: /^References/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Width" })).toBeNull();
  });
});

describe("ChatPage: where answers look", () => {
  const all = () => screen.getByRole("button", { name: "Looking in: All notes" });
  const limited = () => screen.getByRole("button", { name: "Looking in: References only" });

  it("is there, disabled, before the conversation has loaded, and the question box has the same children after", async () => {
    conversations.set(CID, { id: CID, title: "Weekly plan", referencesOnly: true, messages: [] });
    const gate = deferred();
    contentHold = gate.promise;
    renderPage();
    await screen.findByRole("button", { name: "More" });
    const children = () => [...box().closest("form")!.querySelectorAll("button, textarea")];
    const before = children();
    expect(before).toEqual([screen.getByRole("button", { name: "Add references" }), box(), all(), screen.getByRole("button", { name: "Send" })]);
    expect(all()).toBeDisabled();
    await act(async () => gate.resolve());
    await titleField();
    expect(limited()).toBeEnabled();
    expect(children()).toEqual(before);
  });

  it("a question can't be sent before it is known where answers look; what was typed is sent after", async () => {
    conversations.set(CID, { id: CID, title: "Weekly plan", referencesOnly: true, messages: [] });
    const gate = deferred();
    contentHold = gate.promise;
    renderPage();
    fireEvent.change(await screen.findByRole("textbox", { name: "Ask a question…" }), { target: { value: "What changed?" } });
    expect(all()).toBeDisabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(asked).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await act(async () => gate.resolve());
    await titleField();
    expect(limited()).toBeEnabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(asked).toHaveLength(1));
  });

  it("changes at once, saves, says from when it counts, and keeps the new state after a reread", async () => {
    const { queryClient } = renderPage();
    await titleField();
    fireEvent.click(all());
    expect(limited()).toBeInTheDocument();
    await waitFor(() => expect(scopeSaves.map((s) => s.value)).toEqual([true]));
    expect(screen.queryByText(i18n.t("chat.scope.nowReferences"))).toBeNull();
    await scopeSaves[0]!.answer();
    expect(await screen.findByText("From the next question, answers look only in this conversation's references.")).toBeInTheDocument();
    await act(async () => queryClient.invalidateQueries({ queryKey: chatKeys.conversation(USER, CID) }));
    expect(limited()).toBeInTheDocument();
    fireEvent.click(limited());
    await waitFor(() => expect(scopeSaves).toHaveLength(2));
    await scopeSaves[1]!.answer();
    expect(await screen.findByText("From the next question, answers look in every note you can read.")).toBeInTheDocument();
  });

  it("a reread while a save is under way doesn't flip it back", async () => {
    const { queryClient } = renderPage();
    await titleField();
    fireEvent.click(all());
    await act(async () => queryClient.invalidateQueries({ queryKey: chatKeys.conversation(USER, CID) }));
    expect(queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation(USER, CID))!.referencesOnly).toBe(false);
    expect(limited()).toBeInTheDocument();
  });

  it("a save that fails puts it back and says so", async () => {
    renderPage();
    await titleField();
    fireEvent.click(all());
    await waitFor(() => expect(scopeSaves).toHaveLength(1));
    await scopeSaves[0]!.answer(false);
    expect(all()).toBeInTheDocument();
    expect(await screen.findByText("Couldn't change where this conversation looks. Try again.")).toBeInTheDocument();
  });

  it("three quick presses are saved one after another and only the last one is announced", async () => {
    renderPage();
    await titleField();
    fireEvent.click(all());
    fireEvent.click(limited());
    fireEvent.click(all());
    await waitFor(() => expect(scopeSaves).toHaveLength(1));
    await scopeSaves[0]!.answer();
    expect(screen.queryByText(i18n.t("chat.scope.nowReferences"))).toBeNull();
    await waitFor(() => expect(scopeSaves).toHaveLength(2));
    await scopeSaves[1]!.answer();
    await waitFor(() => expect(scopeSaves).toHaveLength(3));
    expect(limited()).toBeInTheDocument();
    await scopeSaves[2]!.answer();
    expect(scopeSaves.map((s) => s.value)).toEqual([true, false, true]);
    expect(limited()).toBeInTheDocument();
    expect(await screen.findByText(i18n.t("chat.scope.nowReferences"))).toBeInTheDocument();
    expect(screen.queryByText(i18n.t("chat.scope.nowAll"))).toBeNull();
  });

  it.each([
    ["saved", true, "chat.scope.nowReferences"],
    ["not saved", false, "chat.scope.failed"],
  ] as const)("%s after another conversation was opened, nothing is announced there", async (_name, ok, sentence) => {
    conversations.set(C2, { id: C2, title: "Second chat", referencesOnly: false, messages: [] });
    renderPage();
    await titleIs("Weekly plan");
    fireEvent.click(all());
    await waitFor(() => expect(scopeSaves).toHaveLength(1));
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Second chat/ }));
    await titleIs("Second chat");
    await scopeSaves[0]!.answer(ok);
    expect(all()).toBeInTheDocument();
    expect(screen.queryByText(i18n.t(sentence))).toBeNull();
  });

  it("works while an answer is being written", async () => {
    renderPage();
    const run = await ask("What changed?");
    await run.send(conversationEvent(), delta(1, "Text"));
    expect(all()).toBeEnabled();
    fireEvent.click(all());
    await waitFor(() => expect(scopeSaves).toHaveLength(1));
    expect(run.signal.aborted).toBe(false);
  });
});

describe("ChatPage: an upper-case id in the address", () => {
  it("is read as the lower-case id: the sidebar marks its row, and deleting that row leaves the page", async () => {
    renderPage(`/chat/${CID.toUpperCase()}`);
    const link = await within(sidebar()).findByRole("link", { name: /Weekly plan/ });
    await waitFor(() => expect(link).toHaveAttribute("aria-current", "page"));
    expect(location()).toBe(`/chat/${CID}`);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Delete ‹Weekly plan›" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: i18n.t("chat.delete.confirm") }));
    await waitFor(() => expect(location()).toBe("/"));
  });
});

describe("ChatPage: a question through the page", () => {
  it("save_failed: the streamed text stays with its sentence, and nothing is reread", async () => {
    renderPage();
    const run = await ask("What changed?");
    await run.send(conversationEvent(), delta(1, "Partial answer"));
    expect(await screen.findByText("Partial answer")).toBeInTheDocument();
    const reads = contentReads();
    await run.send(end({ messageId: null, status: "error", code: "save_failed" }));
    expect(await screen.findByText(i18n.t("chat.end.save_failed"))).toBeInTheDocument();
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    expect(contentReads()).toBe(reads);
  });

  it("an end that isn't complete is replaced by the stored answer", async () => {
    renderPage();
    const run = await ask("What changed?");
    await run.send(conversationEvent(), delta(1, "Streamed answer"));
    expect(await screen.findByText("Streamed answer")).toBeInTheDocument();
    conversations.set(CID, {
      id: CID,
      title: "What changed?",
      referencesOnly: false,
      messages: [message(UMID, "user", "What changed?"), message(AMID, "assistant", "Stored answer", { status: "stopped", code: "step_limit" })],
    });
    await run.send(end({ messageId: AMID, status: "stopped", code: "step_limit" }));
    expect(await screen.findByText("Stored answer")).toBeInTheDocument();
    expect(screen.queryByText("Streamed answer")).toBeNull();
    expect(screen.getByText(i18n.t("chat.end.step_limit"))).toBeInTheDocument();
  });

  it("keep-alive comment lines in the stream change nothing on screen", async () => {
    const script = (keepAlive: boolean) => {
      const chunks = [conversationEvent(), search(0), delta(1, "Answer text"), end({ messageId: null, status: "error", code: "save_failed" })];
      return keepAlive ? chunks.flatMap((c) => [KEEP_ALIVE, c]).concat(KEEP_ALIVE) : chunks;
    };
    const shown: string[] = [];
    for (const keepAlive of [false, true]) {
      asked = [];
      requests = [];
      renderPage();
      const run = await ask("What changed?");
      await run.send(...script(keepAlive));
      await screen.findByText(i18n.t("chat.end.save_failed"));
      shown.push(list().textContent ?? "");
      cleanup();
    }
    expect(shown[0]).toContain("Answer text");
    expect(shown[0]).toContain("Looked things up 1 time");
    expect(shown[1]).toBe(shown[0]);
  });

  it("Stop shows stopped first, then the stored answer once it is read", async () => {
    renderPage();
    const run = await ask("What changed?");
    await run.send(conversationEvent(), delta(1, "Partial answer"));
    expect(await screen.findByText("Partial answer")).toBeInTheDocument();
    conversations.set(CID, {
      id: CID,
      title: "What changed?",
      referencesOnly: false,
      messages: [message(UMID, "user", "What changed?"), message(AMID, "assistant", "Saved after the stop", { status: "stopped", code: "aborted" })],
    });
    const gate = deferred();
    contentHold = gate.promise;
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat.input.stop") }));
    expect(run.signal.aborted).toBe(true);
    await waitFor(() => expect(screen.getByRole("log").lastElementChild).toHaveTextContent(i18n.t("chat.answer.stopped")));
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    await act(async () => gate.resolve());
    expect(await screen.findByText("Saved after the stop")).toBeInTheDocument();
    expect(screen.queryByText("Partial answer")).toBeNull();
  });

  it("another conversation opens with its own empty input and no steps from the last one", async () => {
    conversations.set(C2, { id: C2, title: "Second chat", referencesOnly: false, messages: [] });
    renderPage();
    const run = await ask("What changed?");
    conversations.set(CID, {
      id: CID,
      title: "What changed?",
      referencesOnly: false,
      messages: [message(UMID, "user", "What changed?"), message(AMID, "assistant", "First answer")],
    });
    await run.send(conversationEvent(), search(0), delta(1, "First answer"), end({ messageId: AMID, status: "complete" }));
    expect(await screen.findByRole("log")).toBeInTheDocument();
    await waitFor(() => expect(box()).not.toBeDisabled());
    fireEvent.change(box(), { target: { value: "Unsent words" } });
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Second chat/ }));
    await waitFor(() => expect(location()).toBe(`/chat/${C2}`));
    await titleIs("Second chat");
    await waitFor(() => expect(box()).toHaveValue(""));
    expect(within(page()).queryByRole("log")).toBeNull();
    expect(within(page()).queryByText("First answer")).toBeNull();
    expect(within(page()).queryByText("What changed?")).toBeNull();
  });

  it("a question still answering in one conversation keeps going while another is open, and is there on return", async () => {
    conversations.set(C2, { id: C2, title: "Second chat", referencesOnly: false, messages: [] });
    renderPage();
    const run = await ask("What changed?");
    await run.send(conversationEvent(), delta(1, "Early words"));
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Second chat/ }));
    await titleIs("Second chat");
    expect(run.signal.aborted).toBe(false);
    await run.send(delta(1, " and late words"));
    fireEvent.click(within(sidebar()).getByRole("link", { name: /Weekly plan/ }));
    expect(await screen.findByText("Early words and late words")).toBeInTheDocument();
  });
});

describe("ChatPage: where the floating references panel starts", () => {
  function stubObserver(observed: Element[]) {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly cb: (entries: unknown[], observer: unknown) => void) {}
        observe(target: Element) {
          observed.push(target);
          this.cb([{ target, contentRect: { height: 57 } }], this);
        }
        unobserve() {}
        disconnect() {}
      },
    );
  }
  // The row is the only element above the title field with a style attribute (the panel width variable).
  const rowOf = (heading: HTMLElement) => heading.closest<HTMLElement>("[style]")!;

  it("the top bar is measured on a wrapper with no padding or border of its own", async () => {
    const observed: Element[] = [];
    stubObserver(observed);
    renderPage();
    const heading = await screen.findByDisplayValue("Weekly plan");
    await waitFor(() => expect(rowOf(heading).style.getPropertyValue("--note-header-h")).toBe("57px"));
    const target = observed.filter((el) => el.contains(heading)).find((el) => !observed.some((o) => o !== el && el.contains(o) && o.contains(heading)))!;
    expect(target.className).not.toMatch(/(^|\s)(p[xytblr]?-|border)/);
  });

  it("a conversation opened after a not-found one is measured again", async () => {
    stubObserver([]);
    renderPage(`/chat/${C2}`);
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Weekly plan/ }));
    const heading = await screen.findByDisplayValue("Weekly plan");
    await waitFor(() => expect(rowOf(heading).style.getPropertyValue("--note-header-h")).toBe("57px"));
  });
});

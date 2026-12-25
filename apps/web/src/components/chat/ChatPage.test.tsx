import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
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
import { ChatPage } from "./ChatPage";
import { ChatTabPanel } from "./ChatTabPanel";
import { getChatStore, type ChatStore } from "./store";

const USER = "alice";
const CID = "a1b2c3d4-1111-4111-8111-111111111111";
const C2 = "b2c3d4e5-2222-4222-8222-222222222222";
const UMID = "c3d4e5f6-3333-4333-8333-333333333333";
const AMID = "d4e5f6a7-4444-4444-8444-444444444444";

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000 };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000 };
const READING_UNAVAILABLE: ChatStatusDto = { enabled: true, available: false, reason: "reading_unavailable", questionMaxChars: 4000 };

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
        return json({ conversations: [...conversations.values()].map((c) => ({ id: c.id, title: c.title, updatedAt: new Date().toISOString() })) });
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
  useEffect(() => {
    visits.push(location.pathname);
  }, [location.key, location.pathname]);
  return <span data-testid="location">{location.pathname}</span>;
}

const DRAWER = { setOpen: () => {}, dock: () => {} };

function renderPage(path = `/chat/${CID}`) {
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
          </MemoryRouter>
        </SidebarDrawerContext.Provider>
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, queryClient, store };
}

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
  conversations = new Map([[CID, { id: CID, title: "Weekly plan", messages: [] }]]);
  references = [];
  referencesHold = null;
  contentHold = null;
  asked = [];
  requests = [];
  visits = [];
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
    expect(await screen.findByRole("heading", { level: 1, name: "Weekly plan" })).toBeInTheDocument();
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
    conversations.set(CID, { id: CID, title: "Weekly plan", messages: [message(UMID, "user", "Old question"), message(AMID, "assistant", "Old answer")] });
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
    await screen.findByRole("heading", { level: 1, name: "Weekly plan" });
    act(() => box().focus());
    expect(box()).toHaveFocus();
    const sentence = await rereadGone(queryClient);
    await waitFor(() => expect(sentence).toHaveFocus());
  });

  it("focus in the sidebar when a reread answers 404 stays there", async () => {
    const { queryClient } = renderPage();
    await screen.findByRole("heading", { level: 1, name: "Weekly plan" });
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
    await screen.findByRole("heading", { level: 1, name: "Weekly plan" });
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
    await screen.findByRole("heading", { level: 1, name: "Weekly plan" });
    act(() => box().focus());
    act(() => box().blur());
    const sentence = await rereadGone(queryClient);
    await waitFor(() => expect(sentence).toHaveFocus());
  });
});

describe("ChatPage: the top bar", () => {
  it("a title with line breaks is shown on one line", async () => {
    conversations.set(CID, { id: CID, title: "First line\nsecond line", messages: [] });
    renderPage();
    const heading = await screen.findByRole("heading", { level: 1 });
    await waitFor(() => expect(heading.textContent).toBe("First line second line"));
  });

  it("the references toggle has no number until the list arrives, then counts every row and opens and closes the panel", async () => {
    references = [
      { id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" },
      { id: "r-two", kind: "note", accessible: false },
    ];
    const gate = deferred();
    referencesHold = gate.promise;
    renderPage();
    const toggle = await screen.findByRole("button", { name: "References" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await act(async () => gate.resolve());
    await waitFor(() => expect(toggle).toHaveAccessibleName("References (2)"));
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const panel = await screen.findByTestId("references-panel");
    expect(await within(panel).findByText("One")).toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("640–1279: Esc inside the references panel closes it and focus goes back to the toggle", async () => {
    stubLayoutTier("overlay");
    references = [{ id: "r-one", kind: "note", accessible: true, noteId: "n-one", title: "One", path: "/n/alice/one" }];
    renderPage();
    const toggle = await screen.findByRole("button", { name: "References (1)" });
    fireEvent.click(toggle);
    const panel = await screen.findByTestId("references-panel");
    await within(panel).findByText("One");
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
    expect(toggle).toHaveFocus();
  });

  it("deleting from the top bar goes home once, replacing the page", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: i18n.t("chat.sidebar.delete") }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: i18n.t("chat.delete.confirm") }));
    await waitFor(() => expect(location()).toBe("/"));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(deletes()).toBe(1);
    expect(visits.filter((p) => p === "/")).toHaveLength(1);
    expect(screen.getByText("home")).toBeInTheDocument();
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
    expect(shown[0]).toContain("Searched “plan” — 2 notes");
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
    conversations.set(C2, { id: C2, title: "Second chat", messages: [] });
    renderPage();
    const run = await ask("What changed?");
    conversations.set(CID, {
      id: CID,
      title: "What changed?",
      messages: [message(UMID, "user", "What changed?"), message(AMID, "assistant", "First answer")],
    });
    await run.send(conversationEvent(), search(0), delta(1, "First answer"), end({ messageId: AMID, status: "complete" }));
    expect(await screen.findByRole("log")).toBeInTheDocument();
    await waitFor(() => expect(box()).not.toBeDisabled());
    fireEvent.change(box(), { target: { value: "Unsent words" } });
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Second chat/ }));
    await waitFor(() => expect(location()).toBe(`/chat/${C2}`));
    expect(await screen.findByRole("heading", { level: 1, name: "Second chat" })).toBeInTheDocument();
    await waitFor(() => expect(box()).toHaveValue(""));
    expect(within(page()).queryByRole("log")).toBeNull();
    expect(within(page()).queryByText("First answer")).toBeNull();
    expect(within(page()).queryByText("What changed?")).toBeNull();
  });

  it("a question still answering in one conversation keeps going while another is open, and is there on return", async () => {
    conversations.set(C2, { id: C2, title: "Second chat", messages: [] });
    renderPage();
    const run = await ask("What changed?");
    await run.send(conversationEvent(), delta(1, "Early words"));
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Second chat/ }));
    await screen.findByRole("heading", { level: 1, name: "Second chat" });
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
  // The row is the only element above the heading with a style attribute (the panel width variable).
  const rowOf = (heading: HTMLElement) => heading.closest<HTMLElement>("[style]")!;

  it("the top bar is measured on a wrapper with no padding or border of its own", async () => {
    const observed: Element[] = [];
    stubObserver(observed);
    renderPage();
    const heading = await screen.findByRole("heading", { level: 1, name: "Weekly plan" });
    await waitFor(() => expect(rowOf(heading).style.getPropertyValue("--note-header-h")).toBe("57px"));
    const target = observed.filter((el) => el.contains(heading)).find((el) => !observed.some((o) => o !== el && el.contains(o) && o.contains(heading)))!;
    expect(target.className).not.toMatch(/(^|\s)(p[xytblr]?-|border)/);
  });

  it("a conversation opened after a not-found one is measured again", async () => {
    stubObserver([]);
    renderPage(`/chat/${C2}`);
    expect(await screen.findByText(i18n.t("chat.page.notFound"))).toBeInTheDocument();
    fireEvent.click(await within(sidebar()).findByRole("link", { name: /Weekly plan/ }));
    const heading = await screen.findByRole("heading", { level: 1, name: "Weekly plan" });
    await waitFor(() => expect(rowOf(heading).style.getPropertyValue("--note-header-h")).toBe("57px"));
  });
});

import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import type { ChatConversationSummaryDto, ChatStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys, useChatStatus } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder, useChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { SidebarTabProvider, useSidebarTabActions } from "@/lib/sidebar-tab";
import { mockWidePointer } from "@/test/wide-pointer";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { createChatStore, type ChatStore } from "./store";
import { ChatTabPanel } from "./ChatTabPanel";
import { createAndOpenConversation } from "./start-conversation";

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const C3 = "33333333-3333-4333-8333-333333333333";
const HOUR = 3600 * 1000;

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const READING_UNAVAILABLE: ChatStatusDto = { enabled: true, available: false, reason: "reading_unavailable", questionMaxChars: 4000, answeringMax: 3 };
const NO_MODEL: ChatStatusDto = { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3 };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000, answeringMax: 3 };

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function summary(id: string, title: string | null, updatedAt = ago(HOUR + 60_000)): ChatConversationSummaryDto {
  return { id, title, updatedAt, unread: false };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (status: number, code: string) => json({ error: { code, message: code } }, status);
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

interface Call {
  method: string;
  url: string;
  body?: unknown;
}
type Handler = (call: Call) => Response | Promise<Response>;

let calls: Call[];

function stubFetch(handler: Handler): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) };
      calls.push(call);
      return handler(call);
    }),
  );
}

const LIST = "/api/ai/chat/conversations";
const count = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url).length;

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

function StatusProbe() {
  const status = useChatStatus(useChatHolder().userId);
  return <span data-testid="status-probe">{status.data === undefined ? "none" : "ok"}</span>;
}

function tree(holder: ChatHolder, queryClient: QueryClient, status: ChatStatusDto, path: string, extra?: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter initialEntries={[path]}>
          <SidebarTabProvider chatEnabled>
            <Routes>
              <Route
                path="*"
                element={
                  <>
                    <ChatTabPanel status={status} />
                    <LocationProbe />
                    {extra}
                  </>
                }
              />
            </Routes>
          </SidebarTabProvider>
        </MemoryRouter>
        <Toaster />
      </ChatHolderContext.Provider>
    </QueryClientProvider>
  );
}

function renderPanel(o: { status?: ChatStatusDto; path?: string; holder?: ChatHolder; extra?: ReactNode } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder = o.holder ?? createChatHolder("alice");
  const view = render(tree(holder, queryClient, o.status ?? ON, o.path ?? "/", o.extra));
  return { queryClient, holder, ...view };
}

const location = () => screen.getByTestId("location").textContent;
const rowLinks = () => screen.queryAllByRole("link");
const row = (id: string) => document.querySelector(`li[data-node-id="${id}"]`) as HTMLElement;
const titleOf = (id: string) => (row(id).querySelector(".truncate") as HTMLElement).textContent;

async function openDelete(title: string): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: `Delete ‹${title}›` }));
  return screen.findByRole("dialog");
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.setItem("sidebar.tab", "chat");
  dismissAllToasts();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  act(() => dismissAllToasts());
});

describe("ChatTabPanel list", () => {
  it("shows the conversations in the server's order, each title on one line, a missing title as New chat, and a relative time", async () => {
    stubFetch(() =>
      json({ conversations: [summary(C1, "Plan the\r\ntrip\nfor\rspring", ago(3 * HOUR + 60_000)), summary(C2, null, ago(2 * 24 * HOUR + HOUR))] }),
    );
    renderPanel();
    await screen.findByText("Plan the trip for spring", { normalizer: (s) => s });
    expect(rowLinks().map((link) => link.getAttribute("href"))).toEqual([`/chat/${C1}`, `/chat/${C2}`]);
    expect(titleOf(C1)).toBe("Plan the trip for spring");
    expect(titleOf(C2)).toBe("New chat");
    expect(within(row(C1)).getByText("3 hours ago")).toBeInTheDocument();
    expect(within(row(C2)).getByText("2 days ago")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete ‹Plan the trip for spring›" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete ‹New chat›" })).toBeInTheDocument();
  });

  it("marks the row of the conversation open in the page", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First"), summary(C2, "Second")] }));
    renderPanel({ path: `/chat/${C2}` });
    const second = await screen.findByRole("link", { name: /Second/ });
    expect(second).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: /First/ })).not.toHaveAttribute("aria-current");
  });

  it("opens a conversation when its row is clicked", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First")] }));
    renderPanel();
    fireEvent.click(await screen.findByRole("link", { name: /First/ }));
    expect(location()).toBe(`/chat/${C1}`);
  });

  it("marks the row whose question is being answered", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First"), summary(C2, "Second")] }));
    const holder = createChatHolder("alice");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
    holder.store = store;
    holder.abortRunning = () => store.abortRunning();
    render(tree(holder, queryClient, ON, "/"));
    await screen.findByRole("link", { name: /First/ });
    expect(screen.getByRole("link", { name: /First/ }).textContent).not.toContain("Answering…");
    act(() => store.ask(C1, "What changed?"));
    expect(screen.getByRole("link", { name: /First.*Answering…/ })).toBeInTheDocument();
    expect(row(C1).querySelector("[data-chat-running]")).not.toBeNull();
    expect(screen.getByRole("link", { name: /Second/ }).textContent).not.toContain("Answering…");
    expect(row(C2).querySelector("[data-chat-running]")).toBeNull();
  });

  it("marks every row whose question is being answered, and a stop clears only its own (#738)", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First"), summary(C2, "Second"), summary(C3, "Third")] }));
    const holder = createChatHolder("alice");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
    holder.store = store;
    holder.abortRunning = () => store.abortRunning();
    render(tree(holder, queryClient, ON, "/"));
    await screen.findByRole("link", { name: /First/ });
    act(() => {
      store.ask(C1, "What changed?");
      store.ask(C3, "And here?");
    });
    expect(screen.getByRole("link", { name: /First.*Answering…/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Third.*Answering…/ })).toBeInTheDocument();
    expect(row(C1).querySelector("[data-chat-running]")).not.toBeNull();
    expect(row(C3).querySelector("[data-chat-running]")).not.toBeNull();
    expect(row(C2).querySelector("[data-chat-running]")).toBeNull();
    act(() => store.stop(C1));
    expect(row(C1).querySelector("[data-chat-running]")).toBeNull();
    expect(row(C3).querySelector("[data-chat-running]")).not.toBeNull();
  });

  it("shows the relative time in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    stubFetch(() => json({ conversations: [summary(C1, "First", ago(3 * HOUR + 60_000))] }));
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    expect(within(row(C1)).getByText("3 小時前")).toBeInTheDocument();
  });

  it("keeps the rows when a later read of the list fails", async () => {
    let fails = false;
    stubFetch(() => (fails ? fail(500, "internal") : json({ conversations: [summary(C1, "First")] })));
    const { queryClient } = renderPanel();
    await screen.findByRole("link", { name: /First/ });
    fails = true;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: chatKeys.conversations("alice") });
    });
    expect(screen.getByRole("link", { name: /First/ })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the empty sentence when there is no conversation", async () => {
    stubFetch(() => json({ conversations: [] }));
    renderPanel();
    expect(await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.")).toBeInTheDocument();
  });

  it("shows a failed list with a retry that reads it again", async () => {
    let fails = true;
    stubFetch(() => (fails ? fail(500, "internal") : json({ conversations: [summary(C1, "First")] })));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Something went wrong. Please try again.")).toBeInTheDocument();
    fails = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: /First/ })).toBeInTheDocument();
    expect(count("GET", LIST)).toBe(2);
  });

  it("without the note editing service shows only that sentence, asks for no list and offers no New chat", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First")] }));
    renderPanel({ status: READING_UNAVAILABLE });
    expect(
      screen.getByText("This site's server runs without the note editing service, so chat can't read notes. Ask the site admin."),
    ).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
  });

  it("with no usable model still lists conversations; New chat is there but disabled, and says why", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First")] }));
    renderPanel({ status: NO_MODEL });
    expect(await screen.findByRole("link", { name: /First/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete ‹First›" })).toBeEnabled();
    const start = screen.getByRole("button", { name: "New chat (chat isn't available right now)" });
    expect(start).toHaveAttribute("aria-disabled", "true");
    expect(start).not.toHaveAttribute("title");
    fireEvent.click(start);
    await act(async () => {});
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("with no usable model and an empty list doesn't point to New chat", async () => {
    stubFetch(() => json({ conversations: [] }));
    renderPanel({ status: NO_MODEL });
    expect(await screen.findByText("Chat isn't available right now")).toBeInTheDocument();
    expect(screen.queryByText(/No conversations yet/)).toBeNull();
  });

  it("with chat turned off still lists conversations but offers no New chat", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First")] }));
    renderPanel({ status: OFF });
    expect(await screen.findByRole("link", { name: /First/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
  });

  it("keys the list by user: another holder asks again and never shows the first user's rows", async () => {
    const bobList = deferred<Response>();
    let user = "alice";
    stubFetch(() => (user === "alice" ? json({ conversations: [summary(C1, "Alice's question")] }) : bobList.promise));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(tree(createChatHolder("alice"), queryClient, ON, "/"));
    await screen.findByRole("link", { name: /Alice's question/ });
    user = "bob";
    view.rerender(tree(createChatHolder("bob"), queryClient, ON, "/"));
    await waitFor(() => expect(count("GET", LIST)).toBe(2));
    expect(screen.queryByText("Alice's question")).toBeNull();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    await act(async () => bobList.resolve(json({ conversations: [summary(C2, "Bob's question")] })));
    expect(await screen.findByRole("link", { name: /Bob's question/ })).toBeInTheDocument();
    expect(screen.queryByText("Alice's question")).toBeNull();
  });
});

describe("ChatTabPanel unread answers (#739)", () => {
  let visibility: DocumentVisibilityState;
  const unread = (id: string, title: string) => ({ ...summary(id, title), unread: true });
  const dot = (id: string, kind: "running" | "unread") => row(id).querySelector(`[data-chat-${kind}]`);
  const title = (id: string) => row(id).querySelector(".truncate") as HTMLElement;

  function expectUnread(id: string): void {
    const solid = dot(id, "unread");
    expect(solid).not.toBeNull();
    expect(solid).toHaveClass("size-2", "rounded-full", "bg-brand");
    expect(solid).not.toHaveClass("motion-safe:animate-pulse");
    expect(solid).toHaveAttribute("aria-hidden", "true");
    expect(dot(id, "running")).toBeNull();
    expect(title(id)).toHaveClass("font-semibold");
    expect(within(row(id)).getByText("New answer")).toHaveClass("sr-only");
  }

  function expectRead(id: string): void {
    expect(dot(id, "unread")).toBeNull();
    expect(title(id)).not.toHaveClass("font-semibold");
    expect(row(id).textContent).not.toContain("New answer");
  }

  function renderWithStore(path = "/") {
    const holder = createChatHolder("alice");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
    holder.store = store;
    holder.abortRunning = () => store.abortRunning();
    render(tree(holder, queryClient, ON, path));
    return store;
  }

  beforeEach(() => {
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  });

  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
  });

  it("an unread row has a solid dot, a bold title and says New answer after the time; a read row has none of them", async () => {
    stubFetch(() => json({ conversations: [unread(C1, "First"), summary(C2, "Second")] }));
    renderWithStore();
    expect(await screen.findByRole("link", { name: /^First.*1 hour ago.*New answer$/ })).toBeInTheDocument();
    expectUnread(C1);
    expectRead(C2);
    expect(dot(C2, "running")).toBeNull();
  });

  it("a row being answered has only the pulsing dot and says Answering…", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First")] }));
    const store = renderWithStore();
    await screen.findByRole("link", { name: /First/ });
    act(() => store.ask(C1, "What changed?"));
    expect(dot(C1, "running")).toHaveClass("size-1.5", "motion-safe:animate-pulse");
    expect(within(row(C1)).getByText("Answering…")).toHaveClass("sr-only");
    expectRead(C1);
  });

  it("a row both answered and unread has the pulsing dot only, a bold title, and both sentences", async () => {
    stubFetch(() => json({ conversations: [unread(C1, "First")] }));
    const store = renderWithStore();
    await screen.findByRole("link", { name: /First/ });
    act(() => store.ask(C1, "What changed?"));
    expect(dot(C1, "running")).not.toBeNull();
    expect(dot(C1, "unread")).toBeNull();
    expect(title(C1)).toHaveClass("font-semibold");
    expect(screen.getByRole("link", { name: /^First.*Answering….*New answer$/ })).toBeInTheDocument();
  });

  it("the open row is never drawn unread: its conversation's view counts it on screen", async () => {
    stubFetch(() => json({ conversations: [unread(C1, "First"), unread(C2, "Second")] }));
    const store = renderWithStore(`/chat/${C1}`);
    act(() => void store.showOnScreen(C1));
    expect(await screen.findByRole("link", { name: /First/ })).toHaveAttribute("aria-current", "page");
    expectRead(C1);
    expectUnread(C2);
  });

  it("a conversation on screen elsewhere (the panel beside a note) isn't drawn unread while the tab is visible, and is again once it leaves", async () => {
    visibility = "hidden";
    stubFetch(() => json({ conversations: [unread(C1, "First")] }));
    const store = renderWithStore();
    await screen.findByRole("link", { name: /First/ });
    let leave: () => void = () => undefined;
    act(() => {
      leave = store.showOnScreen(C1);
    });
    expectUnread(C1);
    act(() => {
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expectRead(C1);
    act(() => leave());
    expectUnread(C1);
  });

  it("shows the sentence in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    stubFetch(() => json({ conversations: [unread(C1, "First")] }));
    renderWithStore();
    expect(await screen.findByRole("link", { name: /^First.*有新回答$/ })).toBeInTheDocument();
  });

  describe("in select mode", () => {
    const box = (id: string) => row(id).querySelector('input[type="checkbox"]') as HTMLInputElement;

    async function enterSelect(): Promise<void> {
      await screen.findByRole("link", { name: /Second/ });
      fireEvent.click(within(document.querySelector("[data-sidebar-header]") as HTMLElement).getByRole("button", { name: "Select" }));
      await waitFor(() => expect(box(C1)).not.toBeNull());
    }

    it("an unread row keeps the solid dot and bold title; its checkbox is named by the title, the time and then New answer", async () => {
      mockWidePointer(true);
      stubFetch(() => json({ conversations: [unread(C1, "First"), summary(C2, "Second")] }));
      renderWithStore();
      await enterSelect();
      expectUnread(C1);
      expectRead(C2);
      expect(screen.getByRole("checkbox", { name: /^First.*1 hour ago.*New answer$/ })).toBe(box(C1));
      expect(screen.getByRole("checkbox", { name: /^Second.*1 hour ago$/ })).toBe(box(C2));
    });

    it("a row both answered and unread has the pulsing dot only, a bold title, and both sentences", async () => {
      mockWidePointer(true);
      stubFetch(() => json({ conversations: [unread(C1, "First"), summary(C2, "Second")] }));
      const store = renderWithStore();
      await enterSelect();
      act(() => store.ask(C1, "What changed?"));
      expect(dot(C1, "running")).not.toBeNull();
      expect(dot(C1, "unread")).toBeNull();
      expect(title(C1)).toHaveClass("font-semibold");
      expect(screen.getByRole("checkbox", { name: /^First.*Answering….*New answer$/ })).toBe(box(C1));
    });

    it("a conversation on screen isn't drawn unread there either", async () => {
      mockWidePointer(true);
      stubFetch(() => json({ conversations: [unread(C1, "First"), unread(C2, "Second")] }));
      const store = renderWithStore();
      await enterSelect();
      act(() => void store.showOnScreen(C1));
      expectRead(C1);
      expectUnread(C2);
    });

    it("deleting unread rows sends no read request", async () => {
      mockWidePointer(true);
      let reads = 0;
      stubFetch((call) => {
        if (call.method === "POST" && call.url === `${LIST}/delete`) return json({ deleted: (call.body as { ids: string[] }).ids, skipped: [] });
        return json({ conversations: reads++ === 0 ? [unread(C1, "First"), unread(C2, "Second")] : [unread(C2, "Second")] });
      });
      renderWithStore();
      await enterSelect();
      fireEvent.click(box(C1));
      fireEvent.click(within(document.querySelector("[data-sidebar-header]") as HTMLElement).getByRole("button", { name: "Delete" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("Deleted 1 conversation.")).toBeInTheDocument();
      await waitFor(() => expect(row(C1)).toBeNull());
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(calls.filter((c) => c.url.endsWith("/read"))).toEqual([]);
    });
  });
});

describe("ChatTabPanel New chat", () => {
  it("creates a conversation, reads the list again and opens the new one", async () => {
    let created = false;
    stubFetch(({ method }) => {
      if (method === "POST") {
        created = true;
        return json({ id: C3 }, 201);
      }
      return json({ conversations: created ? [summary(C3, null), summary(C1, "First")] : [summary(C1, "First")] });
    });
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(location()).toBe(`/chat/${C3}`));
    expect(count("POST", LIST)).toBe(1);
    expect(await screen.findByRole("link", { name: /New chat/ })).toHaveAttribute("aria-current", "page");
    expect(count("GET", LIST)).toBe(2);
  });

  it("is disabled while the request is in flight, so a second click sends nothing", async () => {
    const answer = deferred<Response>();
    stubFetch(({ method }) => (method === "POST" ? answer.promise : json({ conversations: [] })));
    renderPanel();
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    const button = screen.getByRole("button", { name: "New chat" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(count("POST", LIST)).toBe(1);
    await act(async () => answer.resolve(json({ id: C3 }, 201)));
    await waitFor(() => expect(location()).toBe(`/chat/${C3}`));
    expect(button).not.toBeDisabled();
  });

  it("joins an empty start already pending elsewhere: one create, one navigation", async () => {
    const answer = deferred<Response>();
    stubFetch(({ method }) => (method === "POST" ? answer.promise : json({ conversations: [] })));
    const { holder, queryClient } = renderPanel();
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    const navigate = vi.fn();
    const elsewhere = createAndOpenConversation({ holder, queryClient, navigate });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await act(async () => answer.resolve(json({ id: C3 }, 201)));
    expect(await elsewhere).toEqual({ ok: true, id: C3, opened: true });
    expect(count("POST", LIST)).toBe(1);
    expect(navigate).toHaveBeenCalledOnce();
    expect(location()).toBe("/");
  });

  it("leaves the failure of a start it joined to the caller that began it", async () => {
    const answer = deferred<Response>();
    stubFetch(({ method }) => (method === "POST" ? answer.promise : json({ conversations: [] })));
    const { holder, queryClient } = renderPanel();
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    const elsewhere = createAndOpenConversation({ holder, queryClient, navigate: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await act(async () => answer.resolve(fail(409, "conversation_limit")));
    expect(await elsewhere).toMatchObject({ ok: false, code: "conversation_limit" });
    await waitFor(() => expect(screen.getByRole("button", { name: "New chat" })).not.toBeDisabled());
    expect(screen.queryByText("You've reached the conversation limit. Delete an old conversation first.")).toBeNull();
  });

  it("while a start carrying a question is pending, New chat creates and opens a conversation of its own (#738)", async () => {
    const answer = deferred<Response>();
    let creates = 0;
    // The question's own request never answers: only the creates matter here.
    stubFetch(({ method, url }) =>
      method !== "POST" ? json({ conversations: [] }) : url !== LIST ? new Promise<Response>(() => undefined) : ++creates === 1 ? answer.promise : json({ id: C2 }, 201),
    );
    const { holder, queryClient } = renderPanel();
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    const elsewhere = createAndOpenConversation({ holder, queryClient, navigate: vi.fn() }, { question: "What changed?" });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(location()).toBe(`/chat/${C2}`));
    expect(count("POST", LIST)).toBe(2);
    await act(async () => answer.resolve(json({ id: C3 }, 201)));
    expect(await elsewhere).toEqual({ ok: true, id: C3, opened: true });
  });

  it("shows the conversation limit as a toast and stays where it is", async () => {
    stubFetch(({ method }) => (method === "POST" ? fail(409, "conversation_limit") : json({ conversations: [summary(C1, "First")] })));
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(await screen.findByText("You've reached the conversation limit. Delete an old conversation first.")).toBeInTheDocument();
    expect(location()).toBe("/");
  });

  it("shows other create failures as a toast: the rate limit by its sentence, a network error by the general one", async () => {
    let answer: () => Response = () => fail(429, "too_many_requests");
    stubFetch(({ method }) => (method === "POST" ? answer() : json({ conversations: [] })));
    renderPanel();
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(await screen.findByText("Too many requests. Please slow down.")).toBeInTheDocument();
    answer = () => {
      throw new TypeError("Failed to fetch");
    };
    await waitFor(() => expect(screen.getByRole("button", { name: "New chat" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(await screen.findByText("An unexpected error occurred.")).toBeInTheDocument();
    expect(location()).toBe("/");
  });

  it("a 404 (chat just turned off) reads the status again instead of showing an error", async () => {
    stubFetch(({ method, url }) => {
      if (url === "/api/ai/chat/status") return json(ON);
      return method === "POST" ? fail(404, "not_found") : json({ conversations: [] });
    });
    renderPanel({ extra: <StatusProbe /> });
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    await waitFor(() => expect(screen.getByTestId("status-probe")).toHaveTextContent("ok"));
    expect(count("GET", "/api/ai/chat/status")).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(count("GET", "/api/ai/chat/status")).toBe(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "New chat" })).not.toBeDisabled());
    expect(screen.queryByText("We couldn't find what you were looking for.")).toBeNull();
    expect(screen.queryByText("An unexpected error occurred.")).toBeNull();
    expect(location()).toBe("/");
  });
});

describe("ChatTabPanel delete", () => {
  function stubWithDelete(deleteAnswer: () => Response | Promise<Response>) {
    let deleted = false;
    stubFetch(({ method }) => {
      if (method === "DELETE") {
        return Promise.resolve(deleteAnswer()).then((response) => {
          if (response.status === 204 || response.status === 404) deleted = true;
          return response;
        });
      }
      return json({ conversations: deleted ? [summary(C2, "Second")] : [summary(C1, "First"), summary(C2, "Second")] });
    });
  }

  it("asks first, then deletes and reads the list again", async () => {
    stubWithDelete(() => new Response(null, { status: 204 }));
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    const dialog = await openDelete("First");
    expect(within(dialog).getByText("Delete this conversation?")).toBeInTheDocument();
    expect(count("DELETE", `${LIST}/${C1}`)).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: /First/ })).toBeNull());
    expect(count("DELETE", `${LIST}/${C1}`)).toBe(1);
    expect(count("GET", LIST)).toBe(2);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(location()).toBe("/");
  });

  it("forgets the deleted conversation's unsent text", async () => {
    stubWithDelete(() => new Response(null, { status: 204 }));
    const { holder } = renderPanel();
    await screen.findByRole("link", { name: /First/ });
    const attached = holder.store as ChatStore;
    act(() => attached.setDraft(C1, "half a question"));
    fireEvent.click(within(await openDelete("First")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(attached.getSnapshot().drafts[C1]).toBeUndefined());
  });

  it("deleting the open conversation goes to the home page", async () => {
    stubWithDelete(() => new Response(null, { status: 204 }));
    renderPanel({ path: `/chat/${C1}` });
    await screen.findByRole("link", { name: /First/ });
    fireEvent.click(within(await openDelete("First")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(location()).toBe("/"));
  });

  it("deleting another conversation stays on the open one", async () => {
    stubWithDelete(() => new Response(null, { status: 204 }));
    renderPanel({ path: `/chat/${C2}` });
    await screen.findByRole("link", { name: /First/ });
    fireEvent.click(within(await openDelete("First")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: /First/ })).toBeNull());
    // The dialog closes only after the delete has finished, navigation included.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(location()).toBe(`/chat/${C2}`);
  });

  it("a conversation still being answered shows the busy message and stays", async () => {
    stubWithDelete(() => fail(409, "chat_busy"));
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    fireEvent.click(within(await openDelete("First")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("This conversation is still being answered or condensed. Wait for it to finish; an answer can also be stopped.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /First/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a 404 counts as already deleted", async () => {
    stubWithDelete(() => fail(404, "not_found"));
    renderPanel({ path: `/chat/${C1}` });
    await screen.findByRole("link", { name: /First/ });
    fireEvent.click(within(await openDelete("First")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(location()).toBe("/"));
    expect(screen.queryByRole("link", { name: /First/ })).toBeNull();
    expect(screen.queryByText("We couldn't find what you were looking for.")).toBeNull();
  });

  it("after a delete, focus goes to the list rather than the removed row's button", async () => {
    stubWithDelete(() => new Response(null, { status: 204 }));
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    fireEvent.click(within(await openDelete("First")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.querySelector("[data-sidebar-list]")).toHaveFocus());
  });

  it("cancelling sends nothing and gives focus back to the row's button", async () => {
    stubWithDelete(() => new Response(null, { status: 204 }));
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    const dialog = await openDelete("First");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete ‹First›" })).toHaveFocus());
  });
});

describe("ChatTabPanel select mode", () => {
  const BATCH = `${LIST}/delete`;
  const THREE = [summary(C1, "First"), summary(C2, "Second"), summary(C3, "Third")];
  const box = (id: string) => row(id).querySelector('input[type="checkbox"]') as HTMLInputElement;
  const header = () => document.querySelector("[data-sidebar-header]") as HTMLElement;
  const selectButton = () => within(header()).getByRole("button", { name: "Select", hidden: true });
  const listEl = () => document.querySelector("[data-sidebar-list]") as HTMLElement;
  const posts = () => calls.filter((c) => c.method === "POST" && c.url === BATCH).map((c) => c.body);
  const result = (deleted: string[], skipped: Array<{ id: string; reason: "chat_busy" | "not_found" }> = []) => json({ deleted, skipped });

  /** The first list read answers THREE; later reads answer `later` (held when it is a promise). */
  function stubSelect(answer: (ids: string[]) => Response | Promise<Response>, later: () => Response | Promise<Response> = () => json({ conversations: THREE })) {
    let reads = 0;
    stubFetch((call) => {
      if (call.method === "POST" && call.url === BATCH) return answer((call.body as { ids: string[] }).ids);
      reads += 1;
      return reads === 1 ? json({ conversations: THREE }) : later();
    });
  }

  function TabSwitch() {
    const { showTab } = useSidebarTabActions();
    return (
      <button type="button" onClick={() => showTab("recent", { reveal: false })}>
        switch-tab
      </button>
    );
  }

  function BackButton() {
    const navigate = useNavigate();
    return (
      <button type="button" onClick={() => void navigate(-1)}>
        back
      </button>
    );
  }

  async function enterSelect(): Promise<void> {
    await screen.findByRole("link", { name: /Third/ });
    fireEvent.click(selectButton());
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the header holds Select, then New chat", async () => {
    stubFetch(() => json({ conversations: THREE }));
    renderPanel();
    await screen.findByRole("link", { name: /First/ });
    expect(within(header()).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Select", "New chat"]);
    expect(selectButton()).toHaveAttribute("data-sidebar-select");
  });

  it("a row whose question is being answered keeps its dot and its Answering… text in select mode", async () => {
    stubFetch(() => json({ conversations: THREE }));
    const holder = createChatHolder("alice");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
    holder.store = store;
    holder.abortRunning = () => store.abortRunning();
    render(tree(holder, queryClient, ON, "/"));
    await enterSelect();
    act(() => store.ask(C1, "What changed?"));
    expect(screen.getByRole("checkbox", { name: /First.*Answering…/ })).toBe(box(C1));
    expect(row(C1).querySelector("[data-chat-running]")).not.toBeNull();
    expect(screen.getByRole("checkbox", { name: /Second/ }).closest("li")!.textContent).not.toContain("Answering…");
    expect(row(C2).querySelector("[data-chat-running]")).toBeNull();
    act(() => store.ask(C3, "And here?"));
    expect(screen.getByRole("checkbox", { name: /Third.*Answering…/ })).toBe(box(C3));
    expect(row(C1).querySelector("[data-chat-running]")).not.toBeNull();
    expect(row(C2).querySelector("[data-chat-running]")).toBeNull();
  });

  it("Select is disabled while the list loads and while it is empty", async () => {
    const first = deferred<Response>();
    stubFetch(() => first.promise);
    renderPanel();
    expect(selectButton()).toBeDisabled();
    await act(async () => first.resolve(json({ conversations: [] })));
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    expect(selectButton()).toBeDisabled();
  });

  it("wide: entering focuses ✕; rows become checkboxes with no link or delete button; Shift+click ticks a range; the select-all box ticks and clears all", async () => {
    mockWidePointer(true);
    stubFetch(() => json({ conversations: THREE }));
    renderPanel();
    await enterSelect();
    await waitFor(() => expect(screen.getByRole("button", { name: "Exit selection" })).toHaveFocus());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(count("GET", LIST)).toBe(1);
    expect(rowLinks()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Delete ‹/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
    expect(within(header()).getByText("0 selected")).toBeInTheDocument();
    fireEvent.click(box(C1));
    fireEvent.click(box(C3), { shiftKey: true });
    expect([box(C1).checked, box(C2).checked, box(C3).checked]).toEqual([true, true, true]);
    expect(within(header()).getByText("3 selected")).toBeInTheDocument();
    const all = within(header()).getByRole("checkbox", { name: "Select all" });
    expect(all).toBeChecked();
    fireEvent.click(all);
    expect([box(C1).checked, box(C2).checked, box(C3).checked]).toEqual([false, false, false]);
    fireEvent.click(all);
    expect(within(header()).getByText("3 selected")).toBeInTheDocument();
    fireEvent.click(box(C2));
    expect(within(header()).getByText("2 selected")).toBeInTheDocument();
  });

  it("narrow: entering focuses Done; the header has the count, Select all and Done but no Delete (that is in the footer)", async () => {
    mockWidePointer(false);
    stubFetch(() => json({ conversations: THREE }));
    renderPanel();
    await enterSelect();
    await waitFor(() => expect(screen.getByRole("button", { name: "Done" })).toHaveFocus());
    expect(within(header()).queryByRole("button", { name: "Delete" })).toBeNull();
    fireEvent.click(within(header()).getByRole("button", { name: "Select all" }));
    expect(within(header()).getByText("3 selected")).toBeInTheDocument();
    fireEvent.click(within(header()).getByRole("button", { name: "Deselect all" }));
    expect(within(header()).getByText("0 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(selectButton()).toHaveFocus());
    expect(rowLinks()).toHaveLength(3);
  });

  it("crossing the wide/narrow breakpoint while selecting keeps the ticks and moves the focus from ✕ to Done and back", async () => {
    const pointer = mockWidePointer(true);
    stubFetch(() => json({ conversations: THREE }));
    renderPanel();
    await enterSelect();
    await waitFor(() => expect(screen.getByRole("button", { name: "Exit selection" })).toHaveFocus());
    fireEvent.click(box(C2));
    act(() => pointer.setWide(false));
    expect(screen.getByRole("button", { name: "Done" })).toHaveFocus();
    expect(box(C2).checked).toBe(true);
    act(() => pointer.setWide(true));
    expect(screen.getByRole("button", { name: "Exit selection" })).toHaveFocus();
  });

  it("Esc ends select mode and puts the focus on Select", async () => {
    mockWidePointer(true);
    stubFetch(() => json({ conversations: THREE }));
    renderPanel();
    await enterSelect();
    fireEvent.click(box(C1));
    fireEvent.keyDown(box(C1), { key: "Escape" });
    await waitFor(() => expect(selectButton()).toHaveFocus());
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it("switching to another tab ends select mode", async () => {
    mockWidePointer(true);
    stubFetch(() => json({ conversations: THREE }));
    renderPanel({ extra: <TabSwitch /> });
    await enterSelect();
    fireEvent.click(box(C1));
    fireEvent.click(screen.getByRole("button", { name: "switch-tab" }));
    await waitFor(() => expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0));
    expect(rowLinks()).toHaveLength(3);
  });

  it("wide Delete is disabled at 0; it asks with the count, then sends the ticked ids in list order", async () => {
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    renderPanel();
    await enterSelect();
    const del = within(header()).getByRole("button", { name: "Delete" });
    expect(del).toBeDisabled();
    fireEvent.click(box(C3));
    fireEvent.click(box(C1));
    fireEvent.click(del);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete 2 conversations?")).toBeInTheDocument();
    expect(within(dialog).getByText("Their questions, answers and changes you haven't applied are deleted; the notes, files and links in their references aren't touched.")).toBeInTheDocument();
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(posts()).toEqual([{ ids: [C1, C3] }]));
  });

  it("one conversation: the question reads in the singular", async () => {
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    renderPanel();
    await enterSelect();
    fireEvent.click(box(C2));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    expect(within(await screen.findByRole("dialog")).getByText("Delete 1 conversation?")).toBeInTheDocument();
  });

  it("after a delete: select mode ends, the deleted rows and the ones already gone leave at once, the busy one stays, the focus is on the list, and a toast counts them, reporting only the busy one as not deleted", async () => {
    mockWidePointer(true);
    const refetch = deferred<Response>();
    stubSelect(() => result([C1], [{ id: C2, reason: "not_found" }, { id: C3, reason: "chat_busy" }]), () => refetch.promise);
    renderPanel();
    await enterSelect();
    fireEvent.click(within(header()).getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted 2 conversations.")).toBeInTheDocument();
    expect(screen.getByText("1 conversation is still being answered or condensed and wasn't deleted.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(rowLinks().map((link) => link.getAttribute("href"))).toEqual([`/chat/${C3}`]);
    await waitFor(() => expect(listEl()).toHaveFocus());
    await act(async () => refetch.resolve(json({ conversations: [summary(C3, "Third")] })));
  });

  it("a conversation that was already gone counts as deleted: no sentence about one still being answered", async () => {
    mockWidePointer(true);
    stubSelect(() => result([C1], [{ id: C2, reason: "not_found" }]));
    renderPanel();
    await enterSelect();
    fireEvent.click(box(C1));
    fireEvent.click(box(C2));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted 2 conversations.")).toBeInTheDocument();
    expect(screen.queryByText(/still being answered/)).toBeNull();
  });

  it("forgets the unsent text of each deleted conversation and of each one already gone", async () => {
    mockWidePointer(true);
    stubSelect(() => result([C1], [{ id: C2, reason: "not_found" }]));
    const { holder, queryClient } = renderPanel();
    await enterSelect();
    const store = holder.store as ChatStore;
    act(() => {
      store.setDraft(C1, "half a question");
      store.setDraft(C2, "another half");
      store.setDraft(C3, "kept");
    });
    queryClient.setQueryData(chatKeys.conversation("alice", C2), { id: C2, title: "Second", referencesOnly: false, messages: [] });
    fireEvent.click(box(C1));
    fireEvent.click(box(C2));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await screen.findByText("Deleted 2 conversations.");
    expect(store.getSnapshot().drafts[C1]).toBeUndefined();
    expect(store.getSnapshot().drafts[C2]).toBeUndefined();
    expect(store.getSnapshot().drafts[C3]).toBe("kept");
    expect(queryClient.getQueryData(chatKeys.conversation("alice", C2))).toBeUndefined();
  });

  it("deleting the open conversation goes to the home page in its place, so Back doesn't return to it", async () => {
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    renderPanel({ path: `/chat/${C2}`, extra: <BackButton /> });
    await enterSelect();
    fireEvent.click(box(C2));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(location()).toBe("/"));
    fireEvent.click(screen.getByRole("button", { name: "back" }));
    await act(async () => {});
    expect(location()).toBe("/");
  });

  it("deleting others stays on the open conversation", async () => {
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    renderPanel({ path: `/chat/${C2}` });
    await enterSelect();
    fireEvent.click(box(C1));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await screen.findByText("Deleted 1 conversation.");
    expect(location()).toBe(`/chat/${C2}`);
  });

  it("a refused request: a toast says why, select mode and the ticks stay, and the focus goes back to Delete", async () => {
    mockWidePointer(true);
    stubSelect(() => fail(429, "too_many_requests"));
    renderPanel();
    await enterSelect();
    fireEvent.click(box(C1));
    const del = within(header()).getByRole("button", { name: "Delete" });
    fireEvent.click(del);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Too many requests. Please slow down.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(box(C1).checked).toBe(true);
    await waitFor(() => expect(del).toHaveFocus());
  });

  it("cancelling sends nothing and gives the focus back to Delete", async () => {
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    renderPanel();
    await enterSelect();
    fireEvent.click(box(C1));
    const del = within(header()).getByRole("button", { name: "Delete" });
    fireEvent.click(del);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts()).toEqual([]);
    expect(box(C1).checked).toBe(true);
    await waitFor(() => expect(del).toHaveFocus());
  });

  it("when the ticked conversations left the list while the dialog was open, confirming sends nothing and just closes it", async () => {
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    const { queryClient } = renderPanel();
    await enterSelect();
    fireEvent.click(box(C1));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    act(() => queryClient.setQueryData(chatKeys.conversations("alice"), [summary(C2, "Second")]));
    await waitFor(() => expect(row(C1)).toBeNull());
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts()).toEqual([]);
    expect(screen.queryByText(/^Deleted /)).toBeNull();
  });

  it("Esc in the confirm dialog only closes it: select mode and the ticks stay", async () => {
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    renderPanel();
    await enterSelect();
    fireEvent.click(box(C1));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(within(dialog).getByRole("button", { name: "Cancel" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(box(C1).checked).toBe(true);
    expect(posts()).toEqual([]);
  });

  it("while the request is out the dialog can't be dismissed, and a second confirm sends nothing more", async () => {
    mockWidePointer(true);
    const answer = deferred<Response>();
    stubSelect(() => answer.promise);
    renderPanel();
    await enterSelect();
    fireEvent.click(box(C1));
    fireEvent.click(within(header()).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Delete" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled());
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await act(async () => answer.resolve(result([C1])));
    await screen.findByText("Deleted 1 conversation.");
    expect(posts()).toHaveLength(1);
  });

  it("Traditional Chinese: the count and the question count conversations with 條", async () => {
    await i18n.changeLanguage("zh-TW");
    mockWidePointer(true);
    stubSelect((ids) => result(ids));
    renderPanel();
    await screen.findByRole("link", { name: /Third/ });
    fireEvent.click(within(header()).getByRole("button", { name: "選取" }));
    fireEvent.click(box(C1));
    fireEvent.click(box(C2));
    expect(within(header()).getByText("已選 2 條")).toBeInTheDocument();
    fireEvent.click(within(header()).getByRole("button", { name: "刪除" }));
    expect(within(await screen.findByRole("dialog")).getByText("刪除 2 條對話？")).toBeInTheDocument();
  });
});

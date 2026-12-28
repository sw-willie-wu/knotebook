import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { ChatStatusDto, ChatConversationSummaryDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { createChatStore } from "./store";
import { ChatNoteList } from "./ChatNoteList";

const NOTE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const C3 = "33333333-3333-4333-8333-333333333333";
const HOUR = 3600 * 1000;
const EMPTY = "This note isn't in any of your conversations yet. Start one and this note is added to its references.";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const summary = (id: string, title: string | null, updatedAt = ago(HOUR + 60_000)): ChatConversationSummaryDto => ({ id, title, updatedAt, unread: false });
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
  body: string | undefined;
}
let calls: Call[];

function stubFetch(handler: (call: Call) => Response | Promise<Response>): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input), body: typeof init?.body === "string" ? init.body : undefined };
      calls.push(call);
      return handler(call);
    }),
  );
}

const LIST = "/api/ai/chat/conversations";
const NOTE_LIST = `${LIST}?note=${NOTE}`;
const count = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url).length;

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

interface Props {
  onPick?: (id: string) => void;
  onCreated?: (id: string) => void;
  status?: ChatStatusDto;
}

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };

function tree(holder: ChatHolder, queryClient: QueryClient, props: Props = {}) {
  return (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter initialEntries={["/notes/n"]}>
          <Routes>
            <Route
              path="*"
              element={
                <>
                  <ChatNoteList noteId={NOTE} status={props.status ?? ON} onPick={props.onPick ?? (() => {})} onCreated={props.onCreated ?? (() => {})} />
                  <LocationProbe />
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </ChatHolderContext.Provider>
    </QueryClientProvider>
  );
}

function renderList(props: Props = {}, holder: ChatHolder = createChatHolder("alice")) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(tree(holder, queryClient, props));
  return { queryClient, holder, ...view };
}

const row = (id: string) => document.querySelector(`li[data-node-id="${id}"]`) as HTMLElement;
const titleOf = (id: string) => (row(id).querySelector(".truncate") as HTMLElement).textContent;
const newChat = () => screen.getByRole("button", { name: "New chat" });

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ChatNoteList list", () => {
  it("asks for this note's conversations and shows them in the server's order, one line each, a missing title as New chat, with a relative time", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "Plan the\r\ntrip\nfor\rspring", ago(3 * HOUR + 60_000)), summary(C2, null, ago(2 * 24 * HOUR + HOUR))] }));
    renderList();
    await screen.findByText("Plan the trip for spring", { normalizer: (s) => s });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${NOTE_LIST}`]);
    expect([...document.querySelectorAll("li[data-node-id]")].map((li) => li.getAttribute("data-node-id"))).toEqual([C1, C2]);
    expect(titleOf(C1)).toBe("Plan the trip for spring");
    expect(titleOf(C2)).toBe("New chat");
    expect(within(row(C1)).getByText("3 hours ago")).toBeInTheDocument();
    expect(within(row(C2)).getByText("2 days ago")).toBeInTheDocument();
  });

  it("while chat can't answer, an empty list doesn't say to start a conversation", async () => {
    stubFetch(() => json({ conversations: [] }));
    renderList({ status: { ...ON, available: false, reason: "no_model" } });
    expect(await screen.findByText("Chat isn't available right now")).toBeInTheDocument();
    expect(screen.queryByText(/Start one/)).toBeNull();
  });

  it("each row is a button with no delete; picking one calls onPick and does not navigate", async () => {
    const onPick = vi.fn();
    stubFetch(() => json({ conversations: [summary(C1, "First"), summary(C2, "Second")] }));
    renderList({ onPick });
    const second = await screen.findByRole("button", { name: /Second/ });
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
    fireEvent.click(second);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(C2);
    expect(screen.getByTestId("location")).toHaveTextContent("/notes/n");
  });

  it("marks the row whose question is being answered", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First"), summary(C2, "Second")] }));
    const holder = createChatHolder("alice");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
    holder.store = store;
    holder.abortRunning = () => store.abortRunning();
    render(tree(holder, queryClient));
    await screen.findByRole("button", { name: /First/ });
    expect(screen.getByRole("button", { name: /First/ }).textContent).not.toContain("Answering…");
    act(() => store.ask(C1, "What changed?"));
    expect(screen.getByRole("button", { name: /First.*Answering…/ })).toBeInTheDocument();
    expect(within(row(C1)).getByText("Answering…")).toHaveClass("sr-only");
    expect(row(C1).querySelector("[data-chat-running]")).not.toBeNull();
    expect(row(C1).querySelector("[data-chat-unread]")).toBeNull();
    expect(screen.getByRole("button", { name: /Second/ }).textContent).not.toContain("Answering…");
    expect(row(C2).querySelector("[data-chat-running]")).toBeNull();
  });

  it("marks every row whose question is being answered, and a stop clears only its own (#738)", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First"), summary(C2, "Second"), summary(C3, "Third")] }));
    const holder = createChatHolder("alice");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
    holder.store = store;
    holder.abortRunning = () => store.abortRunning();
    render(tree(holder, queryClient));
    await screen.findByRole("button", { name: /First/ });
    act(() => {
      store.ask(C1, "What changed?");
      store.ask(C3, "And here?");
    });
    expect(screen.getByRole("button", { name: /First.*Answering…/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Third.*Answering…/ })).toBeInTheDocument();
    expect(row(C1).querySelector("[data-chat-running]")).not.toBeNull();
    expect(row(C3).querySelector("[data-chat-running]")).not.toBeNull();
    expect(row(C2).querySelector("[data-chat-running]")).toBeNull();
    act(() => store.stop(C1));
    expect(row(C1).querySelector("[data-chat-running]")).toBeNull();
    expect(row(C3).querySelector("[data-chat-running]")).not.toBeNull();
  });

  describe("unread answers (#739)", () => {
    let visibility: DocumentVisibilityState;
    const unread = (id: string, title: string) => ({ ...summary(id, title), unread: true });
    const dot = (id: string, kind: "running" | "unread") => row(id).querySelector(`[data-chat-${kind}]`);
    const title = (id: string) => row(id).querySelector(".truncate") as HTMLElement;

    function renderWithStore() {
      const holder = createChatHolder("alice");
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
      holder.store = store;
      holder.abortRunning = () => store.abortRunning();
      render(tree(holder, queryClient));
      return store;
    }

    beforeEach(() => {
      visibility = "visible";
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    });

    afterEach(() => {
      Reflect.deleteProperty(document, "visibilityState");
    });

    it("an unread row has a solid dot, a bold title and says New answer; a read row has none of them", async () => {
      stubFetch(() => json({ conversations: [unread(C1, "First"), summary(C2, "Second")] }));
      renderList();
      expect(await screen.findByRole("button", { name: /^First.*1 hour ago.*New answer$/ })).toBeInTheDocument();
      expect(dot(C1, "unread")).toHaveClass("size-2", "rounded-full", "bg-brand");
      expect(dot(C1, "unread")).not.toHaveClass("motion-safe:animate-pulse");
      expect(dot(C1, "running")).toBeNull();
      expect(title(C1)).toHaveClass("font-semibold");
      expect(within(row(C1)).getByText("New answer")).toHaveClass("sr-only");
      expect(dot(C2, "unread")).toBeNull();
      expect(title(C2)).not.toHaveClass("font-semibold");
      expect(row(C2).textContent).not.toContain("New answer");
    });

    it("a row both answered and unread has the pulsing dot only, a bold title, and both sentences", async () => {
      stubFetch(() => json({ conversations: [unread(C1, "First")] }));
      const store = renderWithStore();
      await screen.findByRole("button", { name: /First/ });
      act(() => store.ask(C1, "What changed?"));
      expect(dot(C1, "running")).not.toBeNull();
      expect(dot(C1, "unread")).toBeNull();
      expect(title(C1)).toHaveClass("font-semibold");
      expect(screen.getByRole("button", { name: /^First.*Answering….*New answer$/ })).toBeInTheDocument();
    });

    it("a conversation on screen isn't drawn unread, and is again once it leaves", async () => {
      stubFetch(() => json({ conversations: [unread(C1, "First"), unread(C2, "Second")] }));
      const store = renderWithStore();
      await screen.findByRole("button", { name: /First/ });
      let leave: () => void = () => undefined;
      act(() => {
        leave = store.showOnScreen(C1);
      });
      expect(dot(C1, "unread")).toBeNull();
      expect(title(C1)).not.toHaveClass("font-semibold");
      expect(dot(C2, "unread")).not.toBeNull();
      act(() => leave());
      expect(dot(C1, "unread")).not.toBeNull();
    });
  });

  it("shows Loading while the list is on its way", async () => {
    const answer = deferred<Response>();
    stubFetch(() => answer.promise);
    renderList();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    await act(async () => answer.resolve(json({ conversations: [] })));
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("shows the empty sentence when no conversation has this note", async () => {
    stubFetch(() => json({ conversations: [] }));
    renderList();
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(newChat()).toBeInTheDocument();
  });

  it("a 404 (the note went away or became unreadable) shows the general error with a retry that asks again", async () => {
    let fails = true;
    stubFetch(() => (fails ? fail(404, "not_found") : json({ conversations: [summary(C1, "First")] })));
    renderList();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("An unexpected error occurred.")).toBeInTheDocument();
    expect(screen.queryByText("We couldn't find what you were looking for.")).toBeNull();
    fails = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /First/ })).toBeInTheDocument();
    expect(count("GET", NOTE_LIST)).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a network failure shows the same error and retry", async () => {
    stubFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(tree(createChatHolder("alice"), queryClient));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("An unexpected error occurred.")).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("keys the list by user: another holder asks again and never shows the first user's rows", async () => {
    const bobList = deferred<Response>();
    let user = "alice";
    stubFetch(() => (user === "alice" ? json({ conversations: [summary(C1, "Alice's question")] }) : bobList.promise));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(tree(createChatHolder("alice"), queryClient));
    await screen.findByRole("button", { name: /Alice's question/ });
    user = "bob";
    view.rerender(tree(createChatHolder("bob"), queryClient));
    await waitFor(() => expect(count("GET", NOTE_LIST)).toBe(2));
    expect(screen.queryByText("Alice's question")).toBeNull();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    await act(async () => bobList.resolve(json({ conversations: [summary(C2, "Bob's question")] })));
    expect(await screen.findByRole("button", { name: /Bob's question/ })).toBeInTheDocument();
    expect(screen.queryByText("Alice's question")).toBeNull();
  });
});

describe("ChatNoteList New chat", () => {
  it("creates a conversation with this note, reads the list again and hands over the new id", async () => {
    const onCreated = vi.fn();
    let created = false;
    stubFetch(({ method }) => {
      if (method === "POST") {
        created = true;
        return json({ id: C3 }, 201);
      }
      return json({ conversations: created ? [summary(C3, null), summary(C1, "First")] : [summary(C1, "First")] });
    });
    renderList({ onCreated });
    await screen.findByRole("button", { name: /First/ });
    fireEvent.click(newChat());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(C3));
    expect(onCreated).toHaveBeenCalledTimes(1);
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.url)).toEqual([LIST]);
    expect(JSON.parse(posts[0]!.body!)).toEqual({ note_id: NOTE });
    expect(count("GET", NOTE_LIST)).toBe(2);
    expect(await screen.findByRole("button", { name: /New chat.*ago/ })).toBeInTheDocument();
  });

  it("sends one request for a quick double click and is disabled while it is in flight", async () => {
    const answer = deferred<Response>();
    const onCreated = vi.fn();
    stubFetch(({ method }) => (method === "POST" ? answer.promise : json({ conversations: [] })));
    renderList({ onCreated });
    await screen.findByText(EMPTY);
    const button = newChat();
    // Both clicks before React renders again, so the button isn't disabled yet for the second.
    await act(async () => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(button).toBeDisabled());
    expect(count("POST", LIST)).toBe(1);
    await act(async () => answer.resolve(json({ id: C3 }, 201)));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(button).not.toBeDisabled());
  });

  it("shows the conversation limit under the button, enables it again and clears the sentence on the next try", async () => {
    let answer: () => Response | Promise<Response> = () => fail(409, "conversation_limit");
    const onCreated = vi.fn();
    stubFetch(({ method }) => (method === "POST" ? answer() : json({ conversations: [] })));
    renderList({ onCreated });
    await screen.findByText(EMPTY);
    fireEvent.click(newChat());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("You've reached the conversation limit. Delete an old conversation first.");
    await waitFor(() => expect(newChat()).not.toBeDisabled());
    expect(onCreated).not.toHaveBeenCalled();
    const second = deferred<Response>();
    answer = () => second.promise;
    fireEvent.click(newChat());
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await act(async () => second.resolve(json({ id: C3 }, 201)));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(C3));
  });

  it("a note that can't be read any more shows its sentence", async () => {
    stubFetch(({ method }) => (method === "POST" ? fail(404, "not_found") : json({ conversations: [] })));
    renderList();
    await screen.findByText(EMPTY);
    fireEvent.click(newChat());
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't find what you were looking for.");
  });

  it("an answer that arrives after the list went away hands over nothing", async () => {
    const answer = deferred<Response>();
    const onCreated = vi.fn();
    stubFetch(({ method }) => (method === "POST" ? answer.promise : json({ conversations: [] })));
    const view = renderList({ onCreated });
    await screen.findByText(EMPTY);
    fireEvent.click(newChat());
    await waitFor(() => expect(count("POST", LIST)).toBe(1));
    view.unmount();
    await act(async () => answer.resolve(json({ id: C3 }, 201)));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("a 404 on create reads the chat status again, so a panel whose chat was turned off goes away", async () => {
    stubFetch(({ method }) => (method === "POST" ? fail(404, "not_found") : json({ conversations: [] })));
    const { queryClient } = renderList();
    await screen.findByText(EMPTY);
    queryClient.setQueryData(chatKeys.status("alice"), { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 });
    fireEvent.click(newChat());
    await screen.findByRole("alert");
    expect(queryClient.getQueryState(chatKeys.status("alice"))?.isInvalidated).toBe(true);
  });
});

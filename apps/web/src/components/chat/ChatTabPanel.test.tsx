import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { ChatConversationSummaryDto, ChatStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys, useChatStatus } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder, useChatHolder, type ChatHolder } from "@/lib/chat-holder";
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
}
type Handler = (call: Call) => Response | Promise<Response>;

let calls: Call[];

function stubFetch(handler: Handler): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input) };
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
  dismissAllToasts();
});

afterEach(() => {
  vi.unstubAllGlobals();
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

  it("with no usable model still lists conversations and offers New chat", async () => {
    stubFetch(() => json({ conversations: [summary(C1, "First")] }));
    renderPanel({ status: NO_MODEL });
    expect(await screen.findByRole("link", { name: /First/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New chat" })).toBeInTheDocument();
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

  it("while a start carrying a question is pending, says a start is still under way and creates nothing more", async () => {
    const answer = deferred<Response>();
    // The question's own request never answers: only the create matters here.
    stubFetch(({ method, url }) => (method !== "POST" ? json({ conversations: [] }) : url === LIST ? answer.promise : new Promise<Response>(() => undefined)));
    const { holder, queryClient } = renderPanel();
    await screen.findByText("No conversations yet. Use New chat above, or Chat beside a note, to start one.");
    const elsewhere = createAndOpenConversation({ holder, queryClient, navigate: vi.fn() }, { question: "What changed?" });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(await screen.findByText("A new conversation is still being started. Try again in a moment.")).toBeInTheDocument();
    expect(count("POST", LIST)).toBe(1);
    await act(async () => answer.resolve(json({ id: C3 }, 201)));
    await elsewhere;
    expect(location()).toBe("/");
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
    expect(await screen.findByText("This conversation is still being answered. Wait for it to finish, or stop it first.")).toBeInTheDocument();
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

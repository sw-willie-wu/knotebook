import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { MemoryRouter, useNavigate, type NavigateFunction } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatConversationDto, ChatMessageDto, ChatStatusDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import "@/i18n/chat-strings";
import { SplitViewContext } from "@/components/split/split-view-context";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { NoteNavigationContext } from "@/lib/note-navigation-context";
import { useConversationsQuery, type ChatStreamEvent, type streamChatQuestion } from "./chat-api";
import { ConversationView } from "./ConversationView";
import { createChatStore } from "./store";
import { useShowsUnread } from "./use-mark-read";

const USER = "alice";
const CID = "11111111-1111-4111-8111-111111111111";
const U1 = "21111111-1111-4111-8111-111111111111";
const A1 = "31111111-1111-4111-8111-111111111111";
const U2 = "41111111-1111-4111-8111-111111111111";
const A2 = "51111111-1111-4111-8111-111111111111";
const NOTE = "61111111-1111-4111-8111-111111111111";
const STATUS: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };

function message(id: string, role: "user" | "assistant", text: string, status: ChatMessageDto["status"] = "complete"): ChatMessageDto {
  return { id, role, text, status, createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0 };
}

let server: ChatConversationDto;
let listUnread: boolean;
let reads: string[];
let readGate: Promise<void> | null;
let contentGate: Promise<void> | null;
let visibility: DocumentVisibilityState;
let contentStatus: number;
let readStatus: number;

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  server = { id: CID, title: "Q", referencesOnly: false, messages: [message(U1, "user", "First"), message(A1, "assistant", "First answer")] };
  listUnread = true;
  reads = [];
  readGate = null;
  contentGate = null;
  visibility = "visible";
  contentStatus = 200;
  readStatus = 204;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `/api/ai/chat/conversations/${CID}/read` && method === "POST") {
        reads.push((JSON.parse(String(init!.body)) as { message_id: string }).message_id);
        if (readGate) await readGate;
        if (readStatus !== 204) return new Response(JSON.stringify({ error: { code: "internal", message: "x" } }), { status: readStatus });
        listUnread = false;
        return new Response(null, { status: 204 });
      }
      if (url === `/api/ai/chat/conversations/${CID}` && method === "GET") {
        const status = contentStatus;
        if (contentGate) await contentGate;
        if (status !== 200) return new Response(JSON.stringify({ error: { code: status === 404 ? "not_found" : "internal", message: "x" } }), { status });
        return json(structuredClone(server));
      }
      if (url === "/api/ai/chat/conversations" && method === "GET") {
        return json({ conversations: [{ id: CID, title: "Q", updatedAt: "2026-01-01T00:00:00.000Z", unread: listUnread }] });
      }
      return new Response(JSON.stringify({ error: { code: "not_found", message: "x" } }), { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "visibilityState");
});

function Row() {
  const list = useConversationsQuery(USER);
  const unread = list.data?.find((c) => c.id === CID)?.unread ?? false;
  const shown = useShowsUnread(CID, unread);
  return <output data-testid="row">{list.data === undefined ? "loading" : shown ? "unread" : "read"}</output>;
}

type Placement = "page" | "panel";

function setup(
  o: {
    views?: Placement[];
    listCached?: boolean;
    row?: boolean;
    queryClient?: QueryClient;
    strict?: boolean;
    secondShown?: boolean;
    side?: "first" | "second";
    presenting?: boolean;
  } = {},
) {
  const queryClient = o.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (o.listCached ?? true) {
    queryClient.setQueryData(chatKeys.conversations(USER), [{ id: CID, title: "Q", updatedAt: "2026-01-01T00:00:00.000Z", unread: listUnread }]);
  }
  const calls: Array<{ emit(e: ChatStreamEvent): void; finish(): void }> = [];
  const stream = vi.fn(
    (s: Parameters<typeof streamChatQuestion>[0]) =>
      new Promise<"ended" | "closed">((resolve, reject) => {
        s.signal.addEventListener("abort", () => reject(s.signal.reason));
        calls.push({ emit: (e) => s.onEvent(e), finish: () => resolve("ended") });
      }),
  );
  const store = createChatStore({ userId: USER, queryClient, stream, sleep: () => Promise.resolve() });
  const holder = createChatHolder(USER);
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  // Set: the views are a panel in the compare view (the second note's unless `side` says), with the second note shown or hidden for lack of room.
  let secondShown = o.secondShown;
  const inSecond = (node: ReactNode) =>
    secondShown === undefined ? (
      node
    ) : (
      <SplitViewContext.Provider value={{ secondShown, activeSide: "first" }}>
        <NoteNavigationContext.Provider value={o.side ?? "second"}>{node}</NoteNavigationContext.Provider>
      </SplitViewContext.Provider>
    );
  let navigate: NavigateFunction | null = null;
  function Navigator() {
    navigate = useNavigate();
    return null;
  }
  const ui = (views: Placement[]) => (
    <MemoryRouter initialEntries={[o.presenting ? `/notes/${NOTE}?present` : `/chat/${CID}`]}>
      <QueryClientProvider client={queryClient}>
        <ChatHolderContext.Provider value={holder}>
          <Navigator />
          {inSecond(
            views.map((placement) => (
              <div key={placement}>
                <ConversationView conversationId={CID} placement={placement} status={STATUS} />
              </div>
            )),
          )}
          {(o.row ?? true) && <Row />}
        </ChatHolderContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const wrap = (views: Placement[]) => (o.strict ? <StrictMode>{ui(views)}</StrictMode> : ui(views));
  const view = render(wrap(o.views ?? ["page"]));
  let shownViews = o.views ?? ["page"];
  const show = (views: Placement[]) => {
    shownViews = views;
    view.rerender(wrap(views));
  };
  const showSecond = (shown: boolean) => {
    secondShown = shown;
    view.rerender(wrap(shownViews));
  };
  const endPresentation = async () => {
    await act(async () => {
      await navigate!(`/notes/${NOTE}`);
    });
  };
  const emit = async (...events: ChatStreamEvent[]) => {
    await act(async () => {
      for (const e of events) calls[calls.length - 1]!.emit(e);
    });
  };
  return { store, queryClient, show, showSecond, endPresentation, emit, calls };
}

async function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function quiet() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function ask(text: string) {
  const box = await screen.findByRole("textbox", { name: "Ask a question…" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
}

const row = () => screen.getByTestId("row").textContent;

describe("marking read: opening a conversation", () => {
  it("on screen with the list saying unread, one request goes with the newest message's id", async () => {
    setup();
    await waitFor(() => expect(reads).toEqual([A1]));
    await quiet();
    expect(reads).toEqual([A1]);
    expect(row()).toBe("read");
  });

  it("with the list saying read nothing is sent", async () => {
    listUnread = false;
    setup();
    await screen.findByText("First answer");
    await quiet();
    expect(reads).toEqual([]);
  });

  it("with no list in the cache, or only an invalidated one, the request goes anyway", async () => {
    setup({ listCached: false, row: false });
    await waitFor(() => expect(reads).toEqual([A1]));
  });

  it("an invalidated list saying read doesn't hold the request back", async () => {
    listUnread = false;
    const queryClient = new QueryClient();
    queryClient.setQueryData(chatKeys.conversations(USER), [{ id: CID, title: "Q", updatedAt: "2026-01-01T00:00:00.000Z", unread: false }]);
    await queryClient.invalidateQueries({ queryKey: chatKeys.conversations(USER) });
    setup({ queryClient, listCached: false, row: false });
    await waitFor(() => expect(reads).toEqual([A1]));
  });

  it("nothing is sent while the tab is hidden; it goes once the tab is visible again", async () => {
    visibility = "hidden";
    setup();
    await screen.findByText("First answer");
    await quiet();
    expect(reads).toEqual([]);
    await setVisibility("visible");
    await waitFor(() => expect(reads).toEqual([A1]));
  });

  it("a reread that brings a newer answer while on screen sends its id", async () => {
    const { queryClient } = setup();
    await waitFor(() => expect(reads).toEqual([A1]));
    server = { ...server, messages: [...server.messages, message(U2, "user", "Second"), message(A2, "assistant", "Second answer")] };
    listUnread = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.root(USER) });
    });
    await waitFor(() => expect(reads).toEqual([A1, A2]));
  });

  it("an old copy in the cache isn't sent while it is being reread: only the newest answer from the server goes", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(chatKeys.conversation(USER, CID), structuredClone(server));
    server = { ...server, messages: [...server.messages, message(U2, "user", "Second"), message(A2, "assistant", "Second answer")] };
    setup({ queryClient });
    await screen.findByText("Second answer");
    await waitFor(() => expect(reads).toEqual([A2]));
    await quiet();
    expect(reads).toEqual([A2]);
  });

  it("the page and the panel showing one conversation send one request", async () => {
    setup({ views: ["page", "panel"] });
    await waitFor(() => expect(reads).toEqual([A1]));
    await quiet();
    expect(reads).toEqual([A1]);
  });

  it("once the view unmounts the conversation is no longer on screen and its row shows the server's mark", async () => {
    listUnread = false;
    const { store, show, queryClient } = setup();
    await screen.findByText("First answer");
    expect(store.getSnapshot().onScreen).toEqual({ [CID]: true });
    show([]);
    expect(store.getSnapshot().onScreen).toEqual({});
    listUnread = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.conversations(USER) });
    });
    await waitFor(() => expect(row()).toBe("unread"));
    expect(reads).toEqual([]);
  });
});

describe("marking read: other states", () => {
  it("inside <StrictMode> one view counts once and one request goes", async () => {
    const { store, show } = setup({ strict: true });
    await waitFor(() => expect(reads).toEqual([A1]));
    await quiet();
    expect(reads).toEqual([A1]);
    expect(store.getSnapshot().onScreen).toEqual({ [CID]: true });
    show([]);
    expect(store.getSnapshot().onScreen).toEqual({});
  });

  it("a view showing the content's error sends nothing", async () => {
    contentStatus = 500;
    setup();
    await screen.findByRole("button", { name: "Try again" });
    await quiet();
    expect(reads).toEqual([]);
  });

  it("a failed read goes again when the tab becomes visible", async () => {
    readStatus = 500;
    setup();
    await waitFor(() => expect(reads).toEqual([A1]));
    await quiet();
    await setVisibility("hidden");
    await quiet();
    expect(reads).toEqual([A1]);
    readStatus = 204;
    await setVisibility("visible");
    await waitFor(() => expect(reads).toEqual([A1, A1]));
  });

  it("a holder for another user unregisters the view from the old store, and the old store sends nothing after abortRunning", async () => {
    server = { id: CID, title: "Q", referencesOnly: false, messages: [] };
    listUnread = false;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls: Array<(e: ChatStreamEvent) => void> = [];
    const stream = vi.fn(
      (s: Parameters<typeof streamChatQuestion>[0]) =>
        new Promise<"ended" | "closed">((_resolve, reject) => {
          s.signal.addEventListener("abort", () => reject(s.signal.reason));
          calls.push((e) => s.onEvent(e));
        }),
    );
    const holderFor = (user: string) => {
      const store = createChatStore({ userId: user, queryClient, stream, sleep: () => Promise.resolve() });
      const holder = createChatHolder(user);
      holder.store = store;
      holder.abortRunning = () => store.abortRunning();
      return { store, holder };
    };
    const alice = holderFor(USER);
    const bob = holderFor("bob");
    const ui = (holder: ReturnType<typeof createChatHolder>) => (
      <MemoryRouter initialEntries={[`/chat/${CID}`]}>
        <QueryClientProvider client={queryClient}>
          <ChatHolderContext.Provider value={holder}>
            <ConversationView conversationId={CID} placement="page" status={STATUS} />
          </ChatHolderContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    const view = render(ui(alice.holder));
    await ask("Why?");
    await act(async () => calls[0]!({ type: "conversation", data: { id: CID, title: "Why?", userMessageId: U1 } }));
    const held = gate();
    contentGate = held.promise;
    server = { ...server, messages: [message(U1, "user", "Why?"), message(A1, "assistant", "Beca", "stopped")] };
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    contentStatus = 404;
    view.rerender(ui(bob.holder));
    alice.holder.abortRunning?.();
    expect(alice.store.getSnapshot().onScreen).toEqual({});
    expect(bob.store.getSnapshot().onScreen).toEqual({ [CID]: true });
    held.open();
    await quiet();
    expect(reads).toEqual([]);
  });
});

describe("marking read: an answer asked here", () => {
  beforeEach(() => {
    server = { id: CID, title: "Q", referencesOnly: false, messages: [] };
    listUnread = false;
  });

  it("an answer that ends on screen is marked read with the end's id even when the view unmounts before the reread returns", async () => {
    const v = setup();
    await ask("Why?");
    await v.emit({ type: "conversation", data: { id: CID, title: "Why?", userMessageId: U1 } }, { type: "delta", data: { step: 1, text: "Because" } });
    const held = gate();
    contentGate = held.promise;
    server = { ...server, messages: [message(U1, "user", "Why?"), message(A1, "assistant", "Because")] };
    listUnread = true;
    await v.emit({ type: "end", data: { status: "complete", messageId: A1 } });
    v.show([]);
    held.open();
    await quiet();
    expect(reads).toEqual([A1]);
  });

  it("after Stop on screen the read goes with the stored answer's id once it is found, also with the view gone", async () => {
    const v = setup();
    await ask("Why?");
    await v.emit({ type: "conversation", data: { id: CID, title: "Why?", userMessageId: U1 } }, { type: "delta", data: { step: 1, text: "Beca" } });
    const held = gate();
    contentGate = held.promise;
    server = { ...server, messages: [message(U1, "user", "Why?"), message(A1, "assistant", "Beca", "stopped")] };
    listUnread = true;
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    v.show([]);
    await quiet();
    expect(reads).toEqual([]);
    held.open();
    await waitFor(() => expect(reads).toEqual([A1]));
  });

  it("while the request is in flight a list refetch saying unread doesn't draw the row unread, with the view already gone", async () => {
    const v = setup();
    await ask("Why?");
    await v.emit({ type: "conversation", data: { id: CID, title: "Why?", userMessageId: U1 } });
    const held = gate();
    readGate = held.promise;
    server = { ...server, messages: [message(U1, "user", "Why?"), message(A1, "assistant", "Because")] };
    listUnread = true;
    await v.emit({ type: "end", data: { status: "complete", messageId: A1 } });
    v.show([]);
    await act(async () => {
      await v.queryClient.refetchQueries({ queryKey: chatKeys.conversations(USER) });
    });
    expect(v.queryClient.getQueryData<Array<{ unread: boolean }>>(chatKeys.conversations(USER))?.[0]?.unread).toBe(true);
    await quiet();
    expect(row()).toBe("read");
    held.open();
    await quiet();
    await waitFor(() => expect(v.queryClient.getQueryData<Array<{ unread: boolean }>>(chatKeys.conversations(USER))?.[0]?.unread).toBe(false));
    expect(row()).toBe("read");
    expect(reads).toEqual([A1]);
  });

  it("an answer that ends while the tab is hidden is marked read only once the tab is visible with the conversation on screen", async () => {
    const v = setup();
    await ask("Why?");
    await v.emit({ type: "conversation", data: { id: CID, title: "Why?", userMessageId: U1 } });
    await setVisibility("hidden");
    server = { ...server, messages: [message(U1, "user", "Why?"), message(A1, "assistant", "Because")] };
    listUnread = true;
    await v.emit({ type: "end", data: { status: "complete", messageId: A1 } });
    await screen.findByText("Because");
    await quiet();
    expect(reads).toEqual([]);
    await setVisibility("visible");
    await waitFor(() => expect(reads).toEqual([A1]));
  });
});

describe("marking read: the second note of the compare view hidden for lack of room", () => {
  it("its chat panel isn't on screen: nothing is sent and the row shows unread until the note shows again", async () => {
    const v = setup({ views: ["panel"], secondShown: false });
    await screen.findByText("First answer");
    await quiet();
    expect(reads).toEqual([]);
    expect(v.store.getSnapshot().onScreen).toEqual({});
    expect(row()).toBe("unread");
    v.showSecond(true);
    await waitFor(() => expect(reads).toEqual([A1]));
  });

  it("the first note's chat panel still counts as on screen", async () => {
    setup({ views: ["panel"], secondShown: false, side: "first" });
    await waitFor(() => expect(reads).toEqual([A1]));
    expect(row()).toBe("read");
  });

  it("an answer asked there that ends while the note is hidden isn't marked read", async () => {
    server = { id: CID, title: "Q", referencesOnly: false, messages: [] };
    listUnread = false;
    const v = setup({ views: ["panel"], secondShown: true });
    await ask("Why?");
    await v.emit({ type: "conversation", data: { id: CID, title: "Why?", userMessageId: U1 } });
    v.showSecond(false);
    server = { ...server, messages: [message(U1, "user", "Why?"), message(A1, "assistant", "Because")] };
    listUnread = true;
    await v.emit({ type: "end", data: { status: "complete", messageId: A1 } });
    await screen.findByText("Because");
    await waitFor(() => expect(row()).toBe("unread"));
    await quiet();
    expect(reads).toEqual([]);
  });
});

describe("marking read: a note being presented (#739)", () => {
  it("its chat panel isn't on screen behind the presentation: nothing is sent and the row shows unread until the presentation ends", async () => {
    const v = setup({ views: ["panel"], presenting: true });
    await screen.findByText("First answer");
    await quiet();
    expect(reads).toEqual([]);
    expect(v.store.getSnapshot().onScreen).toEqual({});
    expect(row()).toBe("unread");
    await v.endPresentation();
    await waitFor(() => expect(reads).toEqual([A1]));
    expect(row()).toBe("read");
  });

  it("the compare view's first note is behind the presentation too", async () => {
    setup({ views: ["panel"], presenting: true, secondShown: true, side: "first" });
    await screen.findByText("First answer");
    await quiet();
    expect(reads).toEqual([]);
    expect(row()).toBe("unread");
  });

  it("an answer that ends while the note is presented isn't marked read; it is once the presentation ends", async () => {
    server = { id: CID, title: "Q", referencesOnly: false, messages: [] };
    listUnread = false;
    const v = setup({ views: ["panel"], presenting: true });
    await ask("Why?");
    await v.emit({ type: "conversation", data: { id: CID, title: "Why?", userMessageId: U1 } });
    server = { ...server, messages: [message(U1, "user", "Why?"), message(A1, "assistant", "Because")] };
    listUnread = true;
    await v.emit({ type: "end", data: { status: "complete", messageId: A1 } });
    await screen.findByText("Because");
    await waitFor(() => expect(row()).toBe("unread"));
    await quiet();
    expect(reads).toEqual([]);
    await v.endPresentation();
    await waitFor(() => expect(reads).toEqual([A1]));
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { ChatConversationDto, ChatConversationSummaryDto, ChatStatusDto, NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { PanelPlacementContext, type PanelPlacementMode } from "@/lib/panel-placement";
import { stubLayoutTier } from "@/test/layout-tier";
import type { streamChatQuestion } from "./chat-api";
import { PanelOwnerContext } from "@/components/split/panel-owner";
import { ChatNotePanel } from "./ChatNotePanel";
import { createChatStore } from "./store";

const USER = "alice";
const NOTE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_NOTE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const C3 = "33333333-3333-4333-8333-333333333333";
const LIST = "/api/ai/chat/conversations";
const NOTE_LIST = `${LIST}?note=${NOTE}`;
const STATUS = "/api/ai/chat/status";
const contentPath = (id: string) => `${LIST}/${id}`;
const refsPath = (id: string) => `${LIST}/${id}/references`;
const RELATED = "Conversations with this note";
const NOT_FOUND = "Conversation not found.";
const NOT_IN = "This note isn't in this conversation's references.";
const ADDED = "Added ‹Trip plan› to this conversation's references.";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (status: number, code: string) => json({ error: { code, message: code } }, status);
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const summary = (id: string, title: string | null): ChatConversationSummaryDto => ({ id, title, updatedAt: new Date(Date.now() - 60_000).toISOString(), unread: false });
const conversation = (id: string, title: string | null): ChatConversationDto => ({ id, title, referencesOnly: false, messages: [] });
const noteRef = (noteId: string): NoteReferenceDto => ({ id: `r-${noteId}`, kind: "note", accessible: true, noteId, title: "T", path: `/notes/${noteId}` });

interface Call {
  method: string;
  url: string;
  body: string | undefined;
}
let calls: Call[];
type Handler = (call: Call) => Response | Promise<Response> | undefined;
let override: Handler;
let status: ChatStatusDto;
let titles: Record<string, string | null>;
let references: Record<string, NoteReferenceDto[]>;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  calls = [];
  override = () => undefined;
  status = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
  titles = { [C1]: "First", [C2]: "Second", [C3]: null };
  references = { [C1]: [noteRef(NOTE)], [C2]: [noteRef(NOTE)], [C3]: [noteRef(NOTE)] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input), body: typeof init?.body === "string" ? init.body : undefined };
      calls.push(call);
      const special = await override(call);
      if (special !== undefined) return special;
      if (call.url === STATUS) return json(status);
      if (call.url === NOTE_LIST) return json({ conversations: [summary(C1, "First"), summary(C2, "Second")] });
      if (call.method === "POST" && call.url === LIST) return json({ id: C3 }, 201);
      for (const id of [C1, C2, C3]) {
        if (call.url === refsPath(id)) return json({ references: references[id] });
        if (call.url === contentPath(id)) return json(conversation(id, titles[id] ?? null));
      }
      return fail(404, "not_found");
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const count = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url).length;

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

interface PanelProps {
  noteId: string;
  conversationId: string | null;
  onClose: () => void;
}

/** Stands in for the note page's controller: select and Back to list change the conversation, nothing else. */
function Host({ noteId, initial, onClose }: { noteId: string; initial: string | null; onClose: () => void }) {
  const [conversationId, setConversationId] = useState(initial);
  return (
    <>
      <button type="button" data-testid="page-opens-c2" onClick={() => setConversationId(C2)}>
        Open C2
      </button>
      <Panel noteId={noteId} conversationId={conversationId} onClose={onClose} onSelect={setConversationId} onShowList={() => setConversationId(null)} />
    </>
  );
}

function Panel(p: PanelProps & { onSelect: (id: string) => void; onShowList: () => void }) {
  return (
    <ChatNotePanel
      noteId={p.noteId}
      noteTitle="Trip plan"
      conversationId={p.conversationId}
      onSelect={p.onSelect}
      onShowList={p.onShowList}
      onClose={p.onClose}
      width={320}
      onWidthChange={() => {}}
    />
  );
}

interface SetupOptions {
  initial?: string | null;
  noteId?: string;
  placement?: PanelPlacementMode;
  owner?: string;
}

function setup(o: SetupOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const signals: AbortSignal[] = [];
  const stream = vi.fn(
    (s: Parameters<typeof streamChatQuestion>[0]) =>
      new Promise<"ended" | "closed">(() => {
        signals.push(s.signal);
      }),
  );
  const store = createChatStore({ userId: USER, queryClient, stream, sleep: () => Promise.resolve() });
  const holder = createChatHolder(USER);
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  const onClose = vi.fn();
  let current = holder;
  const tree = (noteId: string, show = true, initial = o.initial ?? null) => (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={current}>
        <PanelPlacementContext.Provider value={o.placement ?? "auto"}>
        <MemoryRouter initialEntries={["/notes/n"]}>
          <button type="button" data-testid="chat-bubble">
            Chat
          </button>
          <button type="button" data-testid="elsewhere">
            Elsewhere
          </button>
          <Routes>
            <Route
              path="/notes/n"
              element={
                show ? (
                  <PanelOwnerContext.Provider value={o.owner ?? null}>
                    <Host noteId={noteId} initial={initial} onClose={onClose} />
                  </PanelOwnerContext.Provider>
                ) : null
              }
            />
            <Route path="*" element={null} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
        </PanelPlacementContext.Provider>
      </ChatHolderContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(o.noteId ?? NOTE));
  const rerenderNote = (noteId: string, show = true, initial?: string | null) => view.rerender(tree(noteId, show, initial));
  const switchTo = (userId: string) => {
    current = createChatHolder(userId);
    const next = createChatStore({ userId, queryClient, stream, sleep: () => Promise.resolve() });
    current.store = next;
    current.abortRunning = () => next.abortRunning();
    view.rerender(tree(o.noteId ?? NOTE));
  };
  return { ...view, store, stream, signals, queryClient, onClose, rerenderNote, switchTo };
}

const heading = () => screen.getByRole("heading", { level: 2 });
const notice = () => screen.getByTestId("chat-panel-notice");
const input = () => screen.getByRole("textbox", { name: "Ask a question…" });
const row = async (name: RegExp) => screen.findByRole("button", { name });

describe("ChatNotePanel: list and conversation", () => {
  it("picking a row shows that conversation with its title and moves focus to the input; Back to list returns to the list with focus on the heading", async () => {
    setup();
    fireEvent.click(await row(/First/));
    await waitFor(() => expect(heading()).toHaveTextContent("First"));
    await waitFor(() => expect(input()).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(heading()).toHaveTextContent(RELATED);
    expect(heading()).toHaveFocus();
    expect(await row(/Second/)).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Ask a question…" })).toBeNull();
  });

  it("the switch for where answers look is in the question box of an open conversation, not in the header, and not on the list", async () => {
    const v = setup();
    await row(/First/);
    expect(screen.queryByRole("button", { name: /^Looking in/ })).toBeNull();
    fireEvent.click(await row(/First/));
    const scope = await screen.findByRole("button", { name: "Looking in: All notes" });
    const buttons = within(heading().parentElement!).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Back to list", "Open as page", "Close the chat panel"]);
    expect(input().closest("form")).toContainElement(scope);
    await waitFor(() => expect(scope).toBeEnabled());
    expect(new Set(buttons.map((b) => b.className)).size).toBe(1);
    override = (call) => (call.method === "PATCH" ? json({ id: C1, title: "First", referencesOnly: true }) : undefined);
    fireEvent.click(scope);
    expect(screen.getByRole("button", { name: "Looking in: References only" })).toBeInTheDocument();
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([JSON.stringify({ references_only: true })]));
    expect(v.container.querySelector("[data-testid=corner-anchor]")).toBeNull();
  });

  it("in the compare view the header names the note the panel belongs to", async () => {
    setup({ owner: "Trip plan" });
    await screen.findByRole("heading", { name: RELATED });
    expect(within(screen.getByTestId("chat-panel")).getByTestId("panel-owner")).toHaveTextContent("For Trip plan");
  });

  it("opening the panel again sends no second status request", async () => {
    const v = setup();
    await screen.findByRole("heading", { name: RELATED });
    await waitFor(() => expect(count("GET", STATUS)).toBe(1));
    v.rerenderNote(NOTE, false);
    expect(screen.queryByTestId("chat-panel")).toBeNull();
    v.rerenderNote(NOTE, true);
    await screen.findByRole("heading", { name: RELATED });
    await act(async () => {});
    expect(count("GET", STATUS)).toBe(1);
  });

  it("picking a row while the conversations being answered elsewhere reach the limit moves focus to the message list", async () => {
    status = { ...status, answeringMax: 1 };
    const v = setup();
    act(() => v.store.ask(C2, "Still going"));
    fireEvent.click(await row(/First/));
    await waitFor(() => expect(input()).toBeDisabled());
    await waitFor(() => expect(screen.getByRole("region", { name: "Chat" })).toHaveFocus());
  });

  it("the list's heading is the related-conversations title; Back to list and Open as page show only for a conversation", async () => {
    setup();
    await row(/First/);
    expect(heading()).toHaveTextContent(RELATED);
    expect(screen.queryByRole("button", { name: "Back to list" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open as page" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close the chat panel" })).toBeInTheDocument();
  });

  it("New chat sends the note, opens the new conversation and says the note was added; after Back to list and back in, the sentence is gone", async () => {
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
    await waitFor(() => expect(heading()).toHaveTextContent("New chat"));
    const post = calls.find((c) => c.method === "POST" && c.url === LIST);
    expect(JSON.parse(post!.body!)).toEqual({ note_id: NOTE });
    expect(notice()).toHaveTextContent(ADDED);
    expect(within(notice()).getByText("Trip plan").tagName).toBe("BDI");
    await waitFor(() => expect(input()).toHaveFocus());
    override = (call) => (call.url === NOTE_LIST ? json({ conversations: [summary(C3, null), summary(C1, "First")] }) : undefined);
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(notice()).toBeEmptyDOMElement();
    fireEvent.click(await row(/New chat.*ago/));
    await waitFor(() => expect(heading()).toHaveTextContent("New chat"));
    expect(notice()).toBeEmptyDOMElement();
  });

  it("the added sentence goes away on Back to list and does not show on another conversation", async () => {
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
    await waitFor(() => expect(notice()).toHaveTextContent(ADDED));
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    fireEvent.click(await row(/Second/));
    await waitFor(() => expect(heading()).toHaveTextContent("Second"));
    expect(notice()).toBeEmptyDOMElement();
  });

  it("Open as page goes to the conversation's page; Close calls onClose and then focuses the chat bubble", async () => {
    const v = setup({ initial: C1 });
    await waitFor(() => expect(heading()).toHaveTextContent("First"));
    fireEvent.click(screen.getByRole("button", { name: "Close the chat panel" }));
    expect(v.onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId("chat-bubble")).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Open as page" }));
    expect(screen.getByTestId("location")).toHaveTextContent(`/chat/${C1}`);
  });
});

describe("ChatNotePanel: a note missing from the conversation's references", () => {
  it("shows the hint and its button without sending anything; the button adds this note once and the hint goes away", async () => {
    references[C1] = [noteRef(OTHER_NOTE)];
    setup({ initial: C1 });
    const add = await screen.findByRole("button", { name: "Add to references" });
    expect(screen.getByText(NOT_IN)).toBeInTheDocument();
    expect(count("POST", refsPath(C1))).toBe(0);
    override = (call) => {
      if (call.method !== "POST" || call.url !== refsPath(C1)) return undefined;
      references[C1] = [noteRef(OTHER_NOTE), noteRef(NOTE)];
      return json({ references: references[C1] });
    };
    fireEvent.click(add);
    await waitFor(() => expect(screen.queryByText(NOT_IN)).toBeNull());
    expect(count("POST", refsPath(C1))).toBe(1);
    const post = calls.find((c) => c.method === "POST" && c.url === refsPath(C1));
    expect(JSON.parse(post!.body!)).toEqual({ targets: [{ kind: "note", noteId: NOTE }] });
  });

  it("switching straight from one conversation to another leaves no hint of the first behind", async () => {
    references[C1] = [noteRef(OTHER_NOTE)];
    setup({ initial: C1 });
    expect(await screen.findByText(NOT_IN)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("page-opens-c2"));
    await waitFor(() => expect(heading()).toHaveTextContent("Second"));
    await waitFor(() => expect(count("GET", refsPath(C2))).toBe(1));
    await act(async () => {});
    expect(screen.queryByText(NOT_IN)).toBeNull();
    expect(screen.queryAllByRole("button", { name: "Add to references" })).toHaveLength(0);
  });

  it("after Add to references the panel says the note was added and the focus stays in the panel", async () => {
    references[C1] = [noteRef(OTHER_NOTE)];
    setup({ initial: C1 });
    const add = await screen.findByRole("button", { name: "Add to references" });
    override = (call) => {
      if (call.method !== "POST" || call.url !== refsPath(C1)) return undefined;
      references[C1] = [noteRef(OTHER_NOTE), noteRef(NOTE)];
      return json({ references: references[C1] });
    };
    add.focus();
    fireEvent.click(add);
    await waitFor(() => expect(notice()).toHaveTextContent(ADDED));
    expect(screen.queryByText(NOT_IN)).toBeNull();
    expect(heading()).toHaveFocus();
  });

  it("after a note change on the same conversation, the hint is worked out again for the new note and nothing is sent", async () => {
    const v = setup({ initial: C1 });
    await screen.findByRole("textbox", { name: "Ask a question…" });
    await waitFor(() => expect(count("GET", refsPath(C1))).toBe(1));
    await act(async () => {});
    expect(screen.queryByText(NOT_IN)).toBeNull();
    v.rerenderNote(OTHER_NOTE);
    expect(await screen.findByText(NOT_IN)).toBeInTheDocument();
    expect(heading()).toHaveTextContent("First");
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("an add that answers 404 reads the chat status again", async () => {
    references[C1] = [noteRef(OTHER_NOTE)];
    setup({ initial: C1 });
    const add = await screen.findByRole("button", { name: "Add to references" });
    await waitFor(() => expect(count("GET", STATUS)).toBe(1));
    override = (call) => (call.method === "POST" && call.url === refsPath(C1) ? fail(404, "not_found") : undefined);
    fireEvent.click(add);
    await waitFor(() => expect(count("GET", STATUS)).toBe(2));
  });

  it("an inaccessible row does not count as this note", async () => {
    references[C1] = [{ id: "r-x", kind: "note", accessible: false }];
    setup({ initial: C1 });
    expect(await screen.findByText(NOT_IN)).toBeInTheDocument();
  });

  it("this note's row compares its id without regard to case", async () => {
    references[C1] = [noteRef(NOTE.toUpperCase())];
    setup({ initial: C1 });
    await waitFor(() => expect(count("GET", refsPath(C1))).toBe(1));
    await screen.findByRole("textbox", { name: "Ask a question…" });
    await act(async () => {});
    expect(screen.queryByText(NOT_IN)).toBeNull();
  });

  it("says nothing while the references are loading or after they failed to load", async () => {
    const held = deferred<Response>();
    override = (call) => (call.url === refsPath(C1) ? held.promise : call.url === refsPath(C2) ? fail(500, "internal") : undefined);
    references[C1] = [noteRef(OTHER_NOTE)];
    setup({ initial: C1 });
    await waitFor(() => expect(count("GET", refsPath(C1))).toBe(1));
    await screen.findByRole("textbox", { name: "Ask a question…" });
    expect(screen.queryByText(NOT_IN)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    fireEvent.click(await row(/Second/));
    await waitFor(() => expect(count("GET", refsPath(C2))).toBe(1));
    await act(async () => {});
    expect(screen.queryByText(NOT_IN)).toBeNull();
    held.resolve(json({ references: [noteRef(OTHER_NOTE)] }));
  });

  it("a failed add shows why and the button works again", async () => {
    references[C1] = [noteRef(OTHER_NOTE)];
    setup({ initial: C1 });
    override = (call) => (call.method === "POST" && call.url === refsPath(C1) ? fail(409, "chat_reference_limit") : undefined);
    fireEvent.click(await screen.findByRole("button", { name: "Add to references" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This conversation's references are full. Remove one before adding another.");
    expect(screen.getByRole("button", { name: "Add to references" })).toBeEnabled();
    expect(screen.getByText(NOT_IN)).toBeInTheDocument();
  });
});

describe("ChatNotePanel: a conversation that is not there", () => {
  it("a 404 for the content forgets it, returns to the list and puts the sentence into a region that was already there", async () => {
    override = (call) => (call.url === contentPath(C1) ? fail(404, "not_found") : undefined);
    const v = setup();
    const forget = vi.spyOn(v.store, "forgetConversation");
    await row(/First/);
    const region = notice();
    expect(region).toHaveAttribute("role", "status");
    expect(region).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole("button", { name: /First/ }));
    await waitFor(() => expect(heading()).toHaveTextContent(RELATED));
    expect(forget).toHaveBeenCalledWith(C1);
    expect(notice()).toBe(region);
    expect(region).toHaveTextContent(NOT_FOUND);
    expect(await row(/Second/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Second/ }));
    await waitFor(() => expect(heading()).toHaveTextContent("Second"));
    expect(notice()).toBeEmptyDOMElement();
  });

  it("the sentence is gone once the note page itself opens a conversation in the panel", async () => {
    override = (call) => (call.url === contentPath(C1) ? fail(404, "not_found") : undefined);
    setup({ initial: C1 });
    await waitFor(() => expect(notice()).toHaveTextContent(NOT_FOUND));
    fireEvent.click(screen.getByTestId("page-opens-c2"));
    await waitFor(() => expect(heading()).toHaveTextContent("Second"));
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    expect(heading()).toHaveTextContent(RELATED);
    expect(notice()).toBeEmptyDOMElement();
  });

  it("a 404 that arrives while typing in the input moves focus to the heading", async () => {
    const v = setup({ initial: C1 });
    await waitFor(() => expect(heading()).toHaveTextContent("First"));
    input().focus();
    override = (call) => (call.url === contentPath(C1) ? fail(404, "not_found") : undefined);
    await act(async () => {
      await v.queryClient.invalidateQueries({ queryKey: chatKeys.conversation(USER, C1) });
    });
    await waitFor(() => expect(heading()).toHaveTextContent(RELATED));
    expect(heading()).toHaveFocus();
  });

  it("a reread that answers 404 after the content was shown goes the same way", async () => {
    const v = setup({ initial: C1 });
    const forget = vi.spyOn(v.store, "forgetConversation");
    await waitFor(() => expect(heading()).toHaveTextContent("First"));
    override = (call) => (call.url === contentPath(C1) ? fail(404, "not_found") : undefined);
    await act(async () => {
      await v.queryClient.invalidateQueries({ queryKey: chatKeys.conversation(USER, C1) });
    });
    await waitFor(() => expect(heading()).toHaveTextContent(RELATED));
    expect(forget).toHaveBeenCalledWith(C1);
    expect(notice()).toHaveTextContent(NOT_FOUND);
  });

  it("a failed read that is not a 404 stays on the conversation and forgets nothing", async () => {
    override = (call) => (call.url === contentPath(C1) ? fail(503, "unavailable") : undefined);
    const v = setup({ initial: C1 });
    const forget = vi.spyOn(v.store, "forgetConversation");
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to list" })).toBeInTheDocument();
    expect(forget).not.toHaveBeenCalled();
    expect(notice()).toBeEmptyDOMElement();
  });
});

describe("ChatNotePanel: status", () => {
  it("without the note editing service shows only that sentence and asks for no list, content or references", async () => {
    status = { enabled: true, available: false, reason: "reading_unavailable", questionMaxChars: 4000, answeringMax: 3 };
    setup({ initial: C1 });
    expect(await screen.findByText(/runs without the note editing service/)).toBeInTheDocument();
    await act(async () => {});
    expect(calls.filter((c) => c.url !== STATUS)).toEqual([]);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("shows loading until the status arrives, asking for nothing else", async () => {
    const held = deferred<Response>();
    override = (call) => (call.url === STATUS ? held.promise : undefined);
    setup();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    await act(async () => {});
    expect(calls.map((c) => c.url)).toEqual([STATUS]);
    held.resolve(json(status));
    expect(await row(/First/)).toBeInTheDocument();
  });
});

describe("ChatNotePanel: focus when it mounts", () => {
  it("takes focus to the heading when focus is on the page", async () => {
    setup();
    expect(heading()).toHaveFocus();
  });

  it("leaves focus where it is when it is somewhere else", async () => {
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    setup();
    await row(/First/);
    expect(elsewhere).toHaveFocus();
    elsewhere.remove();
  });

  it("mounting on a kept or handed-over conversation focuses the heading, not the input", async () => {
    setup({ initial: C1 });
    await waitFor(() => expect(heading()).toHaveTextContent("First"));
    await screen.findByRole("textbox", { name: "Ask a question…" });
    await act(async () => {});
    expect(heading()).toHaveFocus();
  });

  it("reopening on the conversation picked before does not move focus into it", async () => {
    const v = setup();
    fireEvent.click(await row(/First/));
    await waitFor(() => expect(input()).toHaveFocus());
    v.rerenderNote(NOTE, false);
    screen.getByTestId("elsewhere").focus();
    v.rerenderNote(NOTE, true, C1);
    await waitFor(() => expect(heading()).toHaveTextContent("First"));
    await screen.findByRole("textbox", { name: "Ask a question…" });
    await act(async () => {});
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });

  it("while the content loads the empty heading still has a name", async () => {
    const held = deferred<Response>();
    override = (call) => (call.url === contentPath(C1) ? held.promise : undefined);
    setup({ initial: C1 });
    await waitFor(() => expect(count("GET", contentPath(C1))).toBe(1));
    expect(screen.getByRole("heading", { level: 2, name: "Loading…" })).toHaveFocus();
    held.resolve(json(conversation(C1, "First")));
    await waitFor(() => expect(heading()).toHaveTextContent("First"));
    expect(within(heading()).queryByText("Loading…")).toBeNull();
  });

  it("an account switch after a pick drops the pick, so focus stays where it is when the conversation shows again", async () => {
    const v = setup();
    fireEvent.click(await row(/First/));
    await waitFor(() => expect(input()).toHaveFocus());
    screen.getByTestId("elsewhere").focus();
    v.switchTo("bob");
    await screen.findByRole("textbox", { name: "Ask a question…" });
    await act(async () => {});
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });

  it("a note change after a pick drops the pick and the added sentence; focus stays where it is", async () => {
    const v = setup();
    fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
    await waitFor(() => expect(notice()).toHaveTextContent(ADDED));
    await waitFor(() => expect(input()).toHaveFocus());
    screen.getByTestId("elsewhere").focus();
    v.rerenderNote(OTHER_NOTE);
    expect(notice()).toBeEmptyDOMElement();
    await act(async () => {});
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });
});

describe("ChatNotePanel: layout and running questions", () => {
  it("is a flex column whose body can shrink, so the messages scroll inside it", async () => {
    setup({ initial: C1 });
    const aside = screen.getByTestId("chat-panel");
    expect(aside).toHaveClass("flex", "flex-col");
    expect(aside).toHaveAttribute("aria-label", "Chat");
    expect(screen.getByTestId("chat-panel-body")).toHaveClass("flex", "min-h-0", "flex-1", "flex-col");
    expect(screen.getByRole("separator", { name: "Resize the chat panel" })).toBeInTheDocument();
    await screen.findByRole("textbox", { name: "Ask a question…" });
  });

  it("going back to the list, picking another conversation, or unmounting never stops a running answer", async () => {
    const v = setup({ initial: C1 });
    await screen.findByRole("textbox", { name: "Ask a question…" });
    act(() => v.store.ask(C1, "What changed?"));
    await waitFor(() => expect(v.signals).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
    fireEvent.click(await row(/Second/));
    await waitFor(() => expect(heading()).toHaveTextContent("Second"));
    v.rerenderNote(OTHER_NOTE);
    v.unmount();
    expect(v.signals[0]!.aborted).toBe(false);
    expect(v.store.getSnapshot().runningIds).toEqual([C1]);
  });
});

describe("ChatNotePanel: placement", () => {
  it("docked at 900 px: the docked literal, none of the floating classes", () => {
    stubLayoutTier("overlay");
    setup({ initial: C1, placement: "docked" });
    const aside = screen.getByTestId("chat-panel");
    expect(aside).toHaveClass("relative", "z-30", "w-[var(--versions-panel-width)]");
    expect(aside).not.toHaveClass("absolute", "shadow-lg", "z-20");
  });

  it("auto at 900 px: still floating", () => {
    stubLayoutTier("overlay");
    setup({ initial: C1 });
    expect(screen.getByTestId("chat-panel")).toHaveClass("absolute", "z-20", "shadow-lg");
  });
});

describe("ChatNotePanel: the note a question is asked beside", () => {
  it("sends the panel's own note with the question, the other one after a switch", async () => {
    status = { ...status, edits: true };
    const v = setup({ initial: C1, noteId: NOTE });
    v.queryClient.setQueryData(chatKeys.status(USER), status);
    const ask = async (text: string) => {
      const input = await screen.findByRole("textbox");
      await waitFor(() => expect(input).toBeEnabled());
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
    };
    await ask("Change the dates");
    await waitFor(() => expect(v.stream).toHaveBeenCalledTimes(1));
    expect(v.stream.mock.calls[0]![0]).toMatchObject({ conversationId: C1, edits: true, noteId: NOTE });
    v.rerenderNote(OTHER_NOTE, true, C1);
    act(() => v.store.stop(C1));
    await ask("And the title");
    await waitFor(() => expect(v.stream).toHaveBeenCalledTimes(2));
    expect(v.stream.mock.calls[1]![0]).toMatchObject({ noteId: OTHER_NOTE });
  });
});

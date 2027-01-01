import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatConversationDto, ChatEndCode, ChatMessageDto, ChatMessageStatus, ChatNoteDto, ChatNoteEditsDto, ChatStatusDto, ChatToolDisplay, NoteReferenceDto } from "@knotebook/shared";
import type { ReferencesOwner } from "@/components/references/owner";
import { setContentWidth } from "@/components/note-width";
import { conversationColumn } from "@/components/ui/article-column";
import { ABOVE_BACKLINKS_ROW } from "@/components/ui/rows";
import { FLOATING_PANEL_BOTTOM_ROW } from "@/components/versions/versions-panel-width";
import { Toaster } from "@/components/ui/toast";
import { chatKeys } from "@/api/ai-chat-status";
import { BlockAnchorContext, type BlockAnchorApi } from "@/hooks/block-anchor-context";
import "@/i18n/chat-strings";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { readFromChat, rememberChatPlace } from "@/lib/chat-return";
import { NOOP_REFERENCES, ReferencesProvider, type ReferencesMode } from "@/lib/references-context";
import { pressTrigger } from "@/test/menu-trigger";
import type { ChatStreamEvent, fetchConversation, streamChatQuestion } from "./chat-api";
import { ConversationView } from "./ConversationView";
import { createChatStore } from "./store";
import { stubLayoutTier } from "@/test/layout-tier";

const uploadLibraryFile = vi.hoisted(() => vi.fn());
vi.mock("@/api/space-items", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/space-items")>()), uploadLibraryFile }));

vi.mock("@/components/references/ReferencesLazy", () => ({
  NotePickerDialog({ owner, onClose }: { owner: Pick<ReferencesOwner, "useAdd">; onClose: () => void }) {
    const add = owner.useAdd();
    return (
      <div role="dialog" aria-label="notes">
        <button type="button" onClick={() => add.mutate([{ kind: "note", noteId: "n-beta" }], { onSuccess: onClose })}>
          add note
        </button>
      </div>
    );
  },
}));

const USER = "alice";
const CID = "11111111-1111-4111-8111-111111111111";
const UMID = "33333333-3333-4333-8333-333333333333";
const AMID = "44444444-4444-4444-8444-444444444444";
const NOTE = "55555555-5555-4555-8555-555555555555";
const OTHER = "66666666-6666-4666-8666-666666666666";
const NOTE_PATH = "/n/alice/plan";
const HERE = "abcdef01-2345-4789-8abc-def012345678";
const SEARCH: ChatToolDisplay = { kind: "search", query: "plan", count: 2 };
const SEARCH_ROW = "Searched “plan” — 2 notes";
const LIST: ChatToolDisplay = { kind: "conversation_references", notes: 2, files: 0, links: 0, inaccessible: 0, more: false };
const LIST_ROW = "Read this conversation's references: 2 notes.";
const LIVE = '[role="log"], [role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]';

type StreamOptions = Parameters<typeof streamChatQuestion>[0];
interface StreamCall {
  question: string;
  emit(event: ChatStreamEvent): void;
  finish(result?: "ended" | "closed"): void;
}

function message(id: string, role: "user" | "assistant", text: string, status: ChatMessageStatus = "complete", code?: ChatEndCode): ChatMessageDto {
  const m: ChatMessageDto = { id, role, text, status, createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0 };
  if (code !== undefined) m.code = code;
  return m;
}
const conversation = (messages: ChatMessageDto[]): ChatConversationDto => ({ id: CID, title: "Q", referencesOnly: false, messages });

const conversationEvent = (userMessageId = UMID): ChatStreamEvent => ({ type: "conversation", data: { id: CID, title: "Q", userMessageId } });
const delta = (step: number, text: string): ChatStreamEvent => ({ type: "delta", data: { step, text } });
const tool = (step: number, display: ChatToolDisplay): ChatStreamEvent => ({ type: "tool", data: { step, display } });
const endEvent = (status: ChatMessageStatus, code?: ChatEndCode, messageId: string | null = AMID): ChatStreamEvent => ({
  type: "end",
  data: code === undefined ? { status, messageId } : { status, code, messageId },
});

let server: ChatConversationDto;
let hold: Promise<void> | null;
let contentRequests: number;

beforeEach(() => {
  server = conversation([]);
  hold = null;
  contentRequests = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== `/api/ai/chat/conversations/${CID}`) return new Response("{}", { status: 404 });
      contentRequests++;
      if (hold) await hold;
      return new Response(JSON.stringify(server), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{JSON.stringify({ path: loc.pathname, hash: loc.hash, state: loc.state as unknown })}</output>;
}

const where = () => JSON.parse(screen.getByTestId("where").textContent!) as { path: string; hash: string; state: unknown };

interface SetupOptions {
  status?: Partial<ChatStatusDto>;
  placement?: "page" | "panel";
  autoFocus?: boolean;
  anchors?: BlockAnchorApi;
  path?: string;
  beforeMount?: (store: ReturnType<typeof createChatStore>) => void;
}

function setup(o: SetupOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls: StreamCall[] = [];
  const signals: AbortSignal[] = [];
  const stream = vi.fn(
    (s: StreamOptions) =>
      new Promise<"ended" | "closed">((resolve, reject) => {
        signals.push(s.signal);
        s.signal.addEventListener("abort", () => reject(s.signal.reason));
        calls.push({ question: s.question, emit: (event) => s.onEvent(event), finish: (result = "ended") => resolve(result) });
      }),
  );
  const fetchOne = vi.fn<typeof fetchConversation>(() => Promise.resolve(structuredClone(server)));
  const store = createChatStore({ userId: USER, queryClient, stream, fetchConversation: fetchOne, sleep: () => Promise.resolve() });
  const holder = createChatHolder(USER);
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  o.beforeMount?.(store);
  const status: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3, ...o.status };
  const conversationView = <ConversationView conversationId={CID} placement={o.placement ?? "page"} status={status} autoFocus={o.autoFocus} />;
  const view = render(
    <MemoryRouter initialEntries={[o.path ?? `/chat/${CID}`]}>
      <QueryClientProvider client={queryClient}>
        <ChatHolderContext.Provider value={holder}>
          {o.anchors === undefined ? conversationView : <BlockAnchorContext.Provider value={o.anchors}>{conversationView}</BlockAnchorContext.Provider>}
        </ChatHolderContext.Provider>
      </QueryClientProvider>
      <Where />
    </MemoryRouter>,
  );
  const call = (i = 0) => calls[i]!;
  const emit = async (...events: ChatStreamEvent[]) => {
    await act(async () => {
      for (const e of events) call(calls.length - 1).emit(e);
    });
  };
  const rereadContent = async () => {
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.conversation(USER, CID) });
    });
  };
  return { ...view, store, stream, calls, signals, call, emit, fetchOne, queryClient, rereadContent };
}

const box = () => screen.getByRole("textbox", { name: "Ask a question…" });

async function ask(text: string) {
  await waitFor(() => expect(contentRequests).toBeGreaterThan(0));
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.keyDown(box(), { key: "Enter" });
}

const logRows = (log: HTMLElement) => within(log).queryAllByRole("listitem").map((li) => li.textContent);
const records = () => screen.queryAllByRole("button", { name: /^Looked things up/ });
const record = () => screen.queryByRole("button", { name: /^Looked things up/ });
/** Opens a closed record and gives its rows. */
function recordRows(button = record()!): (string | null)[] {
  expect(button).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(button);
  return [...document.getElementById(button.getAttribute("aria-controls")!)!.children].map((li) => li.textContent);
}

describe("ConversationView: the steps of a running question", () => {
  it("a read is only read out, not drawn in the conversation, until the answer starts", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), tool(1, SEARCH));
    expect(record()).toBeNull();
    expect(screen.getByText(LIST_ROW).closest('[role="log"]')).toHaveClass("sr-only");
    await v.emit(delta(2, "The answer"));
    expect(record()).toHaveAccessibleName("Looked things up 2 times");
    expect(record()!.compareDocumentPosition(screen.getByText("The answer")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(recordRows()).toEqual([LIST_ROW, SEARCH_ROW]);
  });

  it("a record the person opened stays open through more reads, the end and the stored answer", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "Let me look."));
    expect(recordRows()).toEqual([LIST_ROW]);
    const button = record()!;
    await v.emit(tool(1, SEARCH), delta(2, "Final answer."));
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "Final answer.")]);
    await v.emit(endEvent("complete"));
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.conversation(USER, CID))).toEqual(server));
    expect(records()).toHaveLength(2);
    expect(records()[0]).toBe(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(records()[1]).toHaveAttribute("aria-expanded", "false");
  });

  it("the stored record takes over in place: the same rows in the same opened list, with the names of now", async () => {
    const outline = (title: string): ChatToolDisplay => ({ kind: "outline", noteId: NOTE, title });
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "Let me look."), tool(1, outline("Old name")), tool(1, SEARCH), delta(2, "Final answer."));
    const button = records()[1]!;
    expect(recordRows(button)).toEqual(["Read the outline of ‹Old name›", SEARCH_ROW]);
    const words = screen.getByText("Let me look.");
    const list = document.getElementById(button.getAttribute("aria-controls")!)!;
    const before = [...list.children];
    const stored = (...tools: ChatToolDisplay[]) => ({ steps: [{ step: 0, text: "", tools: [LIST] }, { step: 1, text: "Let me look.", tools }] });
    server = conversation([message(UMID, "user", "What changed?"), { ...message(AMID, "assistant", "Final answer."), record: stored(outline("New name"), SEARCH) }]);
    await v.emit(endEvent("complete"));
    expect(await screen.findByText("New name", { selector: "ul bdi" })).toBeInTheDocument();
    expect(records()[1]).toBe(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveAccessibleName(/^Looked things up 2 times/);
    expect([...list.children]).toEqual(before);
    expect(list.isConnected).toBe(true);
    expect(screen.getAllByText("Let me look.")).toEqual([words]);

    server = conversation([server.messages[0]!, { ...server.messages[1]!, record: { ...stored({ kind: "unavailable", target: "note", readable: true }, SEARCH), cut: { reads: 2 } } }]);
    await v.rereadContent();
    expect(await screen.findByText("Read a note you can't open now", { selector: "li" })).toBeInTheDocument();
    expect(screen.queryByText("New name")).toBeNull();
    expect(button).toHaveAccessibleName(/^Looked things up 4 times/);
  });

  it("after a stop, a later copy of the answer wins over the one fetched right after it", async () => {
    const stored = (display: ChatToolDisplay): ChatMessageDto => ({ ...message(AMID, "assistant", "Part", "stopped", "aborted"), record: { steps: [{ step: 0, text: "", tools: [display] }] } });
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, SEARCH), delta(1, "Part"));
    server = conversation([message(UMID, "user", "What changed?"), stored({ kind: "outline", noteId: NOTE, title: "Plan" })]);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.conversation(USER, CID))).toEqual(server));
    expect(recordRows()).toEqual(["Read the outline of ‹Plan›"]);
    server = conversation([server.messages[0]!, stored({ kind: "unavailable", target: "note", readable: true })]);
    await v.rereadContent();
    expect(await screen.findByText("Read a note you can't open now")).toBeInTheDocument();
    expect(screen.queryByText("Plan")).toBeNull();
  });

  it("an answer read from the server has its record, closed; one without a record has no line", async () => {
    server = conversation([
      message("u1", "user", "One"),
      message("a1", "assistant", "Before records."),
      message("u2", "user", "Two"),
      { ...message("a2", "assistant", "With a record."), record: { steps: [{ step: 0, text: "", tools: [LIST] }, { step: 1, text: "Let me look.", tools: [SEARCH] }] } },
    ]);
    setup();
    const answer = await screen.findByText("With a record.");
    const inOrder = [records()[0]!, screen.getByText("Let me look."), records()[1]!, answer];
    expect(records()).toHaveLength(2);
    inOrder.slice(1).forEach((el, i) => expect(inOrder[i]!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy());
    expect(recordRows(records()[0])).toEqual([LIST_ROW]);
    expect(recordRows(records()[1])).toEqual([SEARCH_ROW]);
    expect(screen.queryByRole("log")).toBeNull();
  });

  it("one line per tool event in a polite log; the streaming answer is outside every live region", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "The answer so far"));
    const log = screen.getByRole("log");
    expect(log).toHaveAttribute("aria-live", "polite");
    expect(logRows(log)).toEqual([LIST_ROW]);
    await v.emit(tool(1, SEARCH), delta(2, "Streaming text"));
    expect(logRows(log)).toEqual([LIST_ROW, SEARCH_ROW]);
    const answer = screen.getByText("Streaming text");
    expect(answer.closest(LIVE)).toBeNull();
    expect(log.textContent).not.toContain("Streaming text");
  });

  it.each([
    ["complete", "Answer complete"],
    ["error", "Error"],
  ] as const)("after an end (%s) the log ends with its status word", async (status, word) => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "Text"));
    expect(screen.getByRole("log")).not.toHaveTextContent(word);
    await v.emit(endEvent(status, status === "error" ? "upstream_error" : undefined));
    expect(screen.getByRole("log").lastElementChild).toHaveTextContent(word);
  });

  it("after Stop the log ends with Stopped", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Text"));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(screen.getByRole("log").lastElementChild).toHaveTextContent("Stopped");
  });
});

describe("ConversationView: the text between the reads and the answer", () => {
  it("text streamed in a step stays in view, looking the same, once that step calls a tool; the answer is only the last step", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Let me check."));
    expect(screen.getByText("Let me check.").closest(LIVE)).toBeNull();
    const look = () => {
      const words = screen.getByText("Let me check.");
      return [words.outerHTML, words.parentElement!.className];
    };
    const streamed = look();
    await v.emit(tool(1, SEARCH));
    expect(look()).toEqual(streamed);
    expect(recordRows()).toEqual([SEARCH_ROW]);
    expect(screen.getByText("Let me check.").closest(LIVE)).toBeNull();
    await v.emit(delta(2, "Final answer."));
    const answer = screen.getByText("Final answer.");
    expect(answer.closest(LIVE)).toBeNull();
    expect(answer).not.toHaveClass("text-muted-foreground");
    expect(screen.getAllByText(/Let me check\.|Final answer\./)).toHaveLength(2);
  });

  it("Copy takes only the answer", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    server = conversation([
      message("u1", "user", "One"),
      { ...message("a1", "assistant", "Final answer."), record: { steps: [{ step: 1, text: "Let me check.", tools: [SEARCH] }] } },
    ]);
    setup();
    await screen.findByText("Let me check.");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Final answer."));
  });

  it("a link in text between the reads opens the note beside this conversation, as one in the answer does", async () => {
    const link = `See [the plan](/notes/${NOTE}).`;
    server = conversation([message("u1", "user", "One"), { ...message("a1", "assistant", link), record: { steps: [{ step: 1, text: link, tools: [SEARCH] }] } }]);
    setup();
    const links = await screen.findAllByRole("link", { name: "the plan" });
    expect(links).toHaveLength(2);
    expect(links[0]!.outerHTML).toBe(links[1]!.outerHTML);
    fireEvent.click(links[0]!);
    expect(where()).toMatchObject({ path: `/notes/${NOTE}`, state: { openChat: CID } });
  });

  it.each(["asked in this tab", "read from the server"])("a bare path in text between the reads gets the note's title and opens it beside this conversation: %s", async (from) => {
    const stored = { ...message(AMID, "assistant", "Final answer."), sources: [{ noteId: NOTE, title: "Plan" }], record: { steps: [{ step: 1, text: `See /notes/${NOTE}`, tools: [SEARCH] }] } };
    const messages = [message(UMID, "user", "What changed?"), stored];
    if (from === "read from the server") server = conversation(messages);
    const v = setup();
    if (from === "asked in this tab") {
      await ask("What changed?");
      await v.emit(conversationEvent(), delta(1, `See /notes/${NOTE}`), tool(1, SEARCH), delta(2, "Final answer."));
      server = conversation(messages);
      await v.emit(endEvent("complete"));
    }
    await waitFor(() => expect(screen.getAllByRole("link", { name: "Plan" })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("link", { name: "Plan" })[0]!);
    expect(where()).toMatchObject({ path: `/notes/${NOTE}`, state: { openChat: CID } });
  });

  it("a stop whose stored answer is empty leaves the text of the last step in view, but not as an answer", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Half a thought"));
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "", "stopped", "aborted")]);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument());
    expect(screen.getAllByText("Half a thought")).toHaveLength(1);
    expect(record()).toBeNull();
    expect(screen.getAllByText("What changed?")).toHaveLength(1);
  });
});

describe("ConversationView: how a question ends", () => {
  it("a save failure keeps the streamed text, says so and rereads nothing", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Streamed text"), endEvent("error", "save_failed", null));
    expect(screen.getByText("Streamed text")).toBeInTheDocument();
    expect(screen.getByText("The answer couldn't be saved and won't be there after you reload.")).toBeInTheDocument();
    expect(v.fetchOne).not.toHaveBeenCalled();
  });

  it("what wasn't fully searched is said as soon as the answer ends, also when it can't be saved", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Nothing did."));
    expect(screen.queryByText(/^Not fully searched/)).toBeNull();
    const end = endEvent("error", "save_failed", null);
    await v.emit({ ...end, data: { ...end.data, searchCut: ["attachment"] } } as ChatStreamEvent);
    expect(screen.getByText("Not fully searched: attachments. The answer may be incomplete.")).toBeInTheDocument();
  });

  it("a cut-off answer with no text gets the sentence for an empty answer", async () => {
    const v = setup();
    await ask("What changed?");
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "", "error", "upstream_length")]);
    await v.emit(conversationEvent(), tool(0, LIST), endEvent("error", "upstream_length"));
    expect(await screen.findByText(/stopped before writing an answer/)).toBeInTheDocument();
  });

  it("at the step limit the steps and the notes read stay with the sentence", async () => {
    const v = setup();
    await ask("What changed?");
    const stored = { ...message(AMID, "assistant", "", "stopped", "step_limit"), sources: [{ noteId: NOTE, title: "Roadmap" }] };
    server = conversation([message(UMID, "user", "What changed?"), stored]);
    await v.emit(conversationEvent(), tool(0, LIST), tool(1, SEARCH), endEvent("stopped", "step_limit"));
    expect(await screen.findByRole("link", { name: "Roadmap" })).toHaveAttribute("href", `/notes/${NOTE}`);
    expect(screen.getByText("Read for this answer")).toBeInTheDocument();
    expect(screen.getByText(/This question took too many steps/)).toBeInTheDocument();
    expect(recordRows()).toEqual([LIST_ROW, SEARCH_ROW]);
  });
});

describe("ConversationView: the empty conversation", () => {
  it("shows the explanation and three examples; an example only fills the input", async () => {
    const v = setup();
    expect(await screen.findByText(/Ask about any note you can read/)).toBeInTheDocument();
    const examples = ["Summarise the notes in this conversation's references.", "Which notes mention meeting decisions?", "Compare two of the notes in the references."];
    for (const text of examples) expect(screen.getByRole("button", { name: text })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: examples[1]! }));
    expect(box()).toHaveValue(examples[1]);
    expect(box()).toHaveFocus();
    expect(v.stream).not.toHaveBeenCalled();
  });

  it("offers no examples when chat can't answer", async () => {
    setup({ status: { available: false, reason: "no_model" } });
    expect(await screen.findByText(/Ask about any note you can read/)).toBeInTheDocument();
    expect(screen.queryAllByRole("button").filter((b) => !box().closest("form")!.contains(b))).toEqual([]);
  });
});

describe("ConversationView: focus", () => {
  it("on the page the input has the focus once mounted", () => {
    setup();
    expect(box()).toHaveFocus();
  });

  it("in the panel the focus is left alone", () => {
    setup({ placement: "panel" });
    expect(box()).not.toHaveFocus();
  });

  it("in the panel with autoFocus the input has the focus once mounted", () => {
    setup({ placement: "panel", autoFocus: true });
    expect(box()).toHaveFocus();
  });

  it("the caret is at the end of a text handed over before the view mounted", () => {
    setup({ beforeMount: (store) => store.setDraft(CID, "handed over") });
    expect(box()).toHaveFocus();
    expect((box() as HTMLTextAreaElement).selectionStart).toBe("handed over".length);
    expect((box() as HTMLTextAreaElement).selectionEnd).toBe("handed over".length);
  });

  it("arriving with this conversation's question already running leaves the focus on the message list, not on Stop", () => {
    setup({ beforeMount: (store) => store.ask(CID, "Already sent") });
    expect(box()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Stop" })).not.toHaveFocus();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Chat" }));
  });

  it("sending from the input moves the focus to Stop", async () => {
    setup();
    fireEvent.change(box(), { target: { value: "Q" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByRole("button", { name: "Stop" })).toHaveFocus();
  });

  it.each(["page", "panel"] as const)("%s: after a failed load Send stays off and the text stays; Try again loads the conversation, and Send comes on by itself", async (placement) => {
    let fail = true;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      fail && String(input) === `/api/ai/chat/conversations/${CID}` ? Promise.resolve(new Response("{}", { status: 400 })) : real(input, init),
    );
    const v = setup({ placement });
    fireEvent.change(box(), { target: { value: "Q" } });
    const again = await screen.findByRole("button", { name: "Try again" });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(v.calls).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fail = false;
    fireEvent.click(again);
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    expect(box()).toHaveValue("Q");
    expect(v.calls).toHaveLength(0);
  });

  it("in the panel with autoFocus while the conversations being answered elsewhere reach the limit the focus goes to the message list", () => {
    setup({
      placement: "panel",
      autoFocus: true,
      status: { answeringMax: 1 },
      beforeMount: (store) => store.ask("77777777-7777-4777-8777-777777777777", "Elsewhere"),
    });
    expect(box()).toBeDisabled();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Chat" }));
  });

  it("in the panel with autoFocus while chat can't answer the focus goes to the message list", () => {
    setup({ placement: "panel", autoFocus: true, status: { available: false, reason: "not_checked" } });
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Chat" }));
  });

  it("on the page while chat can't answer the focus goes to the message list", () => {
    const { container } = setup({ status: { available: false, reason: "not_checked" } });
    expect(document.activeElement).toBe(container.querySelector('[tabindex="-1"]'));
  });
});

describe("ConversationView: the text not sent yet", () => {
  it("is back after the view unmounts and mounts again", async () => {
    const v = setup();
    await waitFor(() => expect(contentRequests).toBe(1));
    fireEvent.change(box(), { target: { value: "half a question" } });
    v.unmount();
    const holder = createChatHolder(USER);
    holder.store = v.store;
    render(
      <MemoryRouter>
        <QueryClientProvider client={v.queryClient}>
          <ChatHolderContext.Provider value={holder}>
            <ConversationView conversationId={CID} placement="page" status={{ enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 }} />
          </ChatHolderContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(box()).toHaveValue("half a question");
  });
});

describe("ConversationView: questions asked here line up with the stored messages", () => {
  it("content reread during a question that already holds it shows the question once", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Part"));
    server = conversation([message(UMID, "user", "What changed?")]);
    await v.rereadContent();
    await waitFor(() => expect(contentRequests).toBe(2));
    expect(screen.getAllByText("What changed?")).toHaveLength(1);
    expect(screen.getByText("Part")).toBeInTheDocument();
  });

  it("after a complete end the answer stays until the content is reread, then shows once", async () => {
    const v = setup();
    await ask("What changed?");
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "Final answer."), endEvent("complete"));
    await waitFor(() => expect(contentRequests).toBe(2));
    expect(screen.getByText("Final answer.")).toBeInTheDocument();
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "Final answer.")]);
    await act(async () => release());
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.conversation(USER, CID))).toEqual(server));
    expect(screen.getAllByText("Final answer.")).toHaveLength(1);
    expect(screen.getAllByText("What changed?")).toHaveLength(1);
    expect(recordRows()).toEqual([LIST_ROW]);
  });

  it("after a stop, the stored message replaces the streamed one: steps stay and the answer shows once", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, SEARCH), delta(1, "Part"));
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "Part", "stopped", "aborted")]);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(v.fetchOne).toHaveBeenCalled());
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.conversation(USER, CID))).toEqual(server));
    expect(recordRows()).toEqual([SEARCH_ROW]);
    expect(screen.getAllByText("Part")).toHaveLength(1);
    expect(screen.getAllByText("What changed?")).toHaveLength(1);
    expect(screen.getAllByText("Stopped").length).toBeGreaterThan(0);
  });

  it("Stop before the server answers takes the question off the list and puts it back in the input", async () => {
    setup();
    await ask("Too early");
    expect(screen.getByText("Too early", { selector: "div" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(screen.queryByText("Too early", { selector: "div" })).not.toBeInTheDocument();
    expect(box()).toBeEnabled();
    expect(box()).toHaveValue("Too early");
  });

  it("a question can be asked right after a stop", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Part"));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.change(box(), { target: { value: "And now?" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(v.stream).toHaveBeenCalledTimes(2);
    expect(v.call(1).question).toBe("And now?");
  });

  it("a save failure is drawn once, at its stored question, before later questions", async () => {
    server = conversation([message("u0", "user", "Earlier"), message("a0", "assistant", "Earlier answer")]);
    const v = setup();
    expect(await screen.findByText("Earlier answer")).toBeInTheDocument();
    await ask("Second");
    await v.emit(conversationEvent(), delta(1, "Streamed"), endEvent("error", "save_failed", null));
    act(() => v.call(0).finish());
    server = conversation([...server.messages, message(UMID, "user", "Second")]);
    await v.rereadContent();
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.conversation(USER, CID))).toEqual(server));
    expect(screen.getAllByText("Second")).toHaveLength(1);
    expect(screen.getByText("Streamed")).toBeInTheDocument();

    await ask("Third");
    await v.emit(conversationEvent("u2"), delta(1, "Third answer"), endEvent("complete", undefined, "a2"));
    server = conversation([...server.messages, message("u2", "user", "Third"), message("a2", "assistant", "Third answer")]);
    await v.rereadContent();
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.conversation(USER, CID))).toEqual(server));
    const items = screen.getAllByRole("listitem").filter((li) => li.parentElement?.tagName === "OL");
    expect(items.map((li) => li.textContent)).toEqual([
      "Earlier",
      "AnswerEarlier answer",
      expect.stringMatching(/^SecondErrorAnswerStreamedThe answer couldn't be saved/),
      expect.stringMatching(/^ThirdAnswer completeAnswerThird answer$/),
    ]);
    expect(screen.getAllByText("Second")).toHaveLength(1);
  });
});

describe("ConversationView: coming back to a conversation on a phone", () => {
  let height: number;
  let top: number;
  let resize: () => void;
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  beforeEach(() => {
    stubLayoutTier("phone");
    rememberChatPlace("default", null);
    height = 1000;
    top = 0;
    const observers: (() => void)[] = [];
    resize = () => act(() => observers.forEach((cb) => cb()));
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observers.push(cb); } observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => 200);
    // Set before the mount: the place is restored while the list is being put on screen.
    Object.defineProperty(Element.prototype, "scrollTop", { configurable: true, get: () => top, set: (n: number) => { top = Math.max(0, Math.min(n, height - 200)); } });
    server = conversation([message(UMID, "user", "First"), message(AMID, "assistant", "Done.")]);
  });
  afterEach(() => {
    Object.defineProperty(Element.prototype, "scrollTop", original);
    vi.restoreAllMocks();
    rememberChatPlace("default", null);
  });
  const shown = async (o: SetupOptions = {}) => {
    const v = setup(o);
    await screen.findByText("Done.");
    return { ...v, list: screen.getByRole("region", { name: "Chat" }) };
  };
  const scrollTo = (list: HTMLElement, to: number) => {
    top = to;
    fireEvent.scroll(list);
  };

  it("the list is where it was left, also once the answers are drawn to their full height", async () => {
    const first = await shown();
    expect(top).toBe(800);
    scrollTo(first.list, 500);
    first.unmount();
    // Formatted text is drawn a moment later, so at first the list is too short for the place.
    height = 400;
    top = 0;
    const second = await shown();
    expect(top).toBe(200);
    fireEvent.scroll(second.list);
    height = 900;
    resize();
    expect(top).toBe(500);
    // The browser keeps what is in view in place while text above it grows, and reports that before the observer runs.
    height = 1000;
    scrollTo(second.list, 600);
    resize();
    expect(top).toBe(500);
  });

  it("a scroll of the person's own ends that, and a new question goes to the end", async () => {
    rememberChatPlace("default", 500);
    const v = await shown();
    expect(top).toBe(500);
    scrollTo(v.list, 300);
    resize();
    expect(top).toBe(300);
    v.unmount();
    const again = await shown();
    expect(top).toBe(300);
    await ask("What changed?");
    expect(again.calls).toHaveLength(1);
    expect(top).toBe(800);
  });

  it("left at the end, it follows the answers as before", async () => {
    const first = await shown();
    scrollTo(first.list, 500);
    scrollTo(first.list, 800);
    first.unmount();
    height = 1600;
    await shown();
    expect(top).toBe(1400);
  });

  it("a question asked here before doesn't lose the place while the messages are read again", async () => {
    rememberChatPlace("default", 500);
    await shown({ beforeMount: (store) => store.ask(CID, "What changed?") });
    expect(top).toBe(500);
  });

  it("the person's own scroll counts also while the answer is growing", async () => {
    rememberChatPlace("default", 500);
    const { list } = await shown();
    height = 1100;
    fireEvent.wheel(list);
    scrollTo(list, 460);
    resize();
    expect(top).toBe(460);
  });

  it("on a desktop, and in a panel, a conversation opens at its end", async () => {
    rememberChatPlace("default", 500);
    const panel = await shown({ placement: "panel" });
    expect(top).toBe(800);
    panel.unmount();
    stubLayoutTier("docked");
    await shown();
    expect(top).toBe(800);
  });
});

describe("ConversationView: scrolling", () => {
  it("a new width is not the person scrolling: the list goes on following the answer", async () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observers.push(cb); } observe() {} unobserve() {} disconnect() {} });
    const v = setup();
    const list = screen.getByRole("region", { name: "Chat" });
    const sizes = { width: 900, height: 1000 };
    let top = 0;
    Object.defineProperty(list, "clientWidth", { configurable: true, get: () => sizes.width });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => sizes.height });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (n: number) => { top = Math.min(n, sizes.height - 200); } });
    await ask("What changed?");
    act(() => observers.forEach((cb) => cb()));
    await v.emit(conversationEvent(), delta(1, "Part"));
    expect(top).toBe(800);
    // The text wraps into more lines, and the browser moves the list and reports it before the observer runs.
    sizes.width = 500;
    sizes.height = 1600;
    top = 900;
    fireEvent.scroll(list);
    act(() => observers.forEach((cb) => cb()));
    expect(top).toBe(1400);
    vi.unstubAllGlobals();
  });

  it("follows a streaming answer, and stops following once the person scrolls up", async () => {
    const v = setup();
    const list = v.container.querySelector<HTMLElement>('[tabindex="-1"]')!;
    let height = 1000;
    let top = 0;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (n: number) => { top = n; } });
    await ask("What changed?");
    expect(top).toBe(1000);
    height = 1400;
    await v.emit(conversationEvent(), delta(1, "Part one"));
    expect(top).toBe(1400);
    top = 100;
    fireEvent.scroll(list);
    height = 1800;
    await v.emit(delta(1, " and two"));
    expect(top).toBe(100);
  });

  it("stays at the bottom when the list gets shorter or an answer is drawn later than its text, unless the person scrolled up", async () => {
    const resized: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    let disconnected = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(el: Element) {
          if (el.closest('[role="region"]') === null) return;
          observed.push(el);
          resized.push(this.callback);
        }
        unobserve() {}
        disconnect() {
          disconnected++;
        }
      },
    );
    const { unmount } = setup();
    const list = screen.getByRole("region", { name: "Chat" });
    let top = 0;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (n: number) => { top = n; } });
    expect(observed).toEqual([list, list.firstElementChild]);
    const resize = () => resized.forEach((callback) => callback([], {} as ResizeObserver));
    resize();
    expect(top).toBe(1000);
    top = 100;
    fireEvent.scroll(list);
    resize();
    expect(top).toBe(100);
    const scrollTo = (n: number) => {
      top = n;
      fireEvent.scroll(list);
    };
    // A slow scroll up, still close to the end.
    scrollTo(800);
    scrollTo(790);
    resize();
    expect(top).toBe(790);
    scrollTo(795);
    resize();
    expect(top).toBe(1000);
    const before = disconnected;
    unmount();
    expect(disconnected).toBeGreaterThan(before);
  });
});

describe("ConversationView: the text being written stays in view", () => {
  /** Text is laid out at `perLine` characters a line of 20 px, and a minimum height set on an element adds to it. */
  function layout(list: HTMLElement, view: number, perLine: number) {
    const page = { perLine };
    let top = 0;
    const height = () => {
      const reserved = [...list.querySelectorAll<HTMLElement>("*")].reduce((sum, el) => sum + (parseFloat(el.style.minHeight) || 0), 0);
      return Math.max(view, reserved, Math.ceil(list.textContent.length / page.perLine) * 20);
    };
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get(this: HTMLElement) { return Math.ceil(this.textContent.length / page.perLine) * 20; } });
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => view });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => Math.min(top, height() - view), set: (n: number) => { top = Math.max(0, Math.min(n, height() - view)); } });
    /** How far the end of the text is above the visible part's end; the text is out of view from `view` on. */
    return { page, gap: () => list.scrollTop + view - Math.ceil(list.textContent.length / page.perLine) * 20 };
  }
  const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
  afterEach(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight);
  });

  it("after the list got wider and the text wraps into fewer lines", async () => {
    const v = setup();
    const { page, gap } = layout(screen.getByRole("region", { name: "Chat" }), 200, 40);
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "word ".repeat(400)));
    page.perLine = 100;
    await v.emit(delta(1, "more"));
    expect(gap()).toBe(0);
  });

  it("after a tall text moved above the reads, in a low window", async () => {
    const v = setup();
    const { gap } = layout(screen.getByRole("region", { name: "Chat" }), 200, 40);
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "word ".repeat(400)));
    await v.emit(tool(1, SEARCH), delta(2, "Short final answer. ".repeat(30)));
    expect(gap()).toBe(0);
  });
});

describe("ConversationView: opening the record", () => {
  /** The open record adds 200 px to a list of `base`; the browser keeps `scrollTop` within it. */
  function layout(list: HTMLElement, view: number, base: number) {
    let top = 0;
    const height = () => Math.max(view, base + (record()?.getAttribute("aria-expanded") === "true" ? 200 : 0));
    const clamp = (n: number) => Math.max(0, Math.min(n, height() - view));
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => view });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => (top = clamp(top)), set: (n: number) => { top = clamp(n); } });
    return { grow: (n: number) => (base += n) };
  }

  it("at the end of the list leaves the list where it is; closing it goes back to following the answer", async () => {
    const v = setup();
    const list = screen.getByRole("region", { name: "Chat" });
    const page = layout(list, 300, 1000);
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "Part"));
    expect(list.scrollTop).toBe(700);
    fireEvent.click(record()!);
    page.grow(50);
    await v.emit(delta(1, " two"));
    expect(list.scrollTop).toBe(700);
    list.scrollTop = 960;
    fireEvent.click(record()!);
    page.grow(50);
    await v.emit(delta(1, " three"));
    expect(list.scrollTop).toBe(800);
  });

  it("in a list that still fits keeps following", async () => {
    const v = setup();
    const list = screen.getByRole("region", { name: "Chat" });
    const page = layout(list, 600, 100);
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "Part"));
    fireEvent.click(record()!);
    page.grow(700);
    await v.emit(delta(1, " two"));
    expect(list.scrollTop).toBe(400);
  });
});

describe("ConversationView: opening the record of an answer read from the server", () => {
  it("leaves the list where it is when something is drawn later", async () => {
    let resized!: () => void;
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { resized = cb; } observe() {} disconnect() {} });
    server = conversation([message("u1", "user", "One"), { ...message("a1", "assistant", "Answer."), record: { steps: [{ step: 0, text: "", tools: [LIST] }] } }]);
    setup();
    await screen.findByText("Answer.");
    const list = screen.getByRole("region", { name: "Chat" });
    const height = () => (record()!.getAttribute("aria-expanded") === "true" ? 1200 : 1000);
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 300 });
    list.scrollTop = 700;
    fireEvent.click(record()!);
    act(() => resized());
    expect(list.scrollTop).toBe(700);
  });
});

describe("ConversationView: the text inset", () => {
  const inputFrame = () => box().closest(".shrink-0")!;

  it("on the page the list and the box share one column, inside the scroll area and beside the same gutter", () => {
    setup();
    const list = screen.getByRole("region", { name: "Chat" });
    for (const el of [list, inputFrame()]) {
      expect(el).not.toHaveClass("px-3");
      expect(el.children).toHaveLength(1);
      expect(el.firstElementChild!.className).toBe(conversationColumn("standard"));
    }
    expect(list).toHaveClass("sm:[scrollbar-gutter:stable]");
    expect(inputFrame()).toHaveClass("sm:pr-[var(--scrollbar-size)]");
  });

  it.each(["wide", "full"] as const)("on the page the list and the box take the conversation's saved width: %s", (width) => {
    setContentWidth({ conversationId: CID }, width);
    setup();
    for (const el of [screen.getByRole("region", { name: "Chat" }), inputFrame()]) {
      expect(el.firstElementChild!.className).toBe(conversationColumn(width));
    }
  });

  it("the panel ignores the conversation's saved width", () => {
    setContentWidth({ conversationId: CID }, "full");
    setup({ placement: "panel" });
    for (const el of [screen.getByRole("region", { name: "Chat" }), inputFrame()]) {
      expect(el.firstElementChild).not.toHaveAttribute("class");
    }
  });

  it.each([
    ["at its bottom stays there", 800, 1000],
    ["scrolled up stays put", 100, 100],
  ])("a list %s when the width changes and its text wraps anew", (_name, from, to) => {
    setup();
    const list = screen.getByRole("region", { name: "Chat" });
    let top = from;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (n: number) => (top = n) });
    fireEvent.scroll(list);
    act(() => setContentWidth({ conversationId: CID }, "full"));
    expect(top).toBe(to);
  });

  it("is 12 px in the panel, matching the panel headers", () => {
    setup({ placement: "panel" });
    for (const el of [screen.getByRole("region", { name: "Chat" }), inputFrame()]) {
      expect(el).toHaveClass("px-3");
      expect(el).not.toHaveClass("px-4");
    }
  });
});

describe("ConversationView: the size of the text", () => {
  const BIG = "in-data-note-text:text-base";

  it.each([
    ["page", true],
    ["panel", false],
  ] as const)("in the %s", async (placement, noteSize) => {
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "The answer.\n\n## Part\n\n| a |\n|---|\n| b |")]);
    setup({ placement });
    const answer = await screen.findByText("The answer.");
    expect(answer.closest("[data-note-text]") !== null).toBe(noteSize);
    expect(answer.closest(".leading-relaxed")).toHaveClass("text-sm", BIG, "in-data-note-text:leading-normal");
    for (const el of [screen.getByText("What changed?"), screen.getByText("Part"), screen.getByRole("table")]) expect(el).toHaveClass("text-sm", BIG);
  });

  it("text-base is still the size BlockNote gives a paragraph", () => {
    const css = readFileSync(`${process.cwd()}/node_modules/@blocknote/react/dist/style.css`, "utf8");
    expect(css).toMatch(/\.bn-default-styles\s*\{[^}]*font-size:\s*16px/);
    expect(css).toMatch(/\.bn-block-outer\s*\{[^}]*line-height:\s*1\.5\b/);
  });
});

describe("ConversationView: the panel opens at the latest message", () => {
  it("scrolls the list to the bottom once the content is there", async () => {
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "The answer.")]);
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    setup({ placement: "panel" });
    const list = screen.getByRole("region", { name: "Chat" });
    let top = 0;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => 900 });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (n: number) => { top = n; } });
    await act(async () => release());
    expect(await screen.findByText("The answer.")).toBeInTheDocument();
    expect(top).toBe(900);
  });
});

describe("ConversationView: links in an answer", () => {
  const answerWith = (text: string, sources: ChatMessageDto["sources"] = []) => {
    server = conversation([message(UMID, "user", "Where is it?"), { ...message(AMID, "assistant", text), sources }]);
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("on a desktop a link in the text takes the conversation along to the note's panel", async () => {
    answerWith(`See [Plan](/notes/${OTHER}#b-k1).`);
    setup();
    fireEvent.click(await screen.findByRole("link", { name: "Plan" }));
    expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "#b-k1", state: { openChat: CID } });
  });

  it("on a desktop a note in Read for this answer takes the conversation along too", async () => {
    answerWith("Done.", [{ noteId: OTHER, title: "Roadmap" }]);
    setup({ placement: "panel" });
    fireEvent.click(await screen.findByRole("link", { name: "Roadmap" }));
    expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "", state: { openChat: CID } });
  });

  it("the answer still streaming takes the conversation along as well", async () => {
    const v = setup();
    await ask("Where is it?");
    await v.emit(conversationEvent(), delta(1, `It is in [Plan](/notes/${OTHER}).`));
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "", state: { openChat: CID } });
  });

  it("a Ctrl+click or a middle click is left to the browser", async () => {
    answerWith(`See [Plan](/notes/${OTHER}).`, [{ noteId: OTHER, title: "Roadmap" }]);
    setup();
    for (const name of ["Plan", "Roadmap"]) {
      fireEvent.click(await screen.findByRole("link", { name }), { ctrlKey: true });
      fireEvent.click(screen.getByRole("link", { name }), { button: 1 });
    }
    expect(where()).toEqual({ path: `/chat/${CID}`, hash: "", state: null });
  });

  it("on a phone both kinds only open the note", async () => {
    stubLayoutTier("phone");
    answerWith(`See [Plan](/notes/${OTHER}#b-k1).`, [{ noteId: NOTE, title: "Roadmap" }]);
    setup();
    fireEvent.click(await screen.findByRole("link", { name: "Plan" }));
    expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "#b-k1", state: null });
    fireEvent.click(screen.getByRole("link", { name: "Roadmap" }));
    expect(where()).toEqual({ path: `/notes/${NOTE}`, hash: "", state: null });
  });

  const edited = (): ChatNoteEditsDto[] => [
    {
      note: { id: OTHER, title: "Roadmap", path: "/n/alice/roadmap", groupName: null, own: true, canEdit: true },
      automatic: false,
      leftOut: 0,
      places: [{ id: "p1", state: "pending", blockId: "k1", canRevert: false }],
    },
  ];

  it.each([["", true], [" \n", true], ["Shortened.", false]])("the card sums up the changes when the answer's text is %j: %s", async (text, summed) => {
    server = conversation([message(UMID, "user", "Shorten it"), { ...message(AMID, "assistant", text), edits: edited() }]);
    setup();
    await screen.findByRole("link", { name: "Go to the change" });
    expect(screen.queryByText("Suggested 1 change") !== null).toBe(summed);
  });

  it("on a phone a change names the conversation to come back to; on a desktop the conversation goes along", async () => {
    server = conversation([message(UMID, "user", "Shorten it"), { ...message(AMID, "assistant", "Shortened."), edits: edited() }]);
    const { unmount } = setup();
    fireEvent.click(await screen.findByRole("link", { name: "Go to the change" }));
    expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "#b-k1", state: { openChat: CID } });
    unmount();
    stubLayoutTier("phone");
    setup();
    fireEvent.click(await screen.findByRole("link", { name: "Go to the change" }));
    expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "#b-k1", state: { fromChat: { id: CID, key: "default", idx: null } } });
    expect(readFromChat(where().state)).not.toBeNull();
  });

  describe("beside the note being viewed", () => {
    const anchors = () => ({ currentNoteId: HERE.toUpperCase(), requestAnchor: vi.fn(), scrollToTop: vi.fn() });

    it("a link to that note scrolls within the page instead of navigating", async () => {
      const a = anchors();
      answerWith(`See [Here](/notes/${HERE}#b-k1) and [There](/notes/${OTHER}#b-k1).`);
      setup({ placement: "panel", anchors: a, path: NOTE_PATH });
      fireEvent.click(await screen.findByRole("link", { name: "Here" }));
      expect(a.requestAnchor).toHaveBeenCalledWith("k1");
      expect(where()).toEqual({ path: NOTE_PATH, hash: "#b-k1", state: null });
      fireEvent.click(screen.getByRole("link", { name: "There" }));
      expect(a.requestAnchor).toHaveBeenCalledTimes(1);
      expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "#b-k1", state: { openChat: CID } });
    });

    it("a link to that note without a block goes to its top", async () => {
      const a = anchors();
      answerWith(`See [Here](/notes/${HERE}).`);
      setup({ placement: "panel", anchors: a, path: NOTE_PATH });
      fireEvent.click(await screen.findByRole("link", { name: "Here" }));
      expect(a.scrollToTop).toHaveBeenCalledTimes(1);
      expect(where()).toEqual({ path: NOTE_PATH, hash: "", state: null });
    });

    it("a Ctrl+click or a middle click on that note in Read for this answer is left to the browser", async () => {
      const a = anchors();
      answerWith("Done.", [{ noteId: HERE, title: "This one" }]);
      setup({ placement: "panel", anchors: a, path: NOTE_PATH });
      fireEvent.click(await screen.findByRole("link", { name: "This one" }), { ctrlKey: true });
      fireEvent.click(screen.getByRole("link", { name: "This one" }), { button: 1 });
      expect(a.scrollToTop).not.toHaveBeenCalled();
      expect(where()).toEqual({ path: NOTE_PATH, hash: "", state: null });
    });

    it("that note in Read for this answer goes to its top; another note navigates with the conversation", async () => {
      const a = anchors();
      answerWith("Done.", [
        { noteId: HERE, title: "This one" },
        { noteId: OTHER, title: "Roadmap" },
      ]);
      setup({ placement: "panel", anchors: a, path: NOTE_PATH });
      fireEvent.click(await screen.findByRole("link", { name: "This one" }));
      expect(a.scrollToTop).toHaveBeenCalledTimes(1);
      expect(where()).toEqual({ path: NOTE_PATH, hash: "", state: null });
      fireEvent.click(screen.getByRole("link", { name: "Roadmap" }));
      expect(where()).toEqual({ path: `/notes/${OTHER}`, hash: "", state: { openChat: CID } });
    });
  });
});

describe("ConversationView: unmounting during an answer", () => {
  it("aborts nothing", async () => {
    const v = setup({ placement: "panel" });
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Part"));
    v.unmount();
    expect(v.signals).toHaveLength(1);
    expect(v.signals[0]!.aborted).toBe(false);
  });
});

const WITHOUT = "There were no references to read, so no note or file was read for this answer. It comes from the model's own knowledge.";

describe("ConversationView: an answer without references", () => {
  it("the line shows once text is written, stays after the end, and after the stored answer takes over", async () => {
    const v = setup();
    await ask("What is a funnel?");
    await v.emit(conversationEvent(), tool(0, { kind: "no_references" }));
    expect(screen.queryByText(WITHOUT)).toBeNull();
    await v.emit(delta(1, "A cone"));
    expect(screen.getByText(WITHOUT)).toBeInTheDocument();
    expect(within(screen.getByRole("log")).queryByText(WITHOUT)).toBeNull();
    await v.emit(endEvent("complete"));
    expect(screen.getByText(WITHOUT)).toBeInTheDocument();
    server = conversation([message(UMID, "user", "What is a funnel?"), { ...message(AMID, "assistant", "A cone."), withoutReferences: true }]);
    await v.rereadContent();
    expect(await screen.findByText("A cone.")).toBeInTheDocument();
    expect(screen.getByText(WITHOUT)).toBeInTheDocument();
  });

  it("read from the server, only the answer marked so has the line, also in a conversation limited to its references", async () => {
    server = {
      ...conversation([
        message("u1", "user", "One"),
        { ...message("a1", "assistant", "From the model."), withoutReferences: true },
        message("u2", "user", "Two"),
        message("a2", "assistant", "From the notes."),
      ]),
      referencesOnly: true,
    };
    setup();
    const marked = (await screen.findByText("From the model.")).closest("li")!;
    expect(within(marked).getByText(WITHOUT)).toBeInTheDocument();
    expect(screen.getAllByText(WITHOUT)).toHaveLength(1);
  });

  it("another running answer has no line", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "Text"));
    expect(screen.queryByText(WITHOUT)).toBeNull();
  });
});

describe("ConversationView: limited to its references", () => {
  const refsUrl = `/api/ai/chat/conversations/${CID}/references`;
  const NOTE_REF: NoteReferenceDto = { id: "r1", kind: "note", accessible: true, noteId: NOTE, title: "Plan", path: NOTE_PATH };
  const FILE_REF: NoteReferenceDto = { id: "r2", kind: "file", accessible: true, itemId: "i2", fileName: "a.pdf", mime: "application/pdf", size: 1 };
  const LINK_REF: NoteReferenceDto = { id: "r3", kind: "link", accessible: true, itemId: "i3", url: "https://example.com/", title: null };
  const HIDDEN_REF: NoteReferenceDto = { id: "r4", kind: "note", accessible: false };
  let refs: NoteReferenceDto[];
  let refsHold: Promise<void> | null;
  let patches: unknown[];
  const noticeBox = () => screen.queryByTestId("scope-notice");

  beforeEach(() => {
    refs = [];
    refsHold = null;
    patches = [];
    server = { ...conversation([]), referencesOnly: true };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === refsUrl) {
          if (init?.method === "POST") refs = [NOTE_REF];
          else if (refsHold) await refsHold;
          return new Response(JSON.stringify({ references: refs }), { status: 200 });
        }
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as { references_only: boolean };
          patches.push(body);
          server = { ...server, referencesOnly: body.references_only };
          return new Response(JSON.stringify({ id: CID, title: "Q", referencesOnly: body.references_only }), { status: 200 });
        }
        contentRequests++;
        return new Response(JSON.stringify(server), { status: 200 });
      }),
    );
  });

  it.each([
    ["no references", true, []],
    ["links only", true, [LINK_REF]],
    ["only a note the person can't open", true, [HIDDEN_REF]],
    ["one note", false, [LINK_REF, NOTE_REF]],
    ["one file", false, [FILE_REF]],
  ] as const)("%s: the notice shows: %s", async (_name, shown, list) => {
    refs = [...list];
    const v = setup();
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.references(USER, CID))).toEqual(refs));
    await screen.findByText(/^Ask about the notes and files in this conversation's references\./);
    expect(noticeBox() !== null).toBe(shown);
  });

  it("looking in all notes there is no notice and the usual explanation", async () => {
    server = conversation([]);
    const v = setup();
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.references(USER, CID))).toEqual([]));
    expect(await screen.findByText(/^Ask about any note you can read/)).toBeInTheDocument();
    expect(noticeBox()).toBeNull();
  });

  it("not while the references load; it stands above the box, in the panel too", async () => {
    let open!: () => void;
    refsHold = new Promise((resolve) => (open = resolve));
    setup({ placement: "panel" });
    await screen.findByText(/^Ask about the notes and files/);
    expect(noticeBox()).toBeNull();
    await act(async () => open());
    await waitFor(() => expect(noticeBox()).toBeInTheDocument());
    expect(noticeBox()!.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(noticeBox()).toHaveTextContent("This conversation has no references to read yet. You can still ask: answers then come from the model's own knowledge.");
  });

  it("a question can be sent while the notice shows, and carries the limit", async () => {
    const v = setup();
    await waitFor(() => expect(noticeBox()).toBeInTheDocument());
    await ask("What is a funnel?");
    expect(v.stream).toHaveBeenCalledWith(expect.objectContaining({ question: "What is a funnel?", referencesOnly: true }));
  });

  it("Pick notes opens the note picker with the focus on +, and the notice goes once a note is added", async () => {
    setup();
    await waitFor(() => expect(noticeBox()).toBeInTheDocument());
    const pick = within(noticeBox()!).getByRole("button", { name: "Pick notes" });
    pick.focus();
    fireEvent.click(pick);
    expect(screen.getByRole("button", { name: "Add references" })).toHaveFocus();
    fireEvent.click(await screen.findByRole("button", { name: "add note" }));
    await waitFor(() => expect(noticeBox()).toBeNull());
    expect(screen.getByRole("button", { name: "Add references" })).toHaveFocus();
  });

  it("Look in all notes takes the notice away at once, saves, and leaves the focus on +", async () => {
    setup();
    await waitFor(() => expect(noticeBox()).toBeInTheDocument());
    const all = within(noticeBox()!).getByRole("button", { name: "Look in all notes" });
    all.focus();
    fireEvent.click(all);
    expect(noticeBox()).toBeNull();
    expect(screen.getByRole("button", { name: "Add references" })).toHaveFocus();
    await waitFor(() => expect(patches).toEqual([{ references_only: false }]));
    expect(await screen.findByText(/^Ask about any note you can read/)).toBeInTheDocument();
  });

  it.each([
    ["at its bottom stays there", 800, 1000],
    ["scrolled up stays put", 100, 100],
  ])("a list %s when the notice appears", async (_name, from, to) => {
    refs = [NOTE_REF];
    server = { ...conversation([message(UMID, "user", "Q"), message(AMID, "assistant", "A")]), referencesOnly: true };
    const v = setup();
    await screen.findByText("A");
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.references(USER, CID))).toEqual(refs));
    const list = screen.getByRole("region", { name: "Chat" });
    let top = from;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (n: number) => (top = n) });
    fireEvent.scroll(list);
    act(() => void v.queryClient.setQueryData(chatKeys.references(USER, CID), []));
    await waitFor(() => expect(noticeBox()).toBeInTheDocument());
    expect(top).toBe(to);
  });
});

describe("ConversationView: the corner stack", () => {
  function renderIn(placement: "page" | "panel", panelOpen = false) {
    const holder = createChatHolder(USER);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (open: boolean) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ChatHolderContext.Provider value={holder}>
            <ReferencesProvider value={{ ...NOOP_REFERENCES, enabled: true, count: 3, mode: open ? "panel" : null, panelOpen: open }}>
              <ConversationView conversationId={CID} placement={placement} status={{ enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 }} />
            </ReferencesProvider>
          </ChatHolderContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    const view = render(ui(panelOpen));
    return { setOpen: (open: boolean) => view.rerender(ui(open)) };
  }

  const boxRow = () => box().closest(".shrink-0")!;

  it("the page has it last, after the box, held at a note's height above the card's bottom however tall the box is", () => {
    renderIn("page");
    const holder = screen.getByTestId("corner-anchor").parentElement!;
    expect(holder.className).toBe(`absolute inset-x-0 ${ABOVE_BACKLINKS_ROW}`);
    expect(holder.parentElement).toHaveClass("relative");
    expect([...holder.parentElement!.children]).toEqual([screen.getByRole("region", { name: "Chat" }), boxRow(), holder]);
  });

  it.each([
    ["overlay", true, true],
    ["overlay", false, false],
    ["docked", true, false],
  ] as const)("%s, panel open %s: the box and the notice end before the stack beside the panel: %s", (tier, open, narrowed) => {
    stubLayoutTier(tier);
    renderIn("page", open);
    expect(screen.getByTestId("corner-stack")).toBeInTheDocument();
    expect(boxRow().classList.contains(FLOATING_PANEL_BOTTOM_ROW)).toBe(narrowed);
    expect(boxRow().classList.contains("sm:pr-[var(--scrollbar-size)]")).toBe(!narrowed);
    expect(boxRow().firstElementChild!.className).toBe(narrowed ? "px-4" : conversationColumn("standard"));
    // The panel lies over the list, as over a note.
    expect(screen.getByRole("region", { name: "Chat" }).firstElementChild!.className).toBe(conversationColumn("standard"));
  });

  it.each([
    ["at its bottom stays there", 800, 1000],
    ["scrolled up stays put", 100, 100],
  ])("a list %s when the floating panel makes the box narrower and taller", (_name, from, to) => {
    stubLayoutTier("overlay");
    const v = renderIn("page");
    const list = screen.getByRole("region", { name: "Chat" });
    let top = from;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (n: number) => (top = n) });
    fireEvent.scroll(list);
    v.setOpen(true);
    expect(top).toBe(to);
  });

  it("opening and closing the floating panel keeps the box's text, caret and focus", () => {
    stubLayoutTier("overlay");
    const v = renderIn("page");
    const field = box() as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "What changed?" } });
    field.focus();
    field.setSelectionRange(4, 4);
    for (const open of [true, false]) {
      v.setOpen(open);
      expect(boxRow().classList.contains(FLOATING_PANEL_BOTTOM_ROW)).toBe(open);
      expect(box()).toBe(field);
      expect(field).toHaveFocus();
      expect([field.value, field.selectionStart]).toEqual(["What changed?", 4]);
    }
  });

  it("the panel beside a note has none: the note draws its own", () => {
    renderIn("panel");
    expect(screen.queryByTestId("corner-anchor")).toBeNull();
  });
});

describe("ConversationView's + menu", () => {
  const refsUrl = (id: string) => `/api/ai/chat/conversations/${id}/references`;
  const confirmed = "Added to this conversation's references.";

  beforeEach(() => {
    uploadLibraryFile.mockReset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `/api/ai/chat/conversations/${CID}` || url === `/api/ai/chat/conversations/${OTHER}`) return new Response(JSON.stringify({ ...server, id: url.slice(-36) }), { status: 200 });
        if (url === refsUrl(CID) || url === refsUrl(OTHER)) {
          const references = method === "POST" ? [{ id: "r-beta", kind: "note", accessible: true, noteId: "n-beta", title: "Beta", path: "/n/alice/beta" }] : [];
          return new Response(JSON.stringify({ references }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      }),
    );
  });

  function renderView({ placement, mode, id = CID }: { placement: "page" | "panel"; mode: ReferencesMode | null; id?: string }) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const holder = createChatHolder(USER);
    const store = createChatStore({ userId: USER, queryClient, stream: vi.fn(), fetchConversation: vi.fn(), sleep: () => Promise.resolve() });
    holder.store = store;
    const status: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
    const ui = (conversationId: string) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ChatHolderContext.Provider value={holder}>
            <ReferencesProvider value={{ ...NOOP_REFERENCES, enabled: true, mode, panelOpen: mode === "panel" }}>
              <ConversationView conversationId={conversationId} placement={placement} status={status} />
            </ReferencesProvider>
            <Toaster />
          </ChatHolderContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    const view = render(ui(id));
    return { ...view, show: (next: string) => view.rerender(ui(next)) };
  }

  async function addNote() {
    pressTrigger(screen.getByRole("button", { name: "Add references" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Pick notes" }));
    });
    fireEvent.click(await screen.findByRole("button", { name: "add note" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "notes" })).not.toBeInTheDocument());
    await act(async () => undefined);
  }

  it.each([
    ["page", null, true],
    ["page", "panel", false],
    ["page", "sheet", false],
    ["panel", null, true],
    ["panel", "panel", true],
  ] as const)("on the %s with the references %s open, an add is confirmed by a toast: %s", async (placement, mode, toasted) => {
    renderView({ placement, mode });
    await addNote();
    expect(screen.queryByText(confirmed) !== null).toBe(toasted);
  });

  it("the panel showing another conversation drops the upload chips of the one before, and stops its upload", async () => {
    const signals: AbortSignal[] = [];
    uploadLibraryFile.mockImplementation((_space: unknown, _file: File, _progress: unknown, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise(() => undefined);
    });
    const v = renderView({ placement: "panel", mode: null });
    fireEvent.change(screen.getByTestId("composer-file-input"), { target: { files: [new File(["a"], "a.pdf"), new File(["b"], "b.pdf")] } });
    await waitFor(() => expect(signals).toHaveLength(1));
    expect(screen.getByText("b.pdf")).toBeInTheDocument();
    v.show(OTHER);
    expect(screen.queryByText("a.pdf")).not.toBeInTheDocument();
    expect(screen.queryByText("b.pdf")).not.toBeInTheDocument();
    expect(signals[0]!.aborted).toBe(true);
    await act(async () => undefined);
    expect(signals).toHaveLength(1);
  });
});

describe("an answer's note", () => {
  const DRAFT: ChatNoteDto = {
    id: "77777777-7777-4777-8777-777777777777",
    state: "draft",
    title: "Last week",
    markdown: "The draft's text.",
    group: null,
    leftOut: 0,
    sources: [{ noteId: NOTE, title: "Monday", groupId: null }],
    unavailableSources: 0,
  };
  const WRITING: ChatStatusDto["writing"] = { mode: "ask", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true };
  const saveButton = () => screen.queryByRole("button", { name: "Save as a note" });
  const answered = (o: Partial<ChatMessageDto> = {}) =>
    conversation([message(UMID, "user", "Q"), { ...message(AMID, "assistant", "An answer."), sources: [{ noteId: NOTE, title: "Monday" }], ...o }]);

  it("a stored one is a card, which has the sources: no list of notes read, no button to save the answer", async () => {
    server = answered({ note: DRAFT });
    setup({ status: { writing: WRITING } });
    expect(await screen.findByText("Note draft")).toBeInTheDocument();
    expect(screen.getByText("An answer.")).toBeInTheDocument();
    expect(screen.queryByText("Read for this answer")).not.toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Monday" })).toHaveLength(1);
    expect(saveButton()).toBeNull();
  });

  it("an answer that is only a note still has its card", async () => {
    server = answered({ text: "", note: DRAFT });
    setup();
    expect(await screen.findByText("Note draft")).toBeInTheDocument();
  });

  it("shows with the end of the answer, before the conversation is read again, and keeps what was typed when it is", async () => {
    const { emit, call, rereadContent } = setup({ status: { writing: WRITING } });
    await ask("Write it up");
    await emit(conversationEvent(), delta(0, "Here it is."));
    expect(screen.queryByText("Note draft")).not.toBeInTheDocument();
    hold = new Promise(() => {});
    await emit({ type: "end", data: { status: "complete", messageId: AMID, note: DRAFT } });
    await act(async () => call().finish());
    expect(screen.getByText("Note draft")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Week 52" } });
    hold = null;
    server = conversation([message(UMID, "user", "Write it up"), { ...message(AMID, "assistant", "Here it is."), note: { ...DRAFT, leftOut: 1 } }]);
    await rereadContent();
    expect(await screen.findByText("1 outside image or media file was left out.")).toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toHaveValue("Week 52");
  });

  it.each<[string, Partial<ChatMessageDto>, ChatStatusDto["writing"], boolean]>([
    ["a complete answer", {}, WRITING, true],
    ["a stopped answer", { status: "stopped" }, WRITING, true],
    ["an answer that ended in an error", { status: "error", code: "upstream_error" }, WRITING, false],
    ["an answer without text", { text: " " }, WRITING, false],
    ["a server that can't save notes", {}, undefined, false],
  ])("saving as a note: %s", async (_name, answer, writing, offered) => {
    server = answered(answer);
    setup({ status: { writing } });
    expect(await screen.findByText("Read for this answer")).toBeInTheDocument();
    expect(saveButton() !== null).toBe(offered);
  });

  it("an answer that isn't stored yet can't be saved", async () => {
    const { emit, call, rereadContent } = setup({ status: { writing: WRITING } });
    await ask("Q");
    await emit(conversationEvent(), delta(0, "An answer."));
    hold = new Promise(() => {});
    await emit(endEvent("complete"));
    await act(async () => call().finish());
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(saveButton()).toBeNull();
    hold = null;
    server = answered();
    await rereadContent();
    await waitFor(() => expect(saveButton()).not.toBeNull());
  });
});

describe("ConversationView: condensed conversations", () => {
  const Q2 = "77777777-7777-4777-8777-777777777777";
  const A2 = "88888888-8888-4888-8888-888888888888";
  const summary = (throughMessageId: string, skipped = 0) => ({
    throughMessageId,
    text: "Launch is on **Friday**. <img src=x>",
    skipped,
    sources: [{ noteId: NOTE, title: "Weekly meeting" }],
    fileNames: ["design.pdf"],
  });
  const DIVIDER = "Summarized above; the AI remembers only the main points";
  const divider = () => screen.getByRole("button", { name: DIVIDER });
  const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const stored = () => [message(UMID, "user", "First?"), message(AMID, "assistant", "First answer."), message(Q2, "user", "Second?"), message(A2, "assistant", "Second answer.")];

  it("draws the line after the last message the summary covers", async () => {
    server = { ...conversation(stored()), summary: summary(AMID) };
    setup();
    await screen.findByText("Second answer.");
    expect(follows(screen.getByText("First answer."), divider())).toBe(true);
    expect(follows(divider(), screen.getByText("Second?"))).toBe(true);
  });

  it("opens and closes the summary as safe Markdown, with its sources", async () => {
    server = { ...conversation(stored()), summary: summary(AMID, 3) };
    setup();
    await screen.findByText("Second answer.");
    expect(divider()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/design\.pdf/)).not.toBeInTheDocument();
    fireEvent.click(divider());
    expect(divider()).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(screen.getByText("Friday").tagName).toBe("STRONG"));
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "Weekly meeting" })).toBeInTheDocument();
    expect(screen.getByText("design.pdf")).toBeInTheDocument();
    expect(screen.getByText("The earliest 3 messages were too long and aren't in the summary.")).toBeInTheDocument();
    fireEvent.click(divider());
    expect(screen.queryByText("design.pdf")).not.toBeInTheDocument();
  });

  it("draws the line after an exchange asked in this tab", async () => {
    const view = setup();
    await ask("First?");
    await view.emit(conversationEvent(), delta(0, "First answer."), endEvent("complete"));
    server = { ...conversation(stored()), summary: summary(AMID) };
    await view.rereadContent();
    await screen.findByRole("button", { name: DIVIDER });
    expect(follows(screen.getByText("First answer."), divider())).toBe(true);
    expect(follows(divider(), screen.getByText("Second?"))).toBe(true);
  });

  it("says how many earlier messages were left out, below the summary's line", async () => {
    server = { ...conversation(stored()), summary: summary(UMID), omitted: { throughMessageId: AMID, count: 6 } };
    setup();
    await screen.findByText("Second answer.");
    const left = screen.getByText("6 earlier messages weren't sent to the AI");
    expect(follows(divider(), screen.getByText("First answer."))).toBe(true);
    expect(follows(screen.getByText("First answer."), left)).toBe(true);
    expect(follows(left, screen.getByText("Second?"))).toBe(true);
  });

  it("passes on that a stored answer may not have read everything", async () => {
    server = conversation([message(UMID, "user", "First?"), { ...message(AMID, "assistant", "First answer."), readCut: "calls" }]);
    setup();
    expect(await screen.findByText("May not have read everything")).toBeInTheDocument();
  });

  it("passes on what wasn't fully searched for a stored answer", async () => {
    server = conversation([message(UMID, "user", "First?"), { ...message(AMID, "assistant", "First answer."), searchCut: ["library"] }]);
    setup();
    expect(await screen.findByText("Not fully searched: references. The answer may be incomplete.")).toBeInTheDocument();
  });
});

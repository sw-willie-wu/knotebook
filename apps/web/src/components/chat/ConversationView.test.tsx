import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatConversationDto, ChatEndCode, ChatMessageDto, ChatMessageStatus, ChatStatusDto, ChatToolDisplay } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import "@/i18n/chat-strings";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import type { ChatStreamEvent, fetchConversation, streamChatQuestion } from "./chat-api";
import { ConversationView } from "./ConversationView";
import { createChatStore } from "./store";

const USER = "alice";
const CID = "11111111-1111-4111-8111-111111111111";
const UMID = "33333333-3333-4333-8333-333333333333";
const AMID = "44444444-4444-4444-8444-444444444444";
const NOTE = "55555555-5555-4555-8555-555555555555";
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
const conversation = (messages: ChatMessageDto[]): ChatConversationDto => ({ id: CID, title: "Q", messages });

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
});

function setup(o: { status?: Partial<ChatStatusDto>; placement?: "page" | "panel" } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls: StreamCall[] = [];
  const stream = vi.fn(
    (s: StreamOptions) =>
      new Promise<"ended" | "closed">((resolve, reject) => {
        s.signal.addEventListener("abort", () => reject(s.signal.reason));
        calls.push({ question: s.question, emit: (event) => s.onEvent(event), finish: (result = "ended") => resolve(result) });
      }),
  );
  const fetchOne = vi.fn<typeof fetchConversation>(() => Promise.resolve(structuredClone(server)));
  const store = createChatStore({ userId: USER, queryClient, stream, fetchConversation: fetchOne, sleep: () => Promise.resolve() });
  const holder = createChatHolder(USER);
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  const status: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, ...o.status };
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <ChatHolderContext.Provider value={holder}>
          <ConversationView conversationId={CID} placement={o.placement ?? "page"} status={status} />
        </ChatHolderContext.Provider>
      </QueryClientProvider>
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
  return { ...view, store, stream, calls, call, emit, fetchOne, queryClient, rereadContent };
}

const box = () => screen.getByRole("textbox", { name: "Ask a question…" });

async function ask(text: string) {
  await waitFor(() => expect(contentRequests).toBeGreaterThan(0));
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.keyDown(box(), { key: "Enter" });
}

const logRows = (log: HTMLElement) => within(log).queryAllByRole("listitem").map((li) => li.textContent);

describe("ConversationView: the steps of a running question", () => {
  it("one row per tool event in a polite log; the streaming answer is outside every live region", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, LIST), delta(1, "The answer so far"));
    const log = screen.getByRole("log");
    expect(log).toHaveAttribute("aria-live", "polite");
    expect(logRows(log)).toEqual([LIST_ROW]);
    await v.emit(tool(1, SEARCH), delta(2, "Streaming text"));
    expect(logRows(log)).toEqual([LIST_ROW, SEARCH_ROW, "The answer so far"]);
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

describe("ConversationView: grey text and the answer", () => {
  it("text streamed in a step turns grey once that step calls a tool; the answer is only the last step", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Let me check."));
    expect(screen.getByText("Let me check.").closest(LIVE)).toBeNull();
    await v.emit(tool(1, SEARCH));
    const grey = screen.getByText("Let me check.");
    expect(grey).toHaveClass("text-muted-foreground");
    expect(grey.closest('[role="log"]')).not.toBeNull();
    expect(grey.closest("[aria-live]")).toHaveAttribute("aria-live", "off");
    await v.emit(delta(2, "Final answer."));
    const answer = screen.getByText("Final answer.");
    expect(answer.closest('[role="log"]')).toBeNull();
    expect(screen.getAllByText(/Let me check\.|Final answer\./)).toHaveLength(2);
  });

  it("a stop whose stored answer is empty turns the text of the last step grey", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), delta(1, "Half a thought"));
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "", "stopped", "aborted")]);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.getByText("Half a thought").closest('[role="log"]')).not.toBeNull());
    expect(screen.getByText("Half a thought")).toHaveClass("text-muted-foreground");
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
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
    expect(logRows(screen.getByRole("log"))).toEqual([LIST_ROW, SEARCH_ROW]);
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
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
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

  it("on the page without an input the focus goes to the message list", () => {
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
            <ConversationView conversationId={CID} placement="page" status={{ enabled: true, available: true, questionMaxChars: 4000 }} />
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
    expect(logRows(screen.getByRole("log"))).toEqual([LIST_ROW]);
  });

  it("after a stop, the stored message replaces the streamed one: steps stay and the answer shows once", async () => {
    const v = setup();
    await ask("What changed?");
    await v.emit(conversationEvent(), tool(0, SEARCH), delta(1, "Part"));
    server = conversation([message(UMID, "user", "What changed?"), message(AMID, "assistant", "Part", "stopped", "aborted")]);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(v.fetchOne).toHaveBeenCalled());
    await waitFor(() => expect(v.queryClient.getQueryData(chatKeys.conversation(USER, CID))).toEqual(server));
    expect(logRows(screen.getByRole("log"))).toEqual([SEARCH_ROW]);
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
      "AI-generated; may contain mistakesEarlier answerCopy",
      expect.stringMatching(/^SecondErrorAI-generated; may contain mistakesStreamedThe answer couldn't be saved/),
      expect.stringMatching(/^ThirdAnswer completeAI-generated; may contain mistakesThird answerCopy$/),
    ]);
    expect(screen.getAllByText("Second")).toHaveLength(1);
  });
});

describe("ConversationView: scrolling", () => {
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
});

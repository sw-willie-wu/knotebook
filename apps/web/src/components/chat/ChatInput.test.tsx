import { useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import type { ChatConversationDto, ChatStatusDto, NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import type { ReferencesOwner } from "@/components/references/owner";
import { Toaster } from "@/components/ui/toast";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { pressTrigger } from "@/test/menu-trigger";
import { ChatSendFail, type ChatStreamEvent, type fetchConversation, type streamChatQuestion } from "./chat-api";
import { ChatInput } from "./ChatInput";
import { createChatStore } from "./store";

const uploadLibraryFile = vi.hoisted(() => vi.fn());
vi.mock("@/api/space-items", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/space-items")>()), uploadLibraryFile }));

const pickedIds = vi.hoisted(() => ({ library: null as ReadonlySet<string> | null }));

// Each stand-in adds through the owner it is given, as the real picker and link form do.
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
  LibraryPickerDialog({ addedItemIds }: { addedItemIds: ReadonlySet<string> }) {
    pickedIds.library = addedItemIds;
    return <div role="dialog" aria-label="library" />;
  },
  AddLinkDialog({ owner, onClose }: { owner: Pick<ReferencesOwner, "useAddLink">; onClose: () => void }) {
    const add = owner.useAddLink();
    return (
      <div role="dialog" aria-label="link">
        <button type="button" onClick={() => add.mutate({ url: "https://example.com/", title: null }, { onSuccess: onClose })}>
          add link
        </button>
      </div>
    );
  },
}));

const USER = "alice";
const CID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const THIRD = "33333333-3333-4333-8333-333333333333";
const FOURTH = "44444444-4444-4444-8444-444444444444";
const SCOPE = { referencesOnly: false, set: () => {}, nothingToRead: false };

type StreamOptions = Parameters<typeof streamChatQuestion>[0];
interface StreamCall {
  conversationId: string;
  question: string;
  emit(event: ChatStreamEvent): void;
  fail(err: unknown): void;
}

function fakeStream() {
  const calls: StreamCall[] = [];
  const fn = vi.fn(
    (o: StreamOptions) =>
      new Promise<"ended" | "closed">((_resolve, reject) => {
        o.signal.addEventListener("abort", () => reject(o.signal.reason));
        calls.push({ conversationId: o.conversationId, question: o.question, emit: (event) => o.onEvent(event), fail: reject });
      }),
  );
  return { fn, calls };
}

function setup(status: Partial<ChatStatusDto> = {}, ids: readonly string[] = [CID]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const s = fakeStream();
  const fetchOne = vi.fn<typeof fetchConversation>(() => new Promise(() => undefined));
  const store = createChatStore({ userId: USER, queryClient, stream: s.fn, fetchConversation: fetchOne, sleep: () => Promise.resolve() });
  const holder = createChatHolder(USER);
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  const full: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3, ...status };
  function Harness({ id }: { id: string }) {
    const inputRef = useRef<HTMLTextAreaElement>(null);
    return <ChatInput conversationId={id} status={full} inputRef={inputRef} scope={SCOPE} />;
  }
  const ui = () => (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter>
          {ids.length === 1 ? (
            <Harness id={ids[0]!} />
          ) : (
            ids.map((id) => (
              <section key={id} aria-label={`conversation ${id}`}>
                <Harness id={id} />
              </section>
            ))
          )}
        </MemoryRouter>
      </ChatHolderContext.Provider>
    </QueryClientProvider>
  );
  const view = render(ui());
  return { ...view, ui, store, queryClient, calls: s.calls, stream: s.fn, fetchOne };
}

const box = () => screen.getByRole("textbox", { name: "Ask a question…" });
const sentence = (text: string) => screen.getByText((_, el) => el?.tagName === "P" && el.textContent === text);
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });

describe("ChatInput", () => {
  it("Enter sends the question and Shift+Enter leaves the key to the textarea for a new line", () => {
    const { stream, calls } = setup();
    type("first line");
    expect(fireEvent.keyDown(box(), { key: "Enter", shiftKey: true })).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(box(), { key: "Enter" })).toBe(false);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(calls[0]).toMatchObject({ conversationId: CID, question: "first line" });
  });

  it("Enter while an input method is composing does not send", () => {
    const { stream } = setup();
    type("ni hao");
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    expect(stream).not.toHaveBeenCalled();
  });

  it("on a touch screen Enter is a new line and only the Send button sends", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(hover: none)", addEventListener: () => {}, removeEventListener: () => {} }));
    try {
      const { stream } = setup();
      type("first line");
      expect(fireEvent.keyDown(box(), { key: "Enter" })).toBe(true);
      expect(stream).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(stream).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the Send button sends, and blank text can't be sent", () => {
    const { stream } = setup();
    type("   \n ");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(stream).not.toHaveBeenCalled();
    type("  a question  ");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(stream).toHaveBeenCalledTimes(1);
    expect(stream.mock.calls[0]![0].question).toBe("a question");
  });

  it("over the limit the Send button is off and the overflow is shown; spaces around the text don't count", () => {
    setup({ questionMaxChars: 5 });
    type("123456");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.getByText("1 character over the limit")).toBeInTheDocument();
    expect(box()).toHaveAttribute("aria-invalid", "true");
    type("1234567");
    expect(screen.getByText("2 characters over the limit")).toBeInTheDocument();
    type("  12345  ");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.queryByText(/over the limit/)).not.toBeInTheDocument();
  });

  it("a question exactly at the limit can be sent", () => {
    const { stream } = setup({ questionMaxChars: 5 });
    type("12345");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("while this conversation's question runs the input is off and Stop replaces Send", async () => {
    const { store, calls } = setup();
    const stop = vi.spyOn(store, "stop");
    type("Q");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(box()).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
    const live = screen.getByTestId("run-progress").querySelector("[aria-live]")!;
    expect(live).toHaveTextContent("Sending…");
    await act(async () => calls[0]!.emit({ type: "conversation", data: { id: CID, title: "Q", userMessageId: "u1" } }));
    expect(live).toHaveTextContent("");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(box()).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  });

  it("the sending and busy sentences sit under the field as status lines", async () => {
    const { store } = setup({ answeringMax: 1 });
    act(() => store.ask(OTHER, "elsewhere"));
    expect(screen.getByRole("status")).toHaveTextContent("is still being answered");
  });

  it("a note below the field, wrapped rather than cut when it is narrow, says AI can make mistakes, before any question and while one runs, also when chat can't answer", () => {
    const { store, unmount } = setup();
    const note = () => screen.getByText("AI can make mistakes. Check important information.");
    const first = note();
    expect(first).not.toHaveClass("truncate");
    expect(screen.getByTestId("run-progress").nextElementSibling!.nextElementSibling).toContainElement(first);
    act(() => store.ask(CID, "Q"));
    expect(note()).toBe(first);
    unmount();
    setup({ available: false, reason: "no_model" });
    expect(note()).toBeInTheDocument();
  });

  it("the progress line sits right above the field, keeps its place when nothing runs, and ignores other conversations", () => {
    const { store } = setup();
    const line = screen.getByTestId("run-progress");
    expect(line).toHaveClass("min-h-5");
    expect(line.nextElementSibling).toContainElement(box());
    act(() => store.ask(OTHER, "elsewhere"));
    expect(line).toHaveTextContent("");
    act(() => store.ask(CID, "Q"));
    expect(screen.getByTestId("run-progress")).toBe(line);
    expect(line).toHaveTextContent("Sending…");
    act(() => store.stop(CID));
    expect(line).toHaveTextContent("");
  });

  it("while this conversation's question is being sent the line above the field says so", () => {
    const { store } = setup();
    act(() => store.ask(CID, "Q"));
    const [live, line] = screen.getAllByText("Sending…");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(line!.closest("[aria-live]")).toBeNull();
    expect(screen.getByTestId("run-progress")).toContainElement(line!);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("the field is a rounded composer with an icon-only Send inside the form", () => {
    setup();
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toHaveClass("rounded-full");
    expect(send.closest("form")).toContainElement(box());
    expect(send).toHaveTextContent("");
  });

  it("Stop works from the keyboard and puts the focus back in the input", () => {
    setup();
    type("Q");
    fireEvent.keyDown(box(), { key: "Enter" });
    const stop = screen.getByRole("button", { name: "Stop" });
    stop.focus();
    fireEvent.click(stop);
    expect(box()).toHaveFocus();
  });

  it("Enter in the input moves the focus to Stop, since the input it was in is now off", () => {
    setup();
    type("Q");
    box().focus();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByRole("button", { name: "Stop" })).toHaveFocus();
  });

  it("at limit 1, while another conversation's question runs the input is off and there is no Stop", () => {
    const { store, stream } = setup({ answeringMax: 1 });
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("at limit 1, while another conversation's question runs the input names it by its cached title", () => {
    const { store, queryClient, fetchOne } = setup({ answeringMax: 1 });
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "Trip plan" });
    act(() => store.ask(OTHER, "elsewhere"));
    const why = "\u2039Trip plan\u203A is still being answered. Wait for it to finish, or stop it there.";
    expect(sentence(why)).toBeInTheDocument();
    expect(box()).toHaveAccessibleDescription(why);
    expect(fetchOne).not.toHaveBeenCalled();
  });

  it("without a cached title it names the running question and sends no request for it", async () => {
    const httpFetch = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", httpFetch);
    try {
      const { store, fetchOne } = setup({ answeringMax: 1 });
      act(() => store.ask(OTHER, "what is in the budget"));
      await act(async () => undefined);
      expect(sentence("\u2039what is in the budget\u203A is still being answered. Wait for it to finish, or stop it there.")).toBeInTheDocument();
      // Only this conversation's own references, which the "+" menu needs.
      expect(httpFetch.mock.calls.map(([input]) => String(input))).toEqual([`/api/ai/chat/conversations/${CID}/references`]);
      expect(fetchOne).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a title that reaches the cache later takes the question's place in the sentence", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    try {
      const { store, queryClient } = setup({ answeringMax: 1 });
      act(() => store.ask(OTHER, "what is in the budget"));
      await act(async () => undefined);
      expect(sentence("\u2039what is in the budget\u203A is still being answered. Wait for it to finish, or stop it there.")).toBeInTheDocument();
      act(() => queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "Budget" }));
      await waitFor(() => expect(sentence("\u2039Budget\u203A is still being answered. Wait for it to finish, or stop it there.")).toBeInTheDocument());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a cached title that is still null falls back to the question", () => {
    const { store, queryClient } = setup({ answeringMax: 1 });
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: null });
    act(() => store.ask(OTHER, "fallback question"));
    expect(screen.getByText(/fallback question/)).toBeInTheDocument();
  });

  it("the name is one line, stripped of direction controls, inside a bdi, and cut at 200 characters", async () => {
    const { store, queryClient } = setup({ answeringMax: 1 });
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "Line one\nline\u202Etwo" });
    act(() => store.ask(OTHER, "elsewhere"));
    const bdi = screen.getByText("Line one linetwo");
    expect(bdi.tagName).toBe("BDI");
    expect(box()).toHaveAccessibleDescription("\u2039Line one linetwo\u203A is still being answered. Wait for it to finish, or stop it there.");
    await act(async () => queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "x".repeat(250) }));
    expect((await screen.findByText("x".repeat(200))).tagName).toBe("BDI");
  });

  it("the cut never leaves half of a character", () => {
    const { store, queryClient } = setup({ answeringMax: 1 });
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: null });
    act(() => store.ask(OTHER, "x".repeat(199) + "\u{1F600}tail"));
    expect(screen.getByText("x".repeat(199)).tagName).toBe("BDI");
  });

  it("when the other conversation's question ends the sentence goes and the input is on again", async () => {
    const { store, queryClient, calls } = setup({ answeringMax: 1 });
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "Trip plan" });
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toBeDisabled();
    await act(async () => calls[0]!.fail(new ChatSendFail(400, "invalid_body", "server text")));
    expect(screen.queryByText("Trip plan")).not.toBeInTheDocument();
    expect(box()).toBeEnabled();
    expect(box()).not.toHaveAttribute("aria-describedby");
  });

  it("a name with nothing left after cleaning falls back to the sentence about the limit", () => {
    const { store, queryClient } = setup({ answeringMax: 1 });
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: null });
    act(() => store.ask(OTHER, "\u202E\u202C"));
    const why = "Too many of your conversations are being answered at once. Wait for one to finish, or stop one.";
    expect(screen.getByText(why)).toBeInTheDocument();
    expect(box()).toHaveAccessibleDescription(why);
  });

  it.each([
    ["no_model", "AI isn't set up on this site. Ask the site admin."],
    ["anthropic_only", "Chat works only with an OpenAI-compatible model service, and this site's models aren't one. Ask the site admin."],
    ["not_checked", "None of this site's models has passed the chat check. Ask the site admin."],
    ["reading_unavailable", "This site's server runs without the note editing service, so chat can't read notes. Ask the site admin."],
  ] as const)("when chat can't answer (%s) the box keeps its shape, disabled, with why under it", (reason, sentence) => {
    const shape = () => [...box().closest("form")!.querySelectorAll("button, textarea")].map((el) => el.getAttribute("aria-label"));
    const { unmount } = setup();
    const usual = shape();
    unmount();
    setup({ available: false, reason });
    expect(shape()).toEqual(usual);
    expect(box()).toBeDisabled();
    expect(box()).toHaveAttribute("placeholder", "Chat isn't available right now");
    expect(screen.getByRole("status")).toHaveTextContent(new RegExp(`^${sentence.replace(/[.]/g, "\\.")}$`));
    expect(box()).toHaveAccessibleDescription(sentence);
    for (const button of within(box().closest("form")!).getAllByRole("button")) expect(button).toBeDisabled();
  });

  it.each([
    [409, "chat_busy", undefined, "This conversation is still being answered or condensed. Wait for it to finish; an answer can also be stopped."],
    [409, "conversation_full", undefined, "This conversation is already long. Start a new one."],
    [400, "invalid_body", undefined, "The request was malformed."],
    [404, "not_found", undefined, "We couldn't find what you were looking for."],
    [429, "too_many_requests", undefined, "You've reached the AI chat limit for now. Try again in a little while."],
    [503, "provider_unavailable", undefined, "The AI service isn't available right now. Ask the site admin."],
    [503, "ai_chat_unavailable", "not_checked", "None of this site's models has passed the chat check. Ask the site admin."],
    [503, "ai_chat_unavailable", undefined, "Chat isn't available on this site right now. Contact the site admin."],
    [500, "something_else", undefined, "Something went wrong. Please try again."],
  ] as const)("a refusal %i %s (reason %s) is shown under the input", async (status, code, reason, sentence) => {
    const { calls } = setup();
    type("Q");
    fireEvent.keyDown(box(), { key: "Enter" });
    const fail = new ChatSendFail(status, code, "server text");
    if (reason !== undefined) fail.reason = reason;
    await act(async () => calls[0]!.fail(fail));
    expect(screen.getByRole("alert")).toHaveTextContent(sentence);
    expect(screen.queryByText("server text")).not.toBeInTheDocument();
  });

  it("the text not sent yet is back after the input unmounts and mounts again", () => {
    const view = setup();
    type("half a question");
    view.unmount();
    render(view.ui());
    expect(box()).toHaveValue("half a question");
  });
});

describe("ChatInput's mode button", () => {
  const writing: ChatStatusDto["writing"] = { mode: "custom", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true };
  const mode = () => screen.getByRole("button", { name: /^Writing notes/ });
  let answers: Array<(status: number) => void>;

  beforeEach(() => {
    answers = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "PATCH"
          ? new Promise<Response>((resolve) => answers.push((status) => resolve(new Response(JSON.stringify({ error: { code: "internal", message: "boom" } }), { status }))))
          : new Promise<Response>(() => undefined),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  function withMode(status: Partial<ChatStatusDto> = { writing }) {
    const t = setup(status);
    render(<Toaster />);
    act(() => {
      t.queryClient.setQueryData(chatKeys.status(USER), { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3, ...status });
    });
    const load = () =>
      act(async () => {
        t.queryClient.setQueryData<ChatConversationDto>(chatKeys.conversation(USER, CID), { id: CID, title: "Q", referencesOnly: false, writeMode: "ask", messages: [] });
      });
    return { ...t, load };
  }
  async function choose(name: string) {
    await waitFor(() => expect(mode()).toBeEnabled());
    pressTrigger(mode());
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitemradio", { name }));
    });
  }

  it("is there, disabled, before the conversation loads, last before Send; its menu opens upwards", async () => {
    const { load } = withMode();
    const before = within(box().closest("form")!).getAllByRole("button");
    expect(before.at(-2)).toBe(mode());
    expect(mode()).toBeDisabled();
    await load();
    await waitFor(() => expect(mode()).toBeEnabled());
    expect(within(box().closest("form")!).getAllByRole("button")).toEqual(before);
    pressTrigger(mode());
    expect(await screen.findByRole("menu")).toHaveAttribute("data-side", "top");
  });

  it("press and send at once: the question has the new mode while its save is still under way", async () => {
    const { load, stream } = withMode();
    await load();
    await choose("Automatic");
    expect(mode()).toHaveAccessibleName("Writing notes: Automatic");
    type("Q");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(answers).toHaveLength(1);
    expect(stream.mock.calls[0]![0].writeMode).toBe("auto");
    expect(mode()).toBeEnabled();
  });

  it("a mode that can't be saved goes back with a notice", async () => {
    const { load } = withMode();
    await load();
    await choose("Custom");
    await act(async () => answers[0]!(500));
    expect(await screen.findByText("Couldn't change how notes are written. Try again.")).toBeInTheDocument();
    expect(mode()).toHaveAccessibleName("Writing notes: Ask");
  });

  it("without writing in the status there is no button and the question carries no mode", async () => {
    const { load, stream } = withMode({});
    await load();
    expect(screen.queryByRole("button", { name: /^Writing notes/ })).toBeNull();
    type("Q");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(stream).toHaveBeenCalledTimes(1);
    expect(stream.mock.calls[0]![0].writeMode).toBeUndefined();
  });
});

describe("ChatInput with several conversations being answered (#738)", () => {
  const inBox = (id: string) => within(screen.getByRole("region", { name: `conversation ${id}` }));
  const field = (id: string) => inBox(id).getByRole("textbox", { name: "Ask a question…" });
  const titled = (queryClient: QueryClient, id: string, title: string | null) => queryClient.setQueryData(chatKeys.conversation(USER, id), { id, title });
  const limitFail = (answering: { id: string; title: string | null }[]) => {
    const fail = new ChatSendFail(409, "chat_answering_limit", "server text");
    fail.answering = answering;
    return fail;
  };

  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("below the limit another conversation's question leaves this input on with no sentence, and a question here runs alongside it", () => {
    const { store, calls } = setup({ answeringMax: 3 });
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toBeEnabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    type("Here too");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(calls.map((c) => c.conversationId)).toEqual([OTHER, CID]);
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("at the limit every input whose conversation isn't running is off and names the running ones; the running ones keep Stop", () => {
    const { store, queryClient, calls } = setup({ answeringMax: 2 }, [CID, OTHER, THIRD, FOURTH]);
    titled(queryClient, OTHER, "Trip plan");
    titled(queryClient, THIRD, "Budget");
    act(() => store.ask(OTHER, "elsewhere"));
    expect(field(CID)).toBeEnabled();
    expect(field(FOURTH)).toBeEnabled();
    fireEvent.change(field(CID), { target: { value: "Mine too" } });
    act(() => store.ask(THIRD, "and here"));
    const why = "\u2039Trip plan\u203A and \u2039Budget\u203A are still being answered. Wait for one to finish, or stop one there.";
    for (const id of [CID, FOURTH]) {
      expect(field(id)).toBeDisabled();
      expect(field(id)).toHaveAccessibleDescription(why);
      expect(inBox(id).getByText("Trip plan").tagName).toBe("BDI");
      expect(inBox(id).getByText("Budget").tagName).toBe("BDI");
      expect(inBox(id).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
      expect(inBox(id).getByRole("button", { name: "Send" })).toBeDisabled();
    }
    for (const id of [OTHER, THIRD]) {
      expect(inBox(id).getByRole("button", { name: "Stop" })).toBeInTheDocument();
      expect(inBox(id).queryByText(/still being answered/)).not.toBeInTheDocument();
    }
    fireEvent.keyDown(field(CID), { key: "Enter" });
    expect(calls.map((c) => c.conversationId)).toEqual([OTHER, THIRD]);
  });

  it("a Stop in one running conversation stops only it, and the other inputs are on again", () => {
    const { store } = setup({ answeringMax: 2 }, [CID, OTHER, THIRD]);
    act(() => {
      store.ask(OTHER, "elsewhere");
      store.ask(THIRD, "and here");
    });
    expect(field(CID)).toBeDisabled();
    fireEvent.click(inBox(THIRD).getByRole("button", { name: "Stop" }));
    expect(store.getSnapshot().runningIds).toEqual([OTHER]);
    expect(field(CID)).toBeEnabled();
    expect(field(THIRD)).toBeEnabled();
    expect(inBox(OTHER).getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("the names are listed in the order asked, in the page's language, a missing title falling back to the question", async () => {
    const { store, queryClient } = setup({ answeringMax: 3 });
    titled(queryClient, OTHER, "Trip plan");
    titled(queryClient, THIRD, "Budget");
    act(() => {
      store.ask(OTHER, "elsewhere");
      store.ask(THIRD, "and here");
      store.ask(FOURTH, "what about rent");
    });
    expect(box()).toHaveAccessibleDescription(
      "\u2039Trip plan\u203A, \u2039Budget\u203A, and \u2039what about rent\u203A are still being answered. Wait for one to finish, or stop one there.",
    );
    await act(async () => i18n.changeLanguage("zh-TW"));
    const names = new Intl.ListFormat("zh-TW", { type: "conjunction" }).format(["〈Trip plan〉", "〈Budget〉", "〈what about rent〉"]);
    expect(screen.getByRole("textbox")).toHaveAccessibleDescription(`${names}還在回答，請等其中一條結束或到那裡停止。`);
  });

  it("in Traditional Chinese each title has its own brackets, joined by the list's own words", async () => {
    await act(async () => i18n.changeLanguage("zh-TW"));
    const { store, queryClient } = setup({ answeringMax: 2 });
    titled(queryClient, OTHER, "旅遊計畫");
    titled(queryClient, THIRD, "預算");
    act(() => {
      store.ask(OTHER, "elsewhere");
      store.ask(THIRD, "and here");
    });
    expect(screen.getByRole("textbox")).toHaveAccessibleDescription("〈旅遊計畫〉和〈預算〉還在回答，請等其中一條結束或到那裡停止。");
    expect(screen.getByText("旅遊計畫").tagName).toBe("BDI");
    expect(screen.getByText("預算").tagName).toBe("BDI");
  });

  it("a title with the list's own joining word in it stays one title inside its brackets", () => {
    const { store, queryClient } = setup({ answeringMax: 2 });
    titled(queryClient, OTHER, "Salt and pepper");
    titled(queryClient, THIRD, "Budget");
    act(() => {
      store.ask(OTHER, "elsewhere");
      store.ask(THIRD, "and here");
    });
    expect(box()).toHaveAccessibleDescription(
      "\u2039Salt and pepper\u203A and \u2039Budget\u203A are still being answered. Wait for one to finish, or stop one there.",
    );
    expect(screen.getByText("Salt and pepper").tagName).toBe("BDI");
  });

  it("at limit 1 the server's refusal names the running conversation with the same sentence as the local one", async () => {
    const { calls } = setup({ answeringMax: 1 });
    type("Q");
    fireEvent.keyDown(box(), { key: "Enter" });
    await act(async () => calls[0]!.fail(limitFail([{ id: OTHER, title: "Trip plan" }])));
    expect(screen.getByRole("alert")).toHaveTextContent("\u2039Trip plan\u203A is still being answered. Wait for it to finish, or stop it there.");
    expect(screen.getByText("Trip plan").tagName).toBe("BDI");
    expect(screen.queryByText("server text")).not.toBeInTheDocument();
    expect(box()).toBeEnabled();
  });

  it("the server's refusal names every conversation it lists; a missing title comes from this tab, and with no name left it says the limit is reached", async () => {
    const { store, queryClient, calls } = setup({ answeringMax: 3 });
    titled(queryClient, THIRD, "Budget");
    type("Q");
    fireEvent.keyDown(box(), { key: "Enter" });
    await act(async () => calls[0]!.fail(limitFail([{ id: OTHER, title: "Trip plan" }, { id: THIRD, title: null }])));
    expect(screen.getByRole("alert")).toHaveTextContent("\u2039Trip plan\u203A and \u2039Budget\u203A are still being answered. Wait for one to finish, or stop one there.");

    act(() => store.ask(FOURTH, "what about rent"));
    fireEvent.keyDown(box(), { key: "Enter" });
    await act(async () => calls[2]!.fail(limitFail([{ id: FOURTH, title: null }])));
    expect(screen.getByRole("alert")).toHaveTextContent("\u2039what about rent\u203A is still being answered. Wait for it to finish, or stop it there.");

    fireEvent.keyDown(box(), { key: "Enter" });
    await act(async () => calls[3]!.fail(limitFail([{ id: "55555555-5555-4555-8555-555555555555", title: null }])));
    expect(screen.getByRole("alert")).toHaveTextContent("Too many of your conversations are being answered at once. Wait for one to finish, or stop one.");
  });

  it("a question starting or ending in another conversation leaves the focus in this input", async () => {
    const { store, calls } = setup({ answeringMax: 3 });
    box().focus();
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toHaveFocus();
    await act(async () => calls[0]!.fail(new ChatSendFail(400, "invalid_body", "x")));
    expect(box()).toHaveFocus();
  });

  // The browser moves the focus off a field once it is disabled. The test DOM keeps it there and ignores blur() on a disabled field,
  // so the focus is moved to an element that is then removed, which leaves it on the page.
  const dropFocusToPage = () =>
    act(() => {
      const away = document.createElement("button");
      document.body.append(away);
      away.focus();
      away.remove();
    });
  it("an input that had the focus when the limit disabled it takes the focus back when it is on again", async () => {
    const { store, calls } = setup({ answeringMax: 1 });
    box().focus();
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toBeDisabled();
    dropFocusToPage();
    expect(document.body).toHaveFocus();
    await act(async () => calls[0]!.fail(new ChatSendFail(400, "invalid_body", "x")));
    expect(box()).toBeEnabled();
    expect(box()).toHaveFocus();
  });

  it("the focus stays where the person put it while the input was off", async () => {
    const { store, calls } = setup({ answeringMax: 1 });
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    try {
      box().focus();
      act(() => store.ask(OTHER, "elsewhere"));
      act(() => elsewhere.focus());
      await act(async () => calls[0]!.fail(new ChatSendFail(400, "invalid_body", "x")));
      expect(box()).toBeEnabled();
      expect(elsewhere).toHaveFocus();
    } finally {
      elsewhere.remove();
    }
  });

  it("an input that didn't have the focus when the limit disabled it doesn't take it when it is on again", async () => {
    const { store, calls } = setup({ answeringMax: 1 });
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toBeDisabled();
    await act(async () => calls[0]!.fail(new ChatSendFail(400, "invalid_body", "x")));
    expect(box()).toBeEnabled();
    expect(document.body).toHaveFocus();
  });

  it("the focus goes back only once: a later limit reached while the focus is elsewhere leaves it there", async () => {
    const { store, calls } = setup({ answeringMax: 1 });
    box().focus();
    act(() => store.ask(OTHER, "elsewhere"));
    dropFocusToPage();
    await act(async () => calls[0]!.fail(new ChatSendFail(400, "invalid_body", "x")));
    expect(box()).toHaveFocus();
    dropFocusToPage();
    act(() => store.ask(THIRD, "again"));
    await act(async () => calls[1]!.fail(new ChatSendFail(400, "invalid_body", "x")));
    expect(document.body).toHaveFocus();
  });
});

const REFS_URL = `/api/ai/chat/conversations/${CID}/references`;
const fileItem = { id: "item-file", kind: "file" as const, fileName: "a.pdf", mime: "application/pdf", size: 10, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true };
const linkItem = { id: "item-link", kind: "link" as const, url: "https://example.com/", title: null, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true };
const fileRef: NoteReferenceDto = { id: "r-file", kind: "file", accessible: true, itemId: "item-old-file", fileName: "old.pdf", mime: "application/pdf", size: 3 };
const linkRef: NoteReferenceDto = { id: "r-link", kind: "link", accessible: true, itemId: "item-old-link", url: "https://example.org/", title: null };
const noteRef: NoteReferenceDto = { id: "r-note", kind: "note", accessible: true, noteId: "n-alpha", title: "Alpha", path: "/n/alice/alpha" };

describe("ChatInput's + menu", () => {
  let refs: NoteReferenceDto[];
  let maxUploadBytes: number | undefined;
  let posts: { url: string; body: unknown }[];
  let holdAdd: Promise<void> | null;

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  beforeEach(() => {
    refs = [noteRef, fileRef, linkRef];
    maxUploadBytes = undefined;
    posts = [];
    holdAdd = null;
    pickedIds.library = null;
    uploadLibraryFile.mockReset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/auth/config") return maxUploadBytes === undefined ? json({ error: { code: "internal" } }, 500) : json({ maxUploadBytes, maxMediaUploadBytes: maxUploadBytes });
        if (url === REFS_URL && method === "GET") return json({ references: refs });
        if (method === "POST") posts.push({ url, body: JSON.parse(String(init?.body)) as unknown });
        if (url === "/api/spaces/me/items/links" && method === "POST") return json({ item: linkItem, created: true }, 201);
        if (url === REFS_URL && method === "POST") {
          if (holdAdd !== null) await holdAdd;
          const { targets } = JSON.parse(String(init?.body)) as { targets: ({ kind: "note"; noteId: string } | { kind: "item"; itemId: string })[] };
          for (const t of targets) {
            if (t.kind === "note") refs = [...refs, { id: `r-${t.noteId}`, kind: "note", accessible: true, noteId: t.noteId, title: "Beta", path: "/n/alice/beta" }];
            else if (t.itemId === fileItem.id) refs = [...refs, { id: "r-new-file", kind: "file", accessible: true, itemId: t.itemId, fileName: "a.pdf", mime: "application/pdf", size: 10 }];
            else refs = [...refs, { id: "r-new-link", kind: "link", accessible: true, itemId: t.itemId, url: linkItem.url, title: null }];
          }
          return json({ references: refs });
        }
        return json({ error: { code: "not_found", message: "Not found" } }, 404);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setupAdds({ confirmAdds }: { confirmAdds?: boolean } = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const holder = createChatHolder(USER);
    const store = createChatStore({ userId: USER, queryClient, stream: fakeStream().fn, fetchConversation: vi.fn(), sleep: () => Promise.resolve() });
    holder.store = store;
    function Harness() {
      const inputRef = useRef<HTMLTextAreaElement>(null);
      return <ChatInput conversationId={CID} status={{ enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 }} inputRef={inputRef} confirmAdds={confirmAdds} scope={SCOPE} />;
    }
    const ui = (shown: boolean) => (
      <QueryClientProvider client={queryClient}>
        <ChatHolderContext.Provider value={holder}>
          {shown && <Harness />}
          <Toaster />
        </ChatHolderContext.Provider>
      </QueryClientProvider>
    );
    const view = render(ui(true));
    return { queryClient, leave: () => view.rerender(ui(false)) };
  }

  const plus = () => screen.getByRole("button", { name: "Add references" });
  const pill = () => box().closest("form")!;
  const fileInput = () => screen.getByTestId<HTMLInputElement>("composer-file-input");
  const choose = (files: File[]) => fireEvent.change(fileInput(), { target: { files } });
  const confirmed = "Added to this conversation's references.";

  function deferredUploads() {
    const pending: { name: string; progress: (loaded: number, total: number) => void; resolve: () => void; signal: AbortSignal }[] = [];
    uploadLibraryFile.mockImplementation(
      (_space: unknown, file: File, onProgress: (loaded: number, total: number) => void, signal: AbortSignal) =>
        new Promise((resolve) => {
          pending.push({ name: file.name, progress: onProgress, resolve: () => resolve({ item: fileItem }), signal });
        }),
    );
    return pending;
  }

  async function chooseItem(name: string) {
    pressTrigger(plus());
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name }));
    });
  }

  it("+ sits inside the pill, at its start", () => {
    setupAdds();
    expect(pill()).toContainElement(plus());
    expect(plus().compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fileInput().multiple).toBe(true);
    expect(pill()).not.toContainElement(fileInput());
  });

  it("files upload one at a time as chips in the pill: waiting, then uploading with its percent, then added and confirmed", async () => {
    const pending = deferredUploads();
    setupAdds();
    choose([new File(["a"], "a.pdf"), new File(["b"], "b.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    const chips = within(pill());
    expect(chips.getByRole("progressbar", { name: "a.pdf" })).toHaveAttribute("aria-valuenow", "0");
    expect(chips.getByText("b.pdf")).toBeInTheDocument();
    expect(chips.queryByRole("progressbar", { name: "b.pdf" })).not.toBeInTheDocument();
    expect(chips.getByRole("button", { name: "Cancel uploading b.pdf" })).toBeInTheDocument();
    act(() => pending[0]!.progress(5, 10));
    expect(chips.getByText("50%")).toBeInTheDocument();
    await act(async () => pending[0]!.resolve());
    expect(await screen.findByText(confirmed)).toBeInTheDocument();
    expect(posts).toContainEqual({ url: REFS_URL, body: { targets: [{ kind: "item", itemId: fileItem.id }] } });
    expect(chips.queryByText("a.pdf")).not.toBeInTheDocument();
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(chips.getByRole("progressbar", { name: "b.pdf" })).toBeInTheDocument();
  });

  it("cancelling a chip stops its upload, or keeps a waiting file from starting", async () => {
    const pending = deferredUploads();
    setupAdds();
    choose([new File(["a"], "a.pdf"), new File(["b"], "b.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel uploading b.pdf" }));
    expect(screen.queryByText("b.pdf")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel uploading a.pdf" }));
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(screen.queryByText("a.pdf")).not.toBeInTheDocument();
    await act(async () => undefined);
    expect(pending).toHaveLength(1);
  });

  it("a file the precheck refuses stays as a failed chip until dismissed, and is never sent", async () => {
    maxUploadBytes = 1;
    setupAdds();
    choose([new File(["too big"], "big.pdf")]);
    const alert = await within(pill()).findByRole("alert");
    expect(alert.textContent).toMatch(/^big\.pdf: .+/);
    expect(uploadLibraryFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: big.pdf" }));
    expect(within(pill()).queryByRole("alert")).not.toBeInTheDocument();
    expect(plus()).toHaveFocus();
  });

  it("an add from the note picker or the link dialog is confirmed by a toast", async () => {
    setupAdds();
    await chooseItem("Pick notes");
    fireEvent.click(await screen.findByRole("button", { name: "add note" }));
    expect(await screen.findByText(confirmed)).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "notes" })).not.toBeInTheDocument();
    await chooseItem("Add a link");
    fireEvent.click(await screen.findByRole("button", { name: "add link" }));
    await waitFor(() => expect(screen.getAllByText(confirmed)).toHaveLength(2));
    expect(posts.map((p) => p.url)).toEqual([REFS_URL, "/api/spaces/me/items/links", REFS_URL]);
  });

  it("with the references list on screen, adds are not confirmed by a toast", async () => {
    const pending = deferredUploads();
    setupAdds({ confirmAdds: false });
    await chooseItem("Pick notes");
    fireEvent.click(await screen.findByRole("button", { name: "add note" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "notes" })).not.toBeInTheDocument());
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(screen.queryByText("a.pdf")).not.toBeInTheDocument());
    await act(async () => undefined);
    expect(screen.queryByText(confirmed)).not.toBeInTheDocument();
    expect(posts).toHaveLength(2);
  });

  it("an upload whose add finishes after leaving the conversation shows no toast on the next screen", async () => {
    const pending = deferredUploads();
    let release!: () => void;
    holdAdd = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { leave } = setupAdds();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(posts).toHaveLength(1));
    leave();
    await act(async () => release());
    await act(async () => undefined);
    expect(screen.queryByText(confirmed)).not.toBeInTheDocument();
  });

  it("the library picker is told which files and links the conversation already has", async () => {
    setupAdds();
    await waitFor(() => expect(screen.getByTestId("composer-file-input")).toBeInTheDocument());
    await act(async () => undefined);
    await chooseItem("Pick from your space library");
    await screen.findByRole("dialog", { name: "library" });
    expect([...pickedIds.library!]).toEqual(["item-old-file", "item-old-link"]);
  });
});

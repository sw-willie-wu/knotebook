import { useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatStatusDto } from "@knotebook/shared";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { ChatSendFail, type ChatStreamEvent, type fetchConversation, type streamChatQuestion } from "./chat-api";
import { ChatInput } from "./ChatInput";
import { createChatStore } from "./store";

const USER = "alice";
const CID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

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

function setup(status: Partial<ChatStatusDto> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const s = fakeStream();
  const fetchOne = vi.fn<typeof fetchConversation>(() => new Promise(() => undefined));
  const store = createChatStore({ userId: USER, queryClient, stream: s.fn, fetchConversation: fetchOne, sleep: () => Promise.resolve() });
  const holder = createChatHolder(USER);
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  const full: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3, ...status };
  function Harness() {
    const inputRef = useRef<HTMLTextAreaElement>(null);
    return <ChatInput conversationId={CID} status={full} inputRef={inputRef} />;
  }
  const ui = () => (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <Harness />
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
    expect(screen.getByText("Sending…")).toBeInTheDocument();
    await act(async () => calls[0]!.emit({ type: "conversation", data: { id: CID, title: "Q", userMessageId: "u1" } }));
    expect(screen.queryByText("Sending…")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(box()).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  });

  it("the sending and busy sentences sit under the field as status lines", async () => {
    const { store } = setup();
    act(() => store.ask(OTHER, "elsewhere"));
    expect(screen.getByRole("status")).toHaveTextContent("is still being answered");
  });

  it("while this conversation's question is being sent the line under the field says so", () => {
    const { store } = setup();
    act(() => store.ask(CID, "Q"));
    expect(screen.getByRole("status")).toHaveTextContent("Sending…");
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

  it("while another conversation's question runs the input is off and there is no Stop", () => {
    const { store, stream } = setup();
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("while another conversation's question runs the input names it by its cached title", () => {
    const { store, queryClient, fetchOne } = setup();
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "Trip plan" });
    act(() => store.ask(OTHER, "elsewhere"));
    const why = "\u2039Trip plan\u203A is still being answered. Wait for it to finish, or stop it there.";
    expect(sentence(why)).toBeInTheDocument();
    expect(box()).toHaveAccessibleDescription(why);
    expect(fetchOne).not.toHaveBeenCalled();
  });

  it("without a cached title it names the running question and sends no request for it", async () => {
    const httpFetch = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", httpFetch);
    try {
      const { store, fetchOne } = setup();
      act(() => store.ask(OTHER, "what is in the budget"));
      await act(async () => undefined);
      expect(sentence("\u2039what is in the budget\u203A is still being answered. Wait for it to finish, or stop it there.")).toBeInTheDocument();
      expect(httpFetch).not.toHaveBeenCalled();
      expect(fetchOne).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a cached title that is still null falls back to the question", () => {
    const { store, queryClient } = setup();
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: null });
    act(() => store.ask(OTHER, "fallback question"));
    expect(screen.getByText(/fallback question/)).toBeInTheDocument();
  });

  it("the name is one line, stripped of direction controls, inside a bdi, and cut at 200 characters", async () => {
    const { store, queryClient } = setup();
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "Line one\nline\u202Etwo" });
    act(() => store.ask(OTHER, "elsewhere"));
    const bdi = screen.getByText("Line one linetwo");
    expect(bdi.tagName).toBe("BDI");
    expect(box()).toHaveAccessibleDescription("\u2039Line one linetwo\u203A is still being answered. Wait for it to finish, or stop it there.");
    await act(async () => queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "x".repeat(250) }));
    expect((await screen.findByText("x".repeat(200))).tagName).toBe("BDI");
  });

  it("the cut never leaves half of a character", () => {
    const { store, queryClient } = setup();
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: null });
    act(() => store.ask(OTHER, "x".repeat(199) + "\u{1F600}tail"));
    expect(screen.getByText("x".repeat(199)).tagName).toBe("BDI");
  });

  it("when the other conversation's question ends the sentence goes and the input is on again", async () => {
    const { store, queryClient, calls } = setup();
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: "Trip plan" });
    act(() => store.ask(OTHER, "elsewhere"));
    expect(box()).toBeDisabled();
    await act(async () => calls[0]!.fail(new ChatSendFail(400, "invalid_body", "server text")));
    expect(screen.queryByText("Trip plan")).not.toBeInTheDocument();
    expect(box()).toBeEnabled();
    expect(box()).not.toHaveAttribute("aria-describedby");
  });

  it("a name with nothing left after cleaning falls back to the generic sentence", () => {
    const { store, queryClient } = setup();
    queryClient.setQueryData(chatKeys.conversation(USER, OTHER), { id: OTHER, title: null });
    act(() => store.ask(OTHER, "\u202E\u202C"));
    const why = "This conversation is still being answered. Wait for it to finish, or stop it first.";
    expect(screen.getByText(why)).toBeInTheDocument();
    expect(box()).toHaveAccessibleDescription(why);
  });

  it.each([
    ["no_model", "AI isn't set up on this site. Ask the site admin."],
    ["anthropic_only", "Chat works only with an OpenAI-compatible model service, and this site's models aren't one. Ask the site admin."],
    ["not_checked", "None of this site's models has passed the chat check. Ask the site admin."],
    ["reading_unavailable", "This site's server runs without the note editing service, so chat can't read notes. Ask the site admin."],
  ] as const)("when chat can't answer (%s) the input is replaced by why", (reason, sentence) => {
    setup({ available: false, reason });
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it.each([
    [409, "chat_busy", undefined, "This conversation is still being answered. Wait for it to finish, or stop it first."],
    [409, "conversation_full", undefined, "This conversation is already long. Start a new one."],
    [400, "invalid_body", undefined, "The request was malformed."],
    [404, "not_found", undefined, "We couldn't find what you were looking for."],
    [429, "too_many_requests", undefined, "You've reached the chat usage limit for now. Ask again in a little while."],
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

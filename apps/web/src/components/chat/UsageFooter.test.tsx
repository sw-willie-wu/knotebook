import { useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatConversationDto, ChatStatusDto, ChatUsageDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import "@/i18n/chat-strings";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { stubLayoutTier } from "@/test/layout-tier";
import { ApiFail } from "@/api/client";
import { Toaster } from "@/components/ui/toast";
import type { streamChatCondense, streamChatQuestion } from "./chat-api";
import { ChatInput } from "./ChatInput";
import { createChatStore } from "./store";

const USER = "alice";
const CID = "11111111-1111-4111-8111-111111111111";
const SCOPE = { referencesOnly: false, set: () => {}, nothingToRead: false };
const CHARS: ChatUsageDto = { unit: "char", limit: 1000, total: 280, parts: { fixed: 100, memory: 80, question: 0, read: 100 }, reported: false, condense: "ready" };
const TOKENS: ChatUsageDto = { unit: "token", limit: 65_536, total: 18_000, parts: { fixed: 3_000, memory: 6_000, question: 80, read: 8_920 }, reported: true, condense: "ready" };

afterEach(() => vi.unstubAllGlobals());

function setup(usage?: ChatUsageDto, status: Partial<ChatStatusDto> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const conversation: ChatConversationDto = { id: CID, title: "Q", referencesOnly: false, messages: [], ...(usage === undefined ? {} : { usage }) };
  queryClient.setQueryData(chatKeys.conversation(USER, CID), conversation);
  const condenses: { finish(ok: boolean): void; refuse(status: number, code: string): void }[] = [];
  const condense = vi.fn<typeof streamChatCondense>(
    () =>
      new Promise((resolve, reject) =>
        condenses.push({ finish: (ok) => resolve(ok ? { ok: true } : { ok: false }), refuse: (status, code) => reject(new ApiFail(status, code, code)) }),
      ),
  );
  const stream = vi.fn<typeof streamChatQuestion>(() => new Promise(() => undefined));
  const store = createChatStore({ userId: USER, queryClient, stream, condense, fetchConversation: () => new Promise(() => undefined), sleep: () => Promise.resolve() });
  const holder = createChatHolder(USER);
  holder.store = store;
  const full: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3, ...status };
  function Harness() {
    const inputRef = useRef<HTMLTextAreaElement>(null);
    return <ChatInput conversationId={CID} status={full} inputRef={inputRef} scope={SCOPE} />;
  }
  render(
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  const patch = async (next: ChatUsageDto) => {
    await act(async () => {
      queryClient.setQueryData(chatKeys.conversation(USER, CID), { ...conversation, usage: next });
    });
  };
  return { store, stream, condense, condenses, patch };
}

const ring = () => screen.getByRole("button", { name: /^Context usage \d+%$/ });
const open = () => {
  fireEvent.click(ring());
  return screen.getByRole("dialog", { name: "Context usage" });
};
const tidy = () => screen.getByRole("button", { name: "Condense now" });
const box = () => screen.getByRole("textbox", { name: "Ask a question…" });

describe("the usage ring", () => {
  it("is not there without usage, and the reminder is", () => {
    setup();
    expect(screen.queryByRole("button", { name: /Context usage/ })).not.toBeInTheDocument();
    expect(screen.getByText("AI can make mistakes. Check important information.")).toBeInTheDocument();
  });

  it.each([
    [590, "59%", "low", "59 100"],
    [595, "60%", "mid", "60 100"],
    [600, "60%", "mid", "60 100"],
    [794, "79%", "mid", "79 100"],
    [795, "80%", "high", "80 100"],
    [1000, "100%", "high", "100 100"],
    [1120, "112%", "high", "100 100"],
  ])("at %i of 1000 shows %s in the %s colour", (total, percent, level, dash) => {
    setup({ ...CHARS, total });
    expect(ring()).toHaveTextContent(percent);
    expect(ring()).toHaveAccessibleName(`Context usage ${percent}`);
    expect(ring()).toHaveAttribute("title", `Context usage ${percent} (show details)`);
    const arc = screen.getByTestId("usage-ring");
    expect(arc.style.stroke).toBe(`var(--kb-usage-${level})`);
    expect(arc).toHaveAttribute("stroke-dasharray", dash);
  });

  it("opens from the keyboard's button and gives the focus back on Escape", async () => {
    setup(CHARS);
    ring().focus();
    const dialog = open();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(ring()).toHaveFocus();
  });

  it("closes from the sheet's backdrop and not from the card", async () => {
    stubLayoutTier("phone");
    setup(CHARS);
    const dialog = open();
    fireEvent.click(screen.getByText("Instructions"));
    expect(dialog).toBeInTheDocument();
    fireEvent.click(dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("is a bottom sheet on a phone, which gives the focus back too", async () => {
    stubLayoutTier("phone");
    setup(CHARS);
    ring().focus();
    const dialog = open();
    expect(dialog).toHaveClass("fixed", "inset-0");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(ring()).toHaveFocus();
  });
});

describe("the usage card", () => {
  it("counts characters", () => {
    setup(CHARS);
    const card = open();
    expect(card).toHaveTextContent("28% in total");
    expect(card).not.toHaveTextContent("About");
    expect(card).toHaveTextContent("280 / 1,000 characters");
    expect(card).toHaveTextContent("The size of the last request sent to the AI for your previous question.");
    expect(card).not.toHaveTextContent("estimates");
    expect(card).toHaveTextContent("Instructions100 characters");
    expect(card).not.toHaveTextContent("includes a summary");
    expect(card.querySelectorAll("[data-part]")).toHaveLength(3);
  });

  it.each([
    [65_536, 52_224, "51K / 64K tokens", "about 8K"],
    [262_144, 52_224, "51K / 256K tokens", "about 8K"],
    [128_000, 52_000, "52K / 128K tokens", "about 8.2K"],
    [100_000, 52_000, "52K / 100K tokens", "about 8.2K"],
  ])("takes one size of K for all of a card, by its limit of %i", (limit, total, amounts, read) => {
    setup({ ...TOKENS, limit, total, parts: { fixed: total - 8192, memory: 0, question: 0, read: 8192 } });
    const card = open();
    expect(card).toHaveTextContent(amounts);
    expect(card).toHaveTextContent(`What was read${read}`);
  });

  it("counts tokens, with the parts as estimates", () => {
    setup({ ...TOKENS, summary: true });
    const card = open();
    expect(card).toHaveTextContent("27% in total");
    expect(card).toHaveTextContent("18K / 64K tokens");
    expect(card).toHaveTextContent("The total is what the model reported; the parts are estimates.");
    expect(card).toHaveTextContent("Conversation memoryincludes a summaryabout 5.9K");
    expect(card).toHaveTextContent("This questionabout 80");
    expect(card).toHaveTextContent("What was readabout 8.7K");
    expect(card).not.toHaveTextContent("characters");
  });

  it("marks the total as an estimate when the model reported nothing", () => {
    setup({ ...TOKENS, reported: false });
    const card = open();
    expect(card).toHaveTextContent("About 27% in total");
    expect(card).toHaveTextContent("The model didn't report its usage");
  });

  it("says it was worked out after condensing, until the next answer", () => {
    setup({ ...TOKENS, reported: false, estimatedAfterCondensing: true });
    const card = open();
    expect(card).toHaveTextContent("About 27% in total");
    expect(card).toHaveTextContent("Estimated after condensing; the next answer updates it.");
    expect(card).not.toHaveTextContent("didn't report");
    expect(card).not.toHaveTextContent("previous question");
  });
});

describe("condensing by hand from the card", () => {
  it.each([
    ["single", "There is only one exchange, so there is nothing to condense."],
    ["done", "The earlier conversation is already condensed."],
  ] as const)("can't be pressed when there is nothing to condense: %s", (condense, why) => {
    const s = setup({ ...CHARS, condense });
    expect(open()).toHaveTextContent(why);
    expect(tidy()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(tidy());
    expect(s.condense).not.toHaveBeenCalled();
  });

  it("can't be pressed while the AI is answering", () => {
    const s = setup(CHARS);
    act(() => s.store.ask(CID, "Q"));
    expect(open()).toHaveTextContent("The AI is answering.");
    expect(tidy()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(tidy());
    expect(s.condense).not.toHaveBeenCalled();
  });

  it("can't be pressed while chat can't answer", () => {
    const s = setup(CHARS, { available: false, reason: "no_model" });
    open();
    expect(tidy()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(tidy());
    expect(s.condense).not.toHaveBeenCalled();
  });

  it("while it runs the box takes text but sends none, and says what is going on", () => {
    const s = setup(CHARS);
    open();
    fireEvent.click(tidy());
    expect(s.condense).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toHaveTextContent("Condensing the earlier conversation…");
    expect(tidy()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(tidy());
    expect(s.condense).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("run-progress")).toHaveTextContent("Condensing the earlier conversation…");
    expect(box()).toBeEnabled();
    fireEvent.change(box(), { target: { value: "next" } });
    expect(box()).toHaveValue("next");
    expect(screen.getByRole("button", { name: "Send", hidden: true })).toBeDisabled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(s.stream).not.toHaveBeenCalled();
    expect(box()).toHaveValue("next");
  });

  it.each([
    [429, "too_many_requests"],
    [409, "chat_answering_limit"],
    [503, "provider_unavailable"],
  ])("closes the card when refused with %i %s, so that the reason under the box shows", async (status, code) => {
    const s = setup(CHARS);
    ring().focus();
    open();
    fireEvent.click(tidy());
    await act(async () => s.condenses[0]!.refuse(status, code));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("alert")).not.toBeEmptyDOMElement();
    expect(ring()).toHaveFocus();
    // The reason still there doesn't close the card the next time.
    open();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes when refused after it was closed and opened again meanwhile", async () => {
    const s = setup(CHARS);
    open();
    fireEvent.click(tidy());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    open();
    await act(async () => s.condenses[0]!.refuse(429, "too_many_requests"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("says that it didn't work in a toast when the card is closed by then", async () => {
    const s = setup(CHARS);
    render(<Toaster />);
    open();
    fireEvent.click(tidy());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await act(async () => s.condenses[0]!.finish(false));
    expect(await screen.findByText("That didn't work. The conversation is unchanged.")).toBeInTheDocument();
  });

  it("reads out that it is under way and that it didn't work", async () => {
    const s = setup(CHARS);
    const status = within(open()).getByRole("status");
    expect(status).toBeEmptyDOMElement();
    fireEvent.click(tidy());
    expect(status).toHaveTextContent("Condensing the earlier conversation…");
    await act(async () => s.condenses[0]!.finish(false));
    expect(status).toHaveTextContent("That didn't work.");
  });

  it("closes the phone's sheet when refused and gives the focus back to the ring", async () => {
    stubLayoutTier("phone");
    const s = setup(CHARS);
    open();
    fireEvent.click(tidy());
    await act(async () => s.condenses[0]!.refuse(429, "too_many_requests"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(ring()).toHaveFocus();
  });

  it("says when it didn't work and can be pressed again, only while there is something to condense", async () => {
    const s = setup(CHARS);
    open();
    fireEvent.click(tidy());
    await act(async () => s.condenses[0]!.finish(false));
    expect(screen.getByRole("dialog")).toHaveTextContent("That didn't work. The conversation is unchanged.");
    fireEvent.click(tidy());
    expect(s.condense).toHaveBeenCalledTimes(2);
    await act(async () => s.condenses[1]!.finish(false));
    await s.patch({ ...CHARS, condense: "done" });
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("already condensed"));
    expect(screen.getByRole("dialog")).not.toHaveTextContent("That didn't work.");
  });
});

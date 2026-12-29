import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatConversationDto, ChatMessageDto, ChatNoteEditsDto, ChatStatusDto } from "@knotebook/shared";
import { ANCHOR_FLASH_ATTR } from "@/hooks/useBlockAnchor";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import "@/i18n/chat-strings";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { ConversationView } from "./ConversationView";
import { getChatStore } from "./store";
import { settle } from "./notes/notes-test-host";

const CID = "11111111-1111-4111-8111-111111111111";
const UMID = "33333333-3333-4333-8333-333333333333";
const AMID = "44444444-4444-4444-8444-444444444444";
const NOTE = "a2222222-2222-4222-8222-222222222222";

const EDITS: ChatNoteEditsDto[] = [
  {
    note: { id: NOTE, title: "Weekly meeting", path: "/n/alice/weekly", groupName: null, own: true, canEdit: true },
    automatic: true,
    leftOut: 0,
    places: [{ id: "p1", state: "applied", blockId: "block-p1", canRevert: true }],
  },
];
const message = (id: string, role: "user" | "assistant", text: string): ChatMessageDto => ({
  id,
  role,
  text,
  status: "complete",
  createdAt: "2026-01-01T00:00:00.000Z",
  sources: [{ noteId: NOTE, title: "Weekly meeting" }],
  unavailableSources: 0,
});
const ANSWERED: ChatConversationDto = {
  id: CID,
  title: "Q",
  referencesOnly: false,
  messages: [message(UMID, "user", "Shorten it"), { ...message(AMID, "assistant", "Shortened."), edits: EDITS }],
};
const STATUS: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3, edits: true };

let block: HTMLElement | null = null;
afterEach(() => {
  vi.unstubAllGlobals();
  block?.remove();
  document.querySelectorAll(`[${ANCHOR_FLASH_ATTR}]`).forEach((el) => el.remove());
});

/** `askFirst` is sent before the conversation is on screen. */
async function show(server: { current: ChatConversationDto }, askFirst = false) {
  block = document.createElement("div");
  block.className = "bn-block-outer";
  block.setAttribute("data-id", "block-p1");
  document.body.appendChild(block);
  const sse = [
    ["conversation", { id: CID, title: "Q", userMessageId: UMID }],
    ["end", { status: "complete", messageId: AMID, edits: EDITS }],
  ]
    .map(([event, data]) => `event: ${String(event)}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input) === "/api/ai/chat/questions") {
        server.current = ANSWERED;
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (String(input) === `/api/ai/chat/conversations/${CID}`) return new Response(JSON.stringify(server.current), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response("{}", { status: 404 });
    }),
  );
  const holder = createChatHolder("alice");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (askFirst) {
    await act(async () => getChatStore(holder, queryClient).ask(CID, "Shorten it", "auto", NOTE));
    await settle();
  }
  render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <ChatHolderContext.Provider value={holder}>
          <BlockAnchorContext.Provider value={{ currentNoteId: NOTE, requestAnchor: () => {}, scrollToTop: () => {} }}>
            <ConversationView conversationId={CID} placement="panel" status={STATUS} noteId={NOTE} />
          </BlockAnchorContext.Provider>
        </ChatHolderContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await settle();
  return { holder, queryClient };
}

const marks = () => document.querySelectorAll(`[${ANCHOR_FLASH_ATTR}]`).length;

describe("changes in a conversation", () => {
  it("a stored answer shows the card instead of the list of what was read, and marks nothing", async () => {
    await show({ current: ANSWERED });
    expect(screen.getByText("Applied automatically")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Go to the change" })).toHaveLength(1);
    expect(screen.queryByRole("link", { name: "Weekly meeting" })).toBeNull();
    expect(marks()).toBe(0);
  });

  it("an answer that finished while the conversation was elsewhere marks nothing when it is shown", async () => {
    await show({ current: { ...ANSWERED, messages: [] } }, true);
    expect(screen.getByText("Applied automatically")).toBeInTheDocument();
    expect(marks()).toBe(0);
  });

  it("an answer that just finished here shows the card and marks the change", async () => {
    const server = { current: { ...ANSWERED, messages: [] as ChatMessageDto[] } };
    const { holder, queryClient } = await show(server);
    await act(async () => getChatStore(holder, queryClient).ask(CID, "Shorten it", "auto", NOTE));
    await settle();
    expect(screen.getByText("Applied automatically")).toBeInTheDocument();
    expect(marks()).toBe(1);
  });
});

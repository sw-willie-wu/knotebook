import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { ChatConversationSummaryDto, ChatStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { ChatNoteSheet } from "./ChatNoteSheet";

const NOTE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "11111111-1111-4111-8111-111111111111";
const C3 = "33333333-3333-4333-8333-333333333333";

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const READING_UNAVAILABLE: ChatStatusDto = { enabled: true, available: false, reason: "reading_unavailable", questionMaxChars: 4000, answeringMax: 3 };
const READING_SENTENCE = "This site's server runs without the note editing service, so chat can't read notes. Ask the site admin.";

const summary = (id: string, title: string | null): ChatConversationSummaryDto => ({ id, title, updatedAt: new Date(Date.now() - 3_600_000).toISOString(), unread: false });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

interface Call {
  method: string;
  url: string;
}
let calls: Call[];

const STATUS = "/api/ai/chat/status";
const LIST = "/api/ai/chat/conversations";

function stubFetch(o: { status?: () => Response | Promise<Response>; conversations?: ChatConversationSummaryDto[] } = {}): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input) };
      calls.push(call);
      if (call.url === STATUS) return o.status ? o.status() : json(ON);
      if (call.method === "POST" && call.url === LIST) return json({ id: C3 }, 201);
      return json({ conversations: o.conversations ?? [summary(C1, "First")] });
    }),
  );
}

const listCalls = () => calls.filter((c) => c.url.startsWith(LIST));

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

/** The ⋮ item unmounts as the sheet opens, as in the note menu; `menu-trigger` is the ⋮ button handed over as `returnFocusRef`. */
function Host({ noteTitle, onClose }: { noteTitle: string; onClose?: () => void }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button ref={triggerRef} type="button">
        menu-trigger
      </button>
      {!open && (
        <button type="button" onClick={() => setOpen(true)}>
          menu-item
        </button>
      )}
      {open && (
        <ChatNoteSheet
          noteId={NOTE}
          noteTitle={noteTitle}
          returnFocusRef={triggerRef}
          onClose={() => {
            onClose?.();
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function renderSheet(o: { noteTitle?: string; onClose?: () => void } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={createChatHolder("alice")}>
        <MemoryRouter initialEntries={[`/notes/${NOTE}`]}>
          <Routes>
            <Route
              path="*"
              element={
                <>
                  <Host noteTitle={o.noteTitle ?? "Trip plan"} onClose={o.onClose} />
                  <LocationProbe />
                </>
              }
            />
          </Routes>
        </MemoryRouter>
        <Toaster />
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  const item = screen.getByText("menu-item");
  item.focus();
  fireEvent.click(item);
  return screen.getByTestId("chat-sheet");
}

const location = () => screen.getByTestId("location").textContent;
const withoutIsolates = (s: string | null | undefined) => (s ?? "").replace(/[\u2068\u2069]/g, "");

beforeEach(async () => {
  await i18n.changeLanguage("en");
  dismissAllToasts();
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => dismissAllToasts());
});

describe("ChatNoteSheet", () => {
  it("is a full page titled with this note's conversations, listing them", async () => {
    stubFetch();
    const sheet = renderSheet();
    expect(within(sheet).getByRole("heading", { name: "Conversations with this note" })).toBeInTheDocument();
    expect(await within(sheet).findByRole("button", { name: /First/ })).toBeInTheDocument();
    expect(listCalls().map((c) => c.url)).toEqual([`${LIST}?note=${NOTE}`]);
  });

  it("picking a conversation goes to its chat page", async () => {
    stubFetch();
    const sheet = renderSheet();
    fireEvent.click(await within(sheet).findByRole("button", { name: /First/ }));
    await waitFor(() => expect(location()).toBe(`/chat/${C1}`));
  });

  it("New chat says which note was added, as a toast with the title cleaned, and goes to the new conversation's page", async () => {
    stubFetch({ conversations: [] });
    const sheet = renderSheet({ noteTitle: "Trip\u202E plan\n" });
    await within(sheet).findByText("This note isn't in any of your conversations yet. Start one and this note is added to its references.");
    fireEvent.click(within(sheet).getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(location()).toBe(`/chat/${C3}`));
    const expected = "Added ‹Trip plan› to this conversation's references.";
    const toasts = await screen.findAllByText((_, element) => element?.children.length === 0 && withoutIsolates(element.textContent) === expected);
    expect(toasts.length).toBeGreaterThan(0);
    expect(toasts[0]!.textContent).toBe("Added ‹\u2068Trip plan\u2069› to this conversation's references.");
  });

  it("an untitled note is named by the title placeholder in the toast", async () => {
    stubFetch({ conversations: [] });
    const sheet = renderSheet({ noteTitle: "  " });
    await within(sheet).findByText("This note isn't in any of your conversations yet. Start one and this note is added to its references.");
    fireEvent.click(within(sheet).getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(location()).toBe(`/chat/${C3}`));
    const expected = `Added ‹${i18n.t("note.titlePlaceholder")}› to this conversation's references.`;
    expect(
      (await screen.findAllByText((_, element) => element?.children.length === 0 && withoutIsolates(element.textContent) === expected)).length,
    ).toBeGreaterThan(0);
  });

  it("without the note editing service shows only that sentence and asks for no list", async () => {
    stubFetch({ status: () => json(READING_UNAVAILABLE) });
    const sheet = renderSheet();
    expect(await within(sheet).findByText(READING_SENTENCE)).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(listCalls()).toHaveLength(0);
    expect(within(sheet).queryByRole("button", { name: "New chat" })).toBeNull();
  });

  it("shows Loading until the status is back, asking for no list before it", async () => {
    const status = deferred<Response>();
    stubFetch({ status: () => status.promise });
    const sheet = renderSheet();
    expect(within(sheet).getByText("Loading…")).toBeInTheDocument();
    expect(listCalls()).toHaveLength(0);
    await act(async () => status.resolve(json(ON)));
    expect(await within(sheet).findByRole("button", { name: /First/ })).toBeInTheDocument();
  });

  it("opening the sheet again sends no second status request", async () => {
    stubFetch();
    const sheet = renderSheet();
    await within(sheet).findByRole("button", { name: /First/ });
    const statusCalls = () => calls.filter((c) => c.url === STATUS).length;
    expect(statusCalls()).toBe(1);
    fireEvent.click(within(sheet).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByTestId("chat-sheet")).toBeNull());
    fireEvent.click(screen.getByText("menu-item"));
    await within(screen.getByTestId("chat-sheet")).findByRole("button", { name: /First/ });
    await act(async () => {});
    expect(statusCalls()).toBe(1);
  });

  it("Back closes the sheet and focus returns to the ⋮ button", async () => {
    stubFetch();
    const onClose = vi.fn();
    const sheet = renderSheet({ onClose });
    await within(sheet).findByRole("button", { name: /First/ });
    const back = within(sheet).getByRole("button", { name: "Back" });
    expect(back).toHaveClass("h-11");
    fireEvent.click(back);
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("chat-sheet")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "menu-trigger" })));
  });

  it("Escape closes the sheet", async () => {
    stubFetch();
    const onClose = vi.fn();
    const sheet = renderSheet({ onClose });
    await within(sheet).findByRole("button", { name: /First/ });
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("chat-sheet")).toBeNull());
  });

  it("Back while New chat is on its way stays on the note and shows no toast", async () => {
    const post = deferred<Response>();
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input) };
        calls.push(call);
        if (call.url === STATUS) return json(ON);
        if (call.method === "POST") return post.promise;
        return json({ conversations: [] });
      }),
    );
    const sheet = renderSheet();
    await within(sheet).findByText("This note isn't in any of your conversations yet. Start one and this note is added to its references.");
    fireEvent.click(within(sheet).getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    fireEvent.click(within(sheet).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByTestId("chat-sheet")).toBeNull());
    await act(async () => post.resolve(json({ id: C3 }, 201)));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(location()).toBe(`/notes/${NOTE}`);
    expect(screen.queryByText((_, element) => element?.children.length === 0 && withoutIsolates(element.textContent).startsWith("Added ‹"))).toBeNull();
  });
});

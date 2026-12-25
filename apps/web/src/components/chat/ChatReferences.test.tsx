import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useRef } from "react";
import { MemoryRouter } from "react-router";
import type { NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { ReferencesProvider } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { ChatReferencesPanelSlot, ChatReferencesSheet, useChatReferencesController } from "./ChatReferences";
import { useChatReferencesDismiss } from "./use-chat-references-dismiss";

const alphaRef: NoteReferenceDto = { id: "r-alpha", kind: "note", accessible: true, noteId: "n-alpha", title: "Alpha", path: "/n/alice/alpha" };
const hiddenRef: NoteReferenceDto = { id: "r-hidden", kind: "note", accessible: false };

let refs: NoteReferenceDto[];
let addAnswer: { status: number; body: unknown } | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (/^\/api\/ai\/chat\/conversations\/[^/]+\/references$/.test(url)) {
        if (method === "GET") return Promise.resolve(json({ references: refs }));
        if (method === "POST" && addAnswer !== null) return Promise.resolve(json(addAnswer.body, addAnswer.status));
      }
      if (url.startsWith("/api/search?")) {
        return Promise.resolve(json({ hits: [{ note: { id: "n-beta", title: "Beta", slug: "beta", ownerHandle: "alice", groupId: null }, matchedOn: "title", matches: [] }], nextCursor: null }));
      }
      return Promise.resolve(json({ error: { code: "not_found", message: "Not found" } }, 404));
    }),
  );
}

function Page({ conversationId, onWidthChange }: { conversationId: string; onWidthChange: (px: number, commit: boolean) => void }) {
  const controller = useChatReferencesController(conversationId);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const { onKeyDown } = useChatReferencesDismiss(controller, toggleRef);
  return (
    <ReferencesProvider value={controller}>
      <button ref={toggleRef} type="button" onClick={controller.open}>
        toggle
      </button>
      <div onKeyDown={onKeyDown}>
        <p tabIndex={-1}>conversation body</p>
        <ChatReferencesPanelSlot conversationId={conversationId} width={320} onWidthChange={onWidthChange} toggleRef={toggleRef} />
        <ChatReferencesSheet conversationId={conversationId} returnFocusRef={toggleRef} />
      </div>
    </ReferencesProvider>
  );
}

function renderPage(conversationId = "c1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onWidthChange = vi.fn();
  const view = (id: string) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChatHolderContext.Provider value={createChatHolder("u1")}>
          <Page conversationId={id} onWidthChange={onWidthChange} />
        </ChatHolderContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const utils = render(view(conversationId));
  return { onWidthChange, switchTo: (id: string) => utils.rerender(view(id)) };
}

const toggle = () => screen.getByRole("button", { name: "toggle" });

async function openPanel() {
  fireEvent.click(toggle());
  const panel = await screen.findByTestId("references-panel");
  await within(panel).findByText("Alpha");
  return panel;
}

beforeEach(async () => {
  refs = [alphaRef];
  addAnswer = null;
  stubServer();
  stubLayoutTier("docked");
  await i18n.changeLanguage("en");
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the conversation's references panel", () => {
  it("draws only notes, has no change log, and says what the list does for the conversation", async () => {
    renderPage();
    const panel = await openPanel();
    expect(within(panel).getAllByTestId(/^references-category-/).map((s) => s.getAttribute("data-testid"))).toEqual(["references-category-note"]);
    expect(within(panel).queryByRole("button", { name: "Change log" })).toBeNull();
    expect(within(panel).getByText(i18n.t("chat.references.subtitle"))).toBeInTheDocument();
  });

  it("a note the person can no longer read is listed as such", async () => {
    refs = [alphaRef, hiddenRef];
    renderPage();
    const panel = await openPanel();
    expect(within(panel).getByText("Note you can't access")).toBeInTheDocument();
  });

  it("640–1279: Esc inside the panel closes it and focus goes back to the toggle", async () => {
    stubLayoutTier("overlay");
    renderPage();
    const panel = await openPanel();
    panel.focus();
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
    expect(toggle()).toHaveFocus();
  });

  it("from 1280 wide Esc leaves the panel open", async () => {
    renderPage();
    const panel = await openPanel();
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(screen.getByTestId("references-panel")).toBeInTheDocument();
  });

  it("640–1279: Esc outside the panel leaves it open", async () => {
    stubLayoutTier("overlay");
    renderPage();
    await openPanel();
    fireEvent.keyDown(screen.getByText("conversation body"), { key: "Escape" });
    expect(screen.getByTestId("references-panel")).toBeInTheDocument();
  });

  it("switching conversation remounts the panel: a picker opened on one comes back on neither", async () => {
    const { switchTo } = renderPage();
    await openPanel();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat.references.pickNotes") }));
    await screen.findByRole("dialog");
    switchTo("c2");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("references-panel")).toBeInTheDocument();
    switchTo("c1");
    await within(screen.getByTestId("references-panel")).findByText("Alpha");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("on a phone it opens as the full-page sheet, and closing it gives focus back to the toggle", async () => {
    stubLayoutTier("phone");
    renderPage();
    toggle().focus();
    fireEvent.click(toggle());
    const sheet = await screen.findByTestId("references-sheet");
    await within(sheet).findByText("Alpha");
    expect(screen.queryByTestId("references-panel")).toBeNull();
    fireEvent.click(within(sheet).getByRole("button", { name: /^‹?\s*Back/ }));
    await waitFor(() => expect(screen.queryByTestId("references-sheet")).toBeNull());
    expect(toggle()).toHaveFocus();
  });

  it("the picker says the conversation's references are full when the server refuses", async () => {
    addAnswer = { status: 409, body: { error: { code: "chat_reference_limit", message: "full" } } };
    renderPage();
    await openPanel();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat.references.pickNotes") }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "be" } });
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Beta/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add (1)" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(i18n.t("errors.chat_reference_limit"));
  });

  it("the resize handle hands the new width to the caller", async () => {
    const { onWidthChange } = renderPage();
    await openPanel();
    fireEvent.keyDown(screen.getByRole("separator", { name: "Resize the references panel" }), { key: "ArrowLeft" });
    expect(onWidthChange).toHaveBeenCalledWith(336, true);
  });

  it("the picker is labelled for every note the person can read, not for one space", async () => {
    renderPage();
    await openPanel();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat.references.pickNotes") }));
    expect(await screen.findByRole("dialog", { name: i18n.t("chat.references.pickNotes") })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pick notes from this space" })).toBeNull();
  });

  it("the panel's close button gives focus back to the toggle", async () => {
    renderPage();
    const panel = await openPanel();
    fireEvent.click(within(panel).getByRole("button", { name: "Close references" }));
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
    await waitFor(() => expect(toggle()).toHaveFocus());
  });

  it("crossing the phone width closes the open panel and opens no sheet", async () => {
    const tier = stubLayoutTier("docked");
    renderPage();
    await openPanel();
    act(() => tier.setLayoutTier("phone"));
    await waitFor(() => expect(screen.queryByTestId("references-panel")).toBeNull());
    expect(screen.queryByTestId("references-sheet")).toBeNull();
  });

  it("on a phone, switching conversation closes the sheet", async () => {
    stubLayoutTier("phone");
    const { switchTo } = renderPage();
    fireEvent.click(toggle());
    await within(await screen.findByTestId("references-sheet")).findByText("Alpha");
    switchTo("c2");
    await waitFor(() => expect(screen.queryByTestId("references-sheet")).toBeNull());
  });

  it("a panel that crashed on one conversation is reset when the next one opens", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    sessionStorage.clear();
    // A title that React cannot render makes the row throw inside the boundary.
    refs = [{ ...alphaRef, title: {} as unknown as string }];
    const { switchTo } = renderPage();
    fireEvent.click(toggle());
    expect(await screen.findByText(i18n.t("errors.fallback"))).toBeInTheDocument();
    switchTo("c2");
    expect(reload).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });
});

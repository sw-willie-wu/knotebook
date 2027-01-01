import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { MemoryRouter } from "react-router";
import type { NoteReferenceDto, SpaceItemDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { ApiFail } from "@/api/client";
import { __resetCollapseStateForTests } from "@/components/references/collapse-state";
import { dismissAllToasts, useToasts } from "@/components/ui/toast";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { ReferencesProvider } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { ChatReferencesPanelSlot, ChatReferencesSheet, useChatReferencesController } from "./ChatReferences";
import { useChatReferencesDismiss } from "./use-chat-references-dismiss";
import { foundNote, group, groupsBody, searchNote } from "@/test/search-fixtures";

const uploadLibraryFile = vi.hoisted(() => vi.fn());
vi.mock("@/api/space-items", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/space-items")>()), uploadLibraryFile }));

const alphaRef: NoteReferenceDto = { id: "r-alpha", kind: "note", accessible: true, noteId: "n-alpha", title: "Alpha", path: "/n/alice/alpha" };
const hiddenRef: NoteReferenceDto = { id: "r-hidden", kind: "note", accessible: false };

const libraryFile = (id: string, fileName: string, size = 2048): SpaceItemDto => ({ id, kind: "file", fileName, mime: "application/pdf", size, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "u1", canDelete: true });
const libraryLink: SpaceItemDto = { id: "item-link", kind: "link", url: "https://example.com/", title: "Example", createdAt: "2026-01-01T00:00:00Z", createdByHandle: "u1", canDelete: true };
const library: Record<string, SpaceItemDto> = {};

function refOf(item: SpaceItemDto): NoteReferenceDto {
  return item.kind === "file"
    ? { id: `r-${item.id}`, kind: "file", accessible: true, itemId: item.id, fileName: item.fileName, mime: item.mime, size: item.size }
    : { id: `r-${item.id}`, kind: "link", accessible: true, itemId: item.id, url: item.url, title: item.title };
}

let refs: NoteReferenceDto[];
let addAnswer: { status: number; body: unknown } | null;
let linkAnswer: { status: number; body: unknown };
let maxUploadBytes: number | undefined;
let calls: { url: string; method: string; body: unknown }[];
let searchTimedOut = false;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ url, method, body });
      if (/^\/api\/ai\/chat\/conversations\/[^/]+\/references$/.test(url)) {
        if (method === "GET") return Promise.resolve(json({ references: refs }));
        if (method === "POST" && addAnswer !== null) return Promise.resolve(json(addAnswer.body, addAnswer.status));
        if (method === "POST") {
          const { targets } = body as { targets: { kind: string; itemId?: string }[] };
          const added = targets.flatMap((t) => (t.itemId !== undefined && library[t.itemId] !== undefined ? [refOf(library[t.itemId]!)] : []));
          refs = [...refs, ...added.filter((a) => !refs.some((r) => r.id === a.id))];
          return Promise.resolve(json({ references: refs }));
        }
      }
      const removed = /^\/api\/ai\/chat\/conversations\/[^/]+\/references\/([^/]+)$/.exec(url);
      if (removed && method === "DELETE") {
        refs = refs.filter((r) => r.id !== removed[1]);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.startsWith("/api/spaces/me/items?")) {
        const kind = new URL(url, "http://localhost").searchParams.get("kind");
        return Promise.resolve(json({ items: Object.values(library).filter((item) => item.kind === kind), nextCursor: null }));
      }
      if (url === "/api/spaces/me/items/links" && method === "POST") {
        library[libraryLink.id] = libraryLink;
        return Promise.resolve(json(linkAnswer.body, linkAnswer.status));
      }
      if (url === "/api/auth/config") return Promise.resolve(json({ maxUploadBytes, maxMediaUploadBytes: maxUploadBytes }));
      if (url === "/api/storage") return Promise.resolve(json({ usedBytes: 0, quotaBytes: null }));
      if (url.startsWith("/api/search/groups?")) {
        if (searchTimedOut) return Promise.resolve(json(groupsBody([group("note", [], { timedOut: true })])));
        return Promise.resolve(json(groupsBody([group("note", [foundNote(searchNote("n-beta", "Beta", { slug: "beta" }))])])));
      }
      return Promise.resolve(json({ error: { code: "not_found", message: "Not found" } }, 404));
    }),
  );
}

function Toasts() {
  return (
    <>
      {useToasts().map((item) => (
        <p key={item.id} data-testid="toast">
          {item.title}
        </p>
      ))}
    </>
  );
}

function Page({ conversationId, onWidthChange }: { conversationId: string; onWidthChange: (px: number, commit: boolean) => void }) {
  const controller = useChatReferencesController(conversationId);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const focusToggle = useCallback(() => toggleRef.current?.focus(), []);
  const { onKeyDown } = useChatReferencesDismiss(controller, focusToggle);
  return (
    <ReferencesProvider value={controller}>
      <button ref={toggleRef} type="button" onClick={controller.open}>
        toggle
      </button>
      <div onKeyDown={onKeyDown}>
        <p tabIndex={-1}>conversation body</p>
        <ChatReferencesPanelSlot conversationId={conversationId} width={320} onWidthChange={onWidthChange} focusAfterClose={focusToggle} />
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
          <Toasts />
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
  window.localStorage.clear();
  __resetCollapseStateForTests();
  refs = [alphaRef];
  addAnswer = null;
  searchTimedOut = false;
  linkAnswer = { status: 201, body: { item: libraryLink, created: true } };
  maxUploadBytes = undefined;
  calls = [];
  for (const id of Object.keys(library)) delete library[id];
  uploadLibraryFile.mockReset();
  stubServer();
  stubLayoutTier("docked");
  await i18n.changeLanguage("en");
});
afterEach(() => {
  dismissAllToasts();
  vi.unstubAllGlobals();
});

describe("the conversation's references panel", () => {
  it("draws notes, files and links, has no change log, and says what the list does for the conversation", async () => {
    renderPage();
    const panel = await openPanel();
    expect(within(panel).getAllByTestId(/^references-category-/).map((s) => s.getAttribute("data-testid"))).toEqual([
      "references-category-note",
      "references-category-file",
      "references-category-link",
    ]);
    const files = within(panel).getByTestId("references-category-file");
    expect(within(files).getByRole("button", { name: "Upload" })).toBeInTheDocument();
    expect(within(files).getByRole("button", { name: "Pick from the space library" })).toBeInTheDocument();
    expect(within(files).queryAllByText(/./, { selector: "p" }).map((p) => p.textContent)).toEqual([i18n.t("references.emptyCategory")]);
    const links = within(panel).getByTestId("references-category-link");
    expect(within(links).getByRole("button", { name: "Add link" })).toBeInTheDocument();
    expect(within(links).getByRole("button", { name: "Pick from the space library" })).toBeInTheDocument();
    expect(within(links).queryAllByText(/./, { selector: "p" }).map((p) => p.textContent)).toEqual([i18n.t("references.emptyCategory")]);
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

  it("the picker says why text can't be searched, not that nothing matches", async () => {
    renderPage();
    await openPanel();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat.references.pickNotes") }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "-be" } });
    expect(await within(dialog).findByText("This only says what to leave out. Add a word to look for.")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "a b c d e f g h i" } });
    expect(await within(dialog).findByText("Too many words: up to 8.")).toBeInTheDocument();
    expect(within(dialog).queryByText("No matches")).toBeNull();
  });

  it("a search that wasn't finished is not sent again by itself", async () => {
    searchTimedOut = true;
    renderPage();
    await openPanel();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("chat.references.pickNotes") }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "be" } });
    expect(await within(dialog).findByText("Could not load the list.")).toBeInTheDocument();
    expect(calls.filter((c) => c.url.startsWith("/api/search/groups?"))).toHaveLength(1);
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

const NOT_ADDED_EN = "Saved in your personal space's library, but not added to this conversation. Use “Pick from the space library” to add it.";
const pdf = (name = "plan.pdf", size = 4) => new File([new Uint8Array(size)], name, { type: "application/pdf" });
const fileInput = () => screen.getByTestId("references-file-input");
const choose = (files: File[]) => fireEvent.change(fileInput(), { target: { files } });
const category = (kind: string) => within(screen.getByTestId("references-panel")).getByTestId(`references-category-${kind}`);

/** The library route saves the item; the mock answers as the server would and keeps the item for the add that follows. */
function uploadAnswers(item: SpaceItemDto) {
  return () => {
    library[item.id] = item;
    return Promise.resolve({ item });
  };
}

describe("the conversation's references panel: files and links", () => {
  it("an uploaded file is saved in the personal library and listed under Files with an address that names no note", async () => {
    const item = libraryFile("item-new", "plan.pdf");
    let finish!: () => void;
    uploadLibraryFile.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(uploadAnswers(item)()))));
    renderPage();
    await openPanel();
    const file = pdf();
    choose([file]);
    expect(await within(category("file")).findByText("Uploading plan.pdf")).toBeInTheDocument();
    expect(uploadLibraryFile).toHaveBeenCalledWith({ kind: "user" }, file, expect.any(Function), expect.any(AbortSignal));
    await act(async () => finish());
    await waitFor(() => expect(within(category("file")).queryByText("Uploading plan.pdf")).toBeNull());
    const row = (await within(category("file")).findByText("plan.pdf")).closest("li")!;
    expect(within(row).getByText("2 KB")).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Open" })).toHaveAttribute("href", "/api/space-items/item-new/file");
    expect(calls).toContainEqual({ url: "/api/ai/chat/conversations/c1/references", method: "POST", body: { targets: [{ kind: "item", itemId: "item-new" }] } });
  });

  it("a file saved in the library but refused by the conversation says so on its upload row", async () => {
    uploadLibraryFile.mockImplementation(uploadAnswers(libraryFile("item-new", "plan.pdf")));
    addAnswer = { status: 409, body: { error: { code: "chat_reference_limit", message: "full" } } };
    renderPage();
    await openPanel();
    choose([pdf()]);
    expect(await within(category("file")).findByRole("alert")).toHaveTextContent(`plan.pdf: ${NOT_ADDED_EN}`);
    expect(within(category("file")).queryByRole("link", { name: "Open" })).toBeNull();
  });

  it("in Traditional Chinese the same row reads as the Chinese sentence", async () => {
    uploadLibraryFile.mockImplementation(uploadAnswers(libraryFile("item-new", "報告.pdf")));
    addAnswer = { status: 500, body: { error: { code: "internal", message: "boom" } } };
    await i18n.changeLanguage("zh-TW");
    renderPage();
    await openPanel();
    choose([pdf("報告.pdf")]);
    expect(await within(category("file")).findByRole("alert")).toHaveTextContent(
      "報告.pdf：已存進你個人的空間資料庫，但沒有加進這條對話；可以用「從空間資料庫選取」把它加進來。",
    );
  });

  it("a file over the upload limit is stopped by the existing precheck, with no upload", async () => {
    maxUploadBytes = 5;
    renderPage();
    await openPanel();
    choose([pdf("big.pdf", 50)]);
    expect(await within(category("file")).findByRole("alert")).toHaveTextContent(/^big\.pdf: This file is .+; the limit for this type is .+\.$/);
    expect(uploadLibraryFile).not.toHaveBeenCalled();
  });

  it("a refused upload keeps its own reason and adds nothing", async () => {
    uploadLibraryFile.mockRejectedValue(new ApiFail(413, "file_too_large", "too large"));
    renderPage();
    await openPanel();
    choose([pdf()]);
    expect(await within(category("file")).findByRole("alert")).toHaveTextContent(`plan.pdf: ${i18n.t("errors.file_too_large")}`);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("files dropped on Files in the panel are uploaded", async () => {
    uploadLibraryFile.mockImplementation(uploadAnswers(libraryFile("item-new", "plan.pdf")));
    renderPage();
    await openPanel();
    fireEvent.drop(category("file"), { dataTransfer: { types: ["Files"], files: [pdf()] } });
    await waitFor(() => expect(uploadLibraryFile).toHaveBeenCalledTimes(1));
  });

  it("the phone sheet takes no dropped files", async () => {
    stubLayoutTier("phone");
    renderPage();
    fireEvent.click(toggle());
    const sheet = await screen.findByTestId("references-sheet");
    await within(sheet).findByText("Alpha");
    fireEvent.drop(within(sheet).getByTestId("references-category-file"), { dataTransfer: { types: ["Files"], files: [pdf()] } });
    await act(async () => {});
    expect(uploadLibraryFile).not.toHaveBeenCalled();
  });

  it("picking from the personal library marks what the conversation has and adds the picked item", async () => {
    library["item-a"] = libraryFile("item-a", "a.pdf");
    library["item-b"] = libraryFile("item-b", "b.pdf");
    refs = [alphaRef, refOf(library["item-a"])];
    renderPage();
    await openPanel();
    fireEvent.click(within(category("file")).getByRole("button", { name: "Pick from the space library" }));
    const dialog = await screen.findByRole("dialog", { name: "Pick files from the space library" });
    expect(calls.some((c) => c.method === "GET" && c.url.startsWith("/api/spaces/me/items?kind=file"))).toBe(true);
    expect(within((await within(dialog).findByText("a.pdf")).closest("label")!).getByText("Added")).toBeInTheDocument();
    const b = within(dialog).getByText("b.pdf").closest("label")!;
    expect(within(b).queryByText("Added")).toBeNull();
    fireEvent.click(within(b).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add (1)" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls).toContainEqual({ url: "/api/ai/chat/conversations/c1/references", method: "POST", body: { targets: [{ kind: "item", itemId: "item-b" }] } });
    expect(await within(category("file")).findByText("b.pdf")).toBeInTheDocument();
  });

  it.each([
    [404, "not_found", "Some items can no longer be read. Close this and pick again."],
    [409, "chat_reference_limit", "This conversation's references are full. Remove one before adding another."],
  ])("the library picker shows the server's %i refusal", async (status, code, sentence) => {
    library["item-a"] = libraryFile("item-a", "a.pdf");
    addAnswer = { status, body: { error: { code, message: "refused" } } };
    renderPage();
    await openPanel();
    fireEvent.click(within(category("file")).getByRole("button", { name: "Pick from the space library" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within((await within(dialog).findByText("a.pdf")).closest("label")!).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add (1)" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(sentence);
  });

  async function submitLink() {
    fireEvent.click(within(category("link")).getByRole("button", { name: "Add link" }));
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "https://example.com" } });
    fireEvent.click(within(category("link")).getByRole("button", { name: "Add" }));
  }

  it("a new link is saved in the personal library and listed under External links", async () => {
    renderPage();
    await openPanel();
    await submitLink();
    expect(await within(category("link")).findByText("Example")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("Address")).toBeNull());
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["/api/spaces/me/items/links", "/api/ai/chat/conversations/c1/references"]);
    expect(screen.queryByTestId("toast")).toBeNull();
  });

  it("a link saved but refused by the conversation says so in the form, which stays open", async () => {
    addAnswer = { status: 429, body: { error: { code: "rate_limited", message: "slow" } } };
    renderPage();
    await openPanel();
    await submitLink();
    expect(await within(category("link")).findByRole("alert")).toHaveTextContent(NOT_ADDED_EN);
    expect(screen.getByLabelText("Address")).toBeInTheDocument();
  });

  it("an address the library already has is kept, and the panel says so", async () => {
    linkAnswer = { status: 200, body: { item: libraryLink, created: false } };
    renderPage();
    await openPanel();
    await submitLink();
    expect(await screen.findByTestId("toast")).toHaveTextContent("That address is already in the library, so the existing link was kept.");
    expect(within(category("link")).getAllByText("Example")).toHaveLength(1);
  });

  it("removing a file takes it off the conversation and leaves the library alone", async () => {
    library["item-a"] = libraryFile("item-a", "a.pdf");
    refs = [alphaRef, refOf(library["item-a"])];
    renderPage();
    await openPanel();
    const row = (await within(category("file")).findByText("a.pdf")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Remove reference (does not delete)" }));
    await waitFor(() => expect(within(category("file")).queryByText("a.pdf")).toBeNull());
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["/api/ai/chat/conversations/c1/references/r-item-a"]);
  });

  it("an upload still being added when another conversation opens is added to the one it started in", async () => {
    uploadLibraryFile.mockImplementation(uploadAnswers(libraryFile("item-new", "plan.pdf")));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const answer = server(input, init);
        if (init?.method === "POST" && /\/references$/.test(String(input))) await held;
        return answer;
      }),
    );
    const { switchTo } = renderPage();
    await openPanel();
    choose([pdf()]);
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/references"))).toBe(true));
    switchTo("c2");
    await act(async () => release());
    await within(screen.getByTestId("references-panel")).findByText("Alpha");
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/references")).map((c) => c.url)).toEqual(["/api/ai/chat/conversations/c1/references"]);
  });
});

describe("a file of the conversation whose text is being read", () => {
  afterEach(() => void vi.useRealTimers());

  it("shows a spinner that goes once the polled list says the text was read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const item = libraryFile("item-a", "a.pdf");
    refs = [alphaRef, { ...refOf(item), textState: { state: "pending" } } as NoteReferenceDto];
    renderPage();
    const panel = await openPanel();
    const row = (await within(panel).findByText("a.pdf")).closest("li")!;
    expect(within(row).getByRole("button", { name: i18n.t("fileText.pending") })).toBeInTheDocument();
    refs = [alphaRef, { ...refOf(item), textState: { state: "done" } } as NoteReferenceDto];
    await act(() => vi.advanceTimersByTimeAsync(4000));
    await waitFor(() => expect(within(panel).queryByRole("button", { name: i18n.t("fileText.pending") })).toBeNull());
    expect(within(panel).getByRole("status")).toHaveTextContent("Finished reading the text in a.pdf.");
  });
});

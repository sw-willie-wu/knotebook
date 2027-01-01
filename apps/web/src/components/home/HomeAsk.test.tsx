import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import type { ChatStatusDto, NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { Toaster } from "@/components/ui/toast";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { stubLayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { createChatStore, type ChatStore } from "@/components/chat/store";
import { HomeAsk } from "./HomeAsk";
import { foundNote, group, groupsBody, searchNote } from "@/test/search-fixtures";

const uploadLibraryFile = vi.hoisted(() => vi.fn());
vi.mock("@/api/space-items", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/space-items")>()), uploadLibraryFile }));

const CID = "33333333-3333-4333-8333-333333333333";
const CONVERSATIONS = "/api/ai/chat/conversations";
const REFS = `${CONVERSATIONS}/${CID}/references`;
const LINKS = "/api/spaces/me/items/links";
const fileItem = { id: "item-file", kind: "file" as const, fileName: "a.pdf", mime: "application/pdf", size: 10, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true };
const linkItem = { id: "item-link", kind: "link" as const, url: "https://example.com/", title: null, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true };

type Call = { url: string; method: string; body: unknown };
type Answer = Response | Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (status: number, code: string) => json({ error: { code, message: code } }, status);

let calls: Call[];
let server: { maxUploadBytes?: number; config?: () => Answer; create?: () => Answer; add?: () => Answer; link?: () => Answer };

function referenceFor(itemId: string): NoteReferenceDto {
  return itemId === linkItem.id
    ? { id: "r-link", kind: "link", accessible: true, itemId, url: linkItem.url, title: null }
    : { id: "r-file", kind: "file", accessible: true, itemId, fileName: "a.pdf", mime: "application/pdf", size: 10 };
}

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown) });
      if (url === "/api/auth/config") {
        if (server.config !== undefined) return server.config();
        return server.maxUploadBytes === undefined ? fail(500, "internal") : json({ maxUploadBytes: server.maxUploadBytes, maxMediaUploadBytes: server.maxUploadBytes });
      }
      if (url === "/api/storage") return json({ quotaBytes: null, usedBytes: 0 });
      if (method === "POST" && url === CONVERSATIONS) return server.create?.() ?? json({ id: CID }, 201);
      if (method === "POST" && url === REFS) {
        if (server.add !== undefined) return server.add();
        const { targets } = JSON.parse(String(init?.body)) as { targets: { kind: "item"; itemId: string }[] };
        return json({ references: targets.map((t) => referenceFor(t.itemId)) });
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (method === "POST" && url === LINKS) return server.link?.() ?? json({ item: linkItem, created: true }, 201);
      if (method === "GET" && url.startsWith("/api/spaces/me/items?")) return json({ items: [fileItem], nextCursor: null });
      if (method === "GET" && url.startsWith("/api/search/groups?")) {
        return json(groupsBody([group("note", [foundNote(searchNote("n-beta", "Beta", { slug: "beta" }))])]));
      }
      return json({});
    }),
  );
}

function LocationProbe({ onNavigate }: { onNavigate: (go: ReturnType<typeof useNavigate>) => void }) {
  const location = useLocation();
  onNavigate(useNavigate());
  return (
    <div data-testid="location" data-state={JSON.stringify(location.state ?? null)}>
      {location.pathname}
    </div>
  );
}

const ALL_BY_DEFAULT: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };

function renderHome(status = ALL_BY_DEFAULT) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  queryClient.setQueryData(chatKeys.status("alice"), status);
  const holder: ChatHolder = createChatHolder("alice");
  let navigate!: ReturnType<typeof useNavigate>;
  const ui = (shown: boolean) => (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter initialEntries={["/"]}>
          {shown && <HomeAsk maxChars={4000} newNote={{ pending: false, create: () => {} }} />}
          <LocationProbe onNavigate={(go) => (navigate = go)} />
        </MemoryRouter>
        <Toaster />
      </ChatHolderContext.Provider>
    </QueryClientProvider>
  );
  const view = render(ui(true));
  return { queryClient, holder, navigate: (to: string) => act(() => void navigate(to)), leave: () => view.rerender(ui(false)) };
}

const field = () => screen.getByRole("textbox", { name: "Ask a question…" }) as HTMLTextAreaElement;
const pill = () => field().closest("form")!;
const plus = () => screen.getByRole("button", { name: "Add references" });
const send = () => screen.getByRole("button", { name: "Send" });
const fileInput = () => screen.getByTestId<HTMLInputElement>("composer-file-input");
const choose = (files: File[]) => fireEvent.change(fileInput(), { target: { files } });
const location = () => screen.getByTestId("location");
const posts = (url: string) => calls.filter((c) => c.method === "POST" && c.url === url);
const draftOf = (holder: ChatHolder) => (holder.store as ChatStore | null)?.getSnapshot().drafts[CID];

async function chooseItem(name: string) {
  pressTrigger(plus());
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name }));
  });
}

type PendingUpload = { name: string; progress: (loaded: number, total: number) => void; resolve: () => void; reject: (err: unknown) => void; signal: AbortSignal };

function deferredUploads(): PendingUpload[] {
  const pending: PendingUpload[] = [];
  uploadLibraryFile.mockImplementation(
    (_space: unknown, file: File, onProgress: (loaded: number, total: number) => void, signal: AbortSignal) =>
      new Promise((resolve, reject) => {
        pending.push({ name: file.name, progress: onProgress, resolve: () => resolve({ item: fileItem }), reject, signal });
      }),
  );
  return pending;
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  stubLayoutTier("docked");
  calls = [];
  server = {};
  uploadLibraryFile.mockReset();
  stubServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HomeAsk: the + menu", () => {
  it("+ sits at the start of the pill and opens its menu below it; the file input takes one file and is outside the form", async () => {
    renderHome();
    expect(pill()).toContainElement(plus());
    expect(plus().compareDocumentPosition(field()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fileInput().multiple).toBe(false);
    expect(pill()).not.toContainElement(fileInput());
    pressTrigger(plus());
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveAttribute("data-side", "bottom");
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Upload a file", "Pick from your space library", "Add a link", "Pick notes"]);
  });
});

describe("HomeAsk: references only as the default", () => {
  const LIMITED_BY_DEFAULT: ChatStatusDto = { ...ALL_BY_DEFAULT, referencesOnlyByDefault: true };
  const scope = () => screen.getByRole("button", { name: /^Looking in/ });
  const USUAL = i18n.getFixedT("en")("home.ask.description");
  const LIMITED = "The new conversation looks only in its references.";

  it("with the default off the switch starts at all notes and the description is the usual one", () => {
    renderHome();
    expect(scope()).toHaveAccessibleName("Looking in: All notes");
    expect(scope()).toBeEnabled();
    expect(within(pill()).getAllByRole("button")).toEqual([plus(), scope(), send()]);
    expect(screen.getByText(USUAL)).toBeInTheDocument();
    expect(screen.queryByText(LIMITED)).toBeNull();
  });

  it("with the default off, choosing references only counts for the conversation it starts", async () => {
    renderHome();
    fireEvent.click(scope());
    expect(screen.getByText(LIMITED)).toBeInTheDocument();
    fireEvent.change(field(), { target: { value: "What is a funnel?" } });
    fireEvent.click(send());
    await waitFor(() => expect(posts(CONVERSATIONS).map((c) => c.body)).toEqual([{ references_only: true }]));
    await waitFor(() => expect(posts("/api/ai/chat/questions")).toHaveLength(1));
  });

  it("the switch stands before Send, and the description follows it", () => {
    renderHome(LIMITED_BY_DEFAULT);
    expect(within(pill()).getAllByRole("button")).toEqual([plus(), scope(), send()]);
    expect(scope()).toHaveAccessibleName("Looking in: References only");
    expect(screen.getByText(LIMITED)).toBeInTheDocument();
    expect(screen.queryByText(USUAL)).toBeNull();
    fireEvent.click(scope());
    expect(scope()).toHaveAccessibleName("Looking in: All notes");
    expect(screen.getByText(USUAL)).toBeInTheDocument();
  });

  it.each([true, false])("Send asks at once and creates the conversation with references_only %s", async (referencesOnly) => {
    renderHome(LIMITED_BY_DEFAULT);
    if (!referencesOnly) fireEvent.click(scope());
    fireEvent.change(field(), { target: { value: "What is a funnel?" } });
    fireEvent.click(send());
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(posts(CONVERSATIONS).map((c) => c.body)).toEqual([{ references_only: referencesOnly }]);
    await waitFor(() => expect(posts("/api/ai/chat/questions").map((c) => (c.body as { question: string }).question)).toEqual(["What is a funnel?"]));
  });

  it("a default changed while a file uploads counts for the conversation it starts", async () => {
    const pending = deferredUploads();
    const { queryClient } = renderHome();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    act(() => void queryClient.setQueryData(chatKeys.status("alice"), LIMITED_BY_DEFAULT));
    await waitFor(() => expect(scope()).toHaveAccessibleName("Looking in: References only"));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(posts(CONVERSATIONS).map((c) => c.body)).toEqual([{ references_only: true }]));
  });

  it("+ passes it on, and the switch is disabled while + is", async () => {
    const pending = deferredUploads();
    renderHome(LIMITED_BY_DEFAULT);
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(plus()).toBeDisabled();
    expect(scope()).toBeDisabled();
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(posts(CONVERSATIONS).map((c) => c.body)).toEqual([{ references_only: true }]));
  });
});

describe("HomeAsk: how the new conversation writes notes", () => {
  const WRITING: ChatStatusDto = { ...ALL_BY_DEFAULT, writing: { mode: "ask", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true } };
  const mode = () => screen.getByRole("button", { name: /^Writing notes/ });

  it("the mode button is the last before Send, opens its menu downwards, and its choice goes with the question", async () => {
    renderHome(WRITING);
    expect(within(pill()).getAllByRole("button")).toEqual([plus(), screen.getByRole("button", { name: /^Looking in/ }), mode(), send()]);
    fireEvent.change(field(), { target: { value: "Q" } });
    pressTrigger(mode());
    expect(await screen.findByRole("menu")).toHaveAttribute("data-side", "bottom");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Automatic" }));
    expect(mode()).toHaveAccessibleName("Writing notes: Automatic");
    fireEvent.click(send());
    await waitFor(() => expect(posts("/api/ai/chat/questions")).toHaveLength(1));
    expect(posts(CONVERSATIONS).map((c) => c.body)).toEqual([{ references_only: false, write_mode: "auto" }]);
    expect(posts("/api/ai/chat/questions")[0]!.body).toMatchObject({ write_mode: "auto" });
  });

  it("a start from + passes it on, and the button is disabled while + is", async () => {
    const uploads = deferredUploads();
    server.maxUploadBytes = 1_000_000;
    renderHome({ ...WRITING, writing: { ...WRITING.writing!, mode: "custom" } });
    choose([new File(["x"], "a.pdf", { type: "application/pdf" })]);
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(mode()).toBeDisabled();
    await act(async () => uploads[0]!.resolve());
    await waitFor(() => expect(posts(CONVERSATIONS).map((c) => c.body)).toEqual([{ references_only: false, write_mode: "custom" }]));
  });

  it("no button when the server can't write notes", () => {
    renderHome();
    expect(screen.queryByRole("button", { name: /^Writing notes/ })).toBeNull();
  });
});

describe("HomeAsk: uploading a file from +", () => {
  it("while the file is sent it is a chip in the pill with its progress, the box says what happens next, and nothing else can start", async () => {
    const pending = deferredUploads();
    renderHome();
    fireEvent.change(field(), { target: { value: "What is in it?" } });
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(within(pill()).getByRole("progressbar", { name: "a.pdf" })).toHaveAttribute("aria-valuenow", "0");
    act(() => pending[0]!.progress(5, 10));
    expect(within(pill()).getByText("50%")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("A new conversation opens when the upload finishes. What you typed stays.");
    expect(plus()).toBeDisabled();
    expect(send()).toBeDisabled();
    expect(field()).not.toHaveAttribute("readonly");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => {});
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    await act(async () => pending[0]!.reject(new DOMException("x", "AbortError")));
  });

  it("only one file is taken even if several arrive", async () => {
    const pending = deferredUploads();
    renderHome();
    choose([new File(["a"], "a.pdf"), new File(["b"], "b.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.name).toBe("a.pdf");
    expect(screen.queryByText("b.pdf")).toBeNull();
    await act(async () => pending[0]!.reject(new Error("x")));
    expect(uploadLibraryFile).toHaveBeenCalledTimes(1);
  });

  it("once saved, it creates the conversation, adds the file, keeps the text as the unsent draft, and opens it with the references panel", async () => {
    const pending = deferredUploads();
    const { holder } = renderHome();
    fireEvent.change(field(), { target: { value: "What is" } });
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    // Typed while the file is being sent: the draft is what the box holds when the conversation is created.
    fireEvent.change(field(), { target: { value: "What is in it?" } });
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(location()).toHaveAttribute("data-state", JSON.stringify({ openReferences: true }));
    expect(posts(CONVERSATIONS)).toEqual([{ url: CONVERSATIONS, method: "POST", body: { references_only: false } }]);
    expect(posts(REFS)).toEqual([{ url: REFS, method: "POST", body: { targets: [{ kind: "item", itemId: fileItem.id }] } }]);
    expect(draftOf(holder)).toBe("What is in it?");
    expect((holder.store as ChatStore).getSnapshot().runningIds).toEqual([]);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([CONVERSATIONS, REFS]);
    expect(field()).toHaveValue("");
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("on a phone the conversation opens without the references panel", async () => {
    stubLayoutTier("phone");
    const pending = deferredUploads();
    renderHome();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(location()).toHaveAttribute("data-state", "null");
  });

  it("between the saved file and the open conversation the box says a conversation is starting and can't be edited", async () => {
    const pending = deferredUploads();
    let created!: () => void;
    server.create = () => new Promise((resolve) => (created = () => resolve(json({ id: CID }, 201))));
    renderHome();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(posts(CONVERSATIONS)).toHaveLength(1));
    expect(screen.getByRole("status")).toHaveTextContent("Starting a new conversation…");
    expect(field()).toHaveAttribute("readonly");
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(plus()).toBeDisabled();
    await act(async () => created());
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
  });

  it("a file the precheck refuses is never sent: the line under the box says why, the text stays and + works again", async () => {
    server.maxUploadBytes = 1;
    renderHome();
    fireEvent.change(field(), { target: { value: "What is in it?" } });
    // The upload disables the + that had the focus, and a browser then drops the focus to the page.
    field().blur();
    choose([new File(["too big"], "big.pdf")]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^big\.pdf: .+/);
    expect(uploadLibraryFile).not.toHaveBeenCalled();
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    expect(field()).toHaveValue("What is in it?");
    expect(plus()).toBeEnabled();
    expect(plus()).toHaveFocus();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("a type the site doesn't take is refused before sending", async () => {
    renderHome();
    choose([new File(["x"], "tool.exe")]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`tool.exe: ${i18n.t("uploadPrecheck.unsupported")}`);
    expect(uploadLibraryFile).not.toHaveBeenCalled();
  });

  it("an upload the server refuses says why, and no conversation is made", async () => {
    const pending = deferredUploads();
    renderHome();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.reject(new ApiFail(500, "internal", "x")));
    expect(await screen.findByRole("alert")).toHaveTextContent(`a.pdf: ${i18n.t("errors.internal")}`);
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    expect(plus()).toBeEnabled();
  });

  it("cancelling the chip stops the upload: nothing is made, no line, the text stays, and the focus goes back to +", async () => {
    const pending = deferredUploads();
    renderHome();
    fireEvent.change(field(), { target: { value: "What is in it?" } });
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel uploading a.pdf" }));
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(screen.queryByText("a.pdf")).toBeNull();
    await act(async () => pending[0]!.reject(new DOMException("x", "AbortError")));
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(field()).toHaveValue("What is in it?");
    expect(plus()).toBeEnabled();
    expect(plus()).toHaveFocus();
  });

  it("cancelled while the size check still runs, nothing is sent", async () => {
    let checked!: () => void;
    server.config = () => new Promise((resolve) => (checked = () => resolve(json({ maxUploadBytes: 100, maxMediaUploadBytes: 100 }))));
    renderHome();
    choose([new File(["a"], "a.pdf")]);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel uploading a.pdf" }));
    await act(async () => checked());
    expect(uploadLibraryFile).not.toHaveBeenCalled();
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(plus()).toBeEnabled();
  });

  it("cancelled just as it finished, the file is saved but no conversation is made", async () => {
    const pending = deferredUploads();
    renderHome();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel uploading a.pdf" }));
    await act(async () => pending[0]!.resolve());
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    expect(location()).toHaveTextContent(/^\/$/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaving the home page stops the upload, and no conversation is made", async () => {
    const pending = deferredUploads();
    const { leave } = renderHome();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    leave();
    expect(pending[0]!.signal.aborted).toBe(true);
    await act(async () => pending[0]!.resolve());
    expect(posts(CONVERSATIONS)).toHaveLength(0);
  });

  it("saved but the conversation can't be created: the line says the file is in the library, and the text stays", async () => {
    const pending = deferredUploads();
    server.create = () => fail(409, "conversation_limit");
    renderHome();
    fireEvent.change(field(), { target: { value: "What is in it?" } });
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.resolve());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("errors.chat_saved_not_started"));
    expect(alert).toHaveTextContent(i18n.t("errors.conversation_limit"));
    expect(field()).toHaveValue("What is in it?");
    expect(field()).not.toHaveAttribute("readonly");
    expect(location()).toHaveTextContent(/^\/$/);
    expect(posts(REFS)).toHaveLength(0);
    expect(plus()).toBeEnabled();
  });

  it("created but the file couldn't be added: the conversation opens anyway and a notice says so", async () => {
    const pending = deferredUploads();
    server.add = () => fail(409, "chat_reference_limit");
    const { holder } = renderHome();
    fireEvent.change(field(), { target: { value: "What is in it?" } });
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(await screen.findByText(i18n.t("errors.chat_reference_not_added"))).toBeInTheDocument();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(draftOf(holder)).toBe("What is in it?");
  });

  it("in Traditional Chinese the hint and the failure line read as written", async () => {
    await i18n.changeLanguage("zh-TW");
    const pending = deferredUploads();
    renderHome();
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(screen.getByRole("status")).toHaveTextContent("上傳完成後會開始一條新對話，你打的字會留著。");
    await act(async () => pending[0]!.reject(new ApiFail(500, "internal", "x")));
    expect(await screen.findByRole("alert")).toHaveTextContent(`a.pdf：${i18n.t("errors.internal")}`);
  });
});

describe("HomeAsk: picking from + starts the conversation with the picks", () => {
  it("files from the space library: one conversation with them, the text as its draft, opened with the references panel", async () => {
    const { holder } = renderHome();
    fireEvent.change(field(), { target: { value: "Compare them" } });
    await chooseItem("Pick from your space library");
    fireEvent.click(await screen.findByRole("checkbox", { name: /a\.pdf/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add (1)" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(location()).toHaveAttribute("data-state", JSON.stringify({ openReferences: true }));
    expect(posts(CONVERSATIONS)).toEqual([{ url: CONVERSATIONS, method: "POST", body: { references_only: false } }]);
    expect(posts(REFS)).toEqual([{ url: REFS, method: "POST", body: { targets: [{ kind: "item", itemId: fileItem.id }] } }]);
    expect(draftOf(holder)).toBe("Compare them");
    expect(field()).toHaveValue("");
  });

  it("a pick that can't be added removes the new conversation and says why in the picker, which stays open", async () => {
    server.add = () => fail(409, "chat_reference_limit");
    renderHome();
    fireEvent.change(field(), { target: { value: "Compare them" } });
    await chooseItem("Pick from your space library");
    fireEvent.click(await screen.findByRole("checkbox", { name: /a\.pdf/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add (1)" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(i18n.t("errors.chat_reference_limit"));
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([`${CONVERSATIONS}/${CID}`]);
    expect(location()).toHaveTextContent(/^\/$/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(field()).toHaveValue("Compare them");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("one note: created with that note in a single request, then opened", async () => {
    const { holder } = renderHome();
    fireEvent.change(field(), { target: { value: "Summarize it" } });
    await chooseItem("Pick notes");
    fireEvent.change(await screen.findByRole("searchbox", { name: "Search" }), { target: { value: "beta" } });
    fireEvent.click(await screen.findByRole("checkbox", { name: /Beta/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add (1)" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(posts(CONVERSATIONS)).toEqual([{ url: CONVERSATIONS, method: "POST", body: { note_id: "n-beta", references_only: false } }]);
    expect(posts(REFS)).toHaveLength(0);
    expect(draftOf(holder)).toBe("Summarize it");
  });
});

describe("HomeAsk: adding a link from +", () => {
  it("saves the link, starts the conversation with it and the text as its draft, and opens it", async () => {
    const { holder } = renderHome();
    fireEvent.change(field(), { target: { value: "Read this" } });
    await chooseItem("Add a link");
    fireEvent.change(await screen.findByRole("textbox", { name: "Address" }), { target: { value: "https://example.com/" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(location()).toHaveAttribute("data-state", JSON.stringify({ openReferences: true }));
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([LINKS, CONVERSATIONS, REFS]);
    expect(posts(REFS)[0]!.body).toEqual({ targets: [{ kind: "item", itemId: linkItem.id }] });
    expect(draftOf(holder)).toBe("Read this");
  });

  it("saved but the conversation can't be created: the form says the link is in the library, and sending it again reuses the link", async () => {
    let refuse = true;
    server.create = () => (refuse ? fail(409, "conversation_limit") : json({ id: CID }, 201));
    server.link = () => json({ item: linkItem, created: !refuse }, refuse ? 201 : 200);
    renderHome();
    fireEvent.change(field(), { target: { value: "Read this" } });
    await chooseItem("Add a link");
    fireEvent.change(await screen.findByRole("textbox", { name: "Address" }), { target: { value: "https://example.com/" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(i18n.t("errors.chat_saved_not_started"));
    expect(within(dialog).getByRole("alert")).toHaveTextContent(i18n.t("errors.conversation_limit"));
    expect(location()).toHaveTextContent(/^\/$/);
    expect(screen.getByRole("textbox", { name: "Ask a question…", hidden: true })).toHaveValue("Read this");
    refuse = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(posts(LINKS)).toHaveLength(2);
    expect(posts(CONVERSATIONS)).toHaveLength(2);
  });
});

describe("HomeAsk: leaving while it starts", () => {
  it("a conversation that finishes being made after the person left home keeps the draft and isn't opened", async () => {
    const pending = deferredUploads();
    let created!: () => void;
    server.create = () => new Promise((resolve) => (created = () => resolve(json({ id: CID }, 201))));
    const { holder, navigate } = renderHome();
    fireEvent.change(field(), { target: { value: "What is in it?" } });
    choose([new File(["a"], "a.pdf")]);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]!.resolve());
    await waitFor(() => expect(posts(CONVERSATIONS)).toHaveLength(1));
    navigate("/notes/elsewhere");
    await act(async () => created());
    await waitFor(() => expect(draftOf(holder)).toBe("What is in it?"));
    expect(location()).toHaveTextContent("/notes/elsewhere");
  });
});

describe("HomeAsk: Send at the answering limit (#738)", () => {
  it("names the conversations still being answered, as a conversation's input does; nothing is created and the text stays", async () => {
    const { holder, queryClient } = renderHome();
    const store = createChatStore({ userId: "alice", queryClient, stream: () => new Promise(() => undefined) });
    holder.store = store;
    holder.abortRunning = () => store.abortRunning();
    queryClient.setQueryData(chatKeys.status("alice"), { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 2 });
    queryClient.setQueryData(chatKeys.conversation("alice", "44444444-4444-4444-8444-444444444444"), { id: "44444444-4444-4444-8444-444444444444", title: "Trip plan" });
    act(() => {
      store.ask("44444444-4444-4444-8444-444444444444", "elsewhere");
      store.ask("55555555-5555-4555-8555-555555555555", "what about rent");
    });
    fireEvent.change(field(), { target: { value: "Who signed it off?" } });
    fireEvent.click(send());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "\u2039\u2068Trip plan\u2069\u203A and \u2039\u2068what about rent\u2069\u203A are still being answered. Wait for one to finish, or stop one there.",
    );
    expect(field()).toHaveValue("Who signed it off?");
    expect(posts(CONVERSATIONS)).toHaveLength(0);
    expect(location()).toHaveTextContent(/^\/$/);
  });
});

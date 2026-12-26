import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import { SEARCH_LIMIT_MAX, type NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import type { ReferencesOwner } from "@/components/references/owner";
import { ReferencesContent } from "@/components/references/ReferencesContent";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { NOOP_REFERENCES, ReferencesProvider } from "@/lib/references-context";
import { useChatReferencesOwner } from "./use-chat-references-owner";

const uploadLibraryFile = vi.hoisted(() => vi.fn());
vi.mock("@/api/space-items", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/space-items")>()), uploadLibraryFile }));

const USER = "u1";
const CID = "c1";
const LIST_URL = `/api/ai/chat/conversations/${CID}/references`;

const alphaRef: NoteReferenceDto = { id: "r-alpha", kind: "note", accessible: true, noteId: "n-alpha", title: "Alpha", path: "/n/alice/alpha" };
const hit = (id: string, title: string, slug: string) => ({ note: { id, title, slug, ownerHandle: "alice", groupId: null }, matchedOn: "title", matches: [] });

type FetchCall = { url: string; method: string; body: unknown };
type Answer = { status: number; body: unknown };

const LINKS_URL = "/api/spaces/me/items/links";
const fileItem = { id: "item-file", kind: "file" as const, fileName: "plan.pdf", mime: "application/pdf", size: 10, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true };
const linkItem = { id: "item-link", kind: "link" as const, url: "https://example.com/", title: "Example", createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true };

let refs: NoteReferenceDto[];
let calls: FetchCall[];
let addSignals: (AbortSignal | null | undefined)[];
let addAnswer: Answer | null;
let linkAnswer: Answer;

function itemRef(itemId: string): NoteReferenceDto {
  if (itemId === fileItem.id) return { id: `r-${itemId}`, kind: "file", accessible: true, itemId, fileName: fileItem.fileName, mime: fileItem.mime, size: fileItem.size };
  return { id: `r-${itemId}`, kind: "link", accessible: true, itemId, url: linkItem.url, title: linkItem.title };
}

const json = (body: unknown, status = 200) =>
  status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ url, method, body });
      if (url === LIST_URL && method === "GET") return Promise.resolve(json({ references: refs }));
      if (url === LIST_URL && method === "POST") {
        addSignals.push(init?.signal);
        if (addAnswer !== null) return Promise.resolve(json(addAnswer.body, addAnswer.status));
        const { targets } = body as { targets: ({ kind: "note"; noteId: string } | { kind: "item"; itemId: string })[] };
        const added = targets.map((t): NoteReferenceDto =>
          t.kind === "item" ? itemRef(t.itemId) : { id: `r-${t.noteId}`, kind: "note", accessible: true, noteId: t.noteId, title: "Beta", path: "/n/alice/beta" },
        );
        refs = [...refs, ...added.filter((a) => !refs.some((r) => r.id === a.id))];
        return Promise.resolve(json({ references: refs }));
      }
      if (url === LINKS_URL && method === "POST") return Promise.resolve(json(linkAnswer.body, linkAnswer.status));
      if (url.startsWith(`${LIST_URL}/`) && method === "DELETE") {
        refs = refs.filter((r) => `${LIST_URL}/${r.id}` !== url);
        return Promise.resolve(json(null, 204));
      }
      if (url.startsWith("/api/search?")) return Promise.resolve(json({ hits: [hit("n-alpha", "Alpha", "alpha"), hit("n-beta", "Beta", "beta")], nextCursor: null }));
      return Promise.resolve(json({ error: { code: "not_found", message: "Not found" } }, 404));
    }),
  );
}

const panelContext = { ...NOOP_REFERENCES, enabled: true, mode: "panel" as const, panelOpen: true };

function renderOwner() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const latest: { owner: ReferencesOwner | null } = { owner: null };
  function Harness() {
    const owner = useChatReferencesOwner(CID);
    latest.owner = owner;
    return <ReferencesContent owner={owner} />;
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChatHolderContext.Provider value={createChatHolder(USER)}>
          <ReferencesProvider value={panelContext}>
            <Harness />
          </ReferencesProvider>
        </ChatHolderContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, owner: () => latest.owner! };
}

const searchCalls = () => calls.filter((c) => c.url.startsWith("/api/search"));

async function openPicker() {
  fireEvent.click(await screen.findByRole("button", { name: i18n.t("chat.references.pickNotes") }));
  return screen.findByRole("dialog");
}

beforeEach(async () => {
  refs = [alphaRef];
  calls = [];
  addSignals = [];
  addAnswer = null;
  linkAnswer = { status: 201, body: { item: linkItem, created: true } };
  uploadLibraryFile.mockReset();
  uploadLibraryFile.mockResolvedValue({ item: fileItem });
  stubServer();
  await i18n.changeLanguage("en");
  await import("@/i18n/references-strings");
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useChatReferencesOwner", () => {
  it("lists the conversation's references from its own route, editable by the person", async () => {
    const { owner } = renderOwner();
    expect(await screen.findByText("Alpha")).toBeInTheDocument();
    expect(calls).toContainEqual({ url: LIST_URL, method: "GET", body: undefined });
    expect(owner().list.data).toEqual({ references: [alphaRef], canEdit: true, isLibraryMember: true });
    expect(owner().kinds).toEqual(["note", "file", "link"]);
    expect(owner().space).toEqual({ kind: "user" });
    expect(owner().pendingFor).toBeNull();
  });

  it("files and links each carry a line saying where they are saved and what the AI provider receives", async () => {
    const { owner } = renderOwner();
    await screen.findByText("Alpha");
    expect(owner().categoryNotes).toEqual({
      file: "Files you upload here are saved in your personal space's library. With each question, the AI provider receives each file's name, type and size, and the text extracted from any file chat reads.",
      link: "Chat doesn't open links; it only knows their address and title. The AI provider receives these addresses and titles with each question. Links you add here are saved in your personal space's library.",
    });
  });

  it("the note picker sends no search while its box is empty, then searches titles and bodies", async () => {
    renderOwner();
    const dialog = await openPicker();
    // Past the picker's debounce: an empty box must still send nothing.
    await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
    expect(searchCalls()).toHaveLength(0);
    expect(within(dialog).queryByText(i18n.t("references.picker.empty"))).toBeNull();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "be" } });
    await within(dialog).findByText("Beta");
    expect(searchCalls()).toHaveLength(1);
    const params = new URL(searchCalls()[0]!.url, "http://localhost").searchParams;
    expect(params.get("q")).toBe("be");
    expect(params.get("match")).toBe("all");
    expect(params.get("limit")).toBe(String(SEARCH_LIMIT_MAX));
  });

  it("a note already in the conversation is marked as added in the picker", async () => {
    renderOwner();
    await screen.findByText("Alpha");
    const dialog = await openPicker();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "a" } });
    const alphaRow = (await within(dialog).findByText("Alpha")).closest("label")!;
    expect(within(alphaRow).getByText("Added")).toBeInTheDocument();
    const betaRow = within(dialog).getByText("Beta").closest("label")!;
    expect(within(betaRow).queryByText("Added")).toBeNull();
    expect(within(betaRow).getByText("/n/alice/beta")).toBeInTheDocument();
  });

  it("adding sends the picked notes as targets and the list shows them", async () => {
    renderOwner();
    await screen.findByText("Alpha");
    const dialog = await openPicker();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "be" } });
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Beta/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add (1)" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls).toContainEqual({ url: LIST_URL, method: "POST", body: { targets: [{ kind: "note", noteId: "n-beta" }] } });
    expect(await screen.findByText("Beta")).toBeInTheDocument();
  });

  it("removing sends DELETE for that reference and the row goes", async () => {
    renderOwner();
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Remove reference (does not delete)" }));
    await waitFor(() => expect(screen.queryByText("Alpha")).toBeNull());
    expect(calls).toContainEqual({ url: `${LIST_URL}/r-alpha`, method: "DELETE", body: undefined });
  });

  it("keys carry the user and the conversation, and the search keys sit under the list key", async () => {
    const { client, owner } = renderOwner();
    await screen.findByText("Alpha");
    expect(owner().noteCandidates.queryKey("be")).toEqual(chatKeys.noteSearch(USER, CID, "be"));
    expect(client.getQueryData(chatKeys.references(USER, CID))).toEqual([alphaRef]);
    const dialog = await openPicker();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "be" } });
    await within(dialog).findByText("Beta");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(client.getQueryState(chatKeys.noteSearch(USER, CID, "be"))?.isInvalidated).toBe(false);
    await act(() => client.invalidateQueries({ queryKey: chatKeys.references(USER, CID) }));
    expect(client.getQueryState(chatKeys.noteSearch(USER, CID, "be"))?.isInvalidated).toBe(true);
  });

  it("a full page of search hits shows the hint, and the hint's number is the number of rows shown", async () => {
    const many = Array.from({ length: SEARCH_LIMIT_MAX }, (_, i) => hit(`n-${i}`, `Note ${i}`, `note-${i}`));
    const base = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).startsWith("/api/search?") ? Promise.resolve(json({ hits: many, nextCursor: null })) : base(input, init),
      ),
    );
    renderOwner();
    await screen.findByText("Alpha");
    const dialog = await openPicker();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "note" } });
    await within(dialog).findByText("Note 0");
    const shown = within(dialog).getAllByRole("checkbox").length;
    expect(shown).toBe(SEARCH_LIMIT_MAX);
    expect(within(dialog).getByText(i18n.t("references.picker.searchHint"))).toHaveTextContent(String(shown));
  });

  it("a note row's link carries the conversation to the note", async () => {
    const { owner } = renderOwner();
    await screen.findByText("Alpha");
    expect(owner().noteLinkState).toEqual({ openChat: CID });
  });

  it("a file address carries no note", () => {
    const { owner } = renderOwner();
    expect(owner().fileHref("item-1")).toBe("/api/space-items/item-1/file");
  });
});

const postCalls = () => calls.filter((c) => c.url === LIST_URL && c.method === "POST");
const pdf = () => new File(["%PDF"], "plan.pdf", { type: "application/pdf" });

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );
}

describe("useChatReferencesOwner: uploading a file", () => {
  it("saves the file in the personal library, then adds that item to the conversation and caches the returned list", async () => {
    const { client, owner } = renderOwner();
    await screen.findByText("Alpha");
    const file = pdf();
    const onProgress = vi.fn();
    const ctl = new AbortController();
    await act(() => owner().upload.send(file, onProgress, ctl.signal));
    expect(uploadLibraryFile).toHaveBeenCalledTimes(1);
    expect(uploadLibraryFile).toHaveBeenCalledWith({ kind: "user" }, file, onProgress, ctl.signal);
    expect(postCalls()).toEqual([expect.objectContaining({ body: { targets: [{ kind: "item", itemId: fileItem.id }] } })]);
    expect(client.getQueryData(chatKeys.references(USER, CID))).toEqual([alphaRef, itemRef(fileItem.id)]);
  });

  it("after an upload the conversation's list and every library list are refetched", async () => {
    const { client, owner } = renderOwner();
    await screen.findByText("Alpha");
    const libraryKey = ["space-items", "me", "file", "", null, "created"];
    client.setQueryData(libraryKey, { pages: [], pageParams: [] });
    act(() => owner().upload.onUploaded());
    expect(client.getQueryState(libraryKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(chatKeys.references(USER, CID))?.isInvalidated).toBe(true);
  });

  it.each([
    [409, "chat_reference_limit"],
    [500, "internal"],
  ])("a %i when adding to the conversation is told as saved but not added, keeping the status", async (status, code) => {
    addAnswer = { status, body: { error: { code, message: "refused" } } };
    const { owner } = renderOwner();
    await screen.findByText("Alpha");
    const err = await rejection(owner().upload.send(pdf(), () => {}, new AbortController().signal));
    expect(err).toBeInstanceOf(ApiFail);
    expect(err).toMatchObject({ status, code: "chat_reference_not_added" });
    expect(uploadLibraryFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["file_too_large", 413],
    ["storage_quota_exceeded", 413],
  ])("a refused upload (%s) is passed on as it came and nothing is added to the conversation", async (code, status) => {
    const refused = new ApiFail(status, code, "refused");
    uploadLibraryFile.mockRejectedValue(refused);
    const { owner } = renderOwner();
    await screen.findByText("Alpha");
    expect(await rejection(owner().upload.send(pdf(), () => {}, new AbortController().signal))).toBe(refused);
    expect(postCalls()).toHaveLength(0);
  });

  it("cancelling once the file is saved still adds it to the conversation, with a request the cancel can't stop", async () => {
    let finish!: (value: { item: typeof fileItem }) => void;
    uploadLibraryFile.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { owner } = renderOwner();
    await screen.findByText("Alpha");
    const ctl = new AbortController();
    const sent = owner().upload.send(pdf(), () => {}, ctl.signal);
    ctl.abort();
    finish({ item: fileItem });
    await act(() => sent);
    expect(postCalls()).toHaveLength(1);
    expect(addSignals).toHaveLength(1);
    expect(addSignals[0]).not.toBe(ctl.signal);
  });
});

describe("useChatReferencesOwner: adding a link", () => {
  function renderLink() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const latest: { link: ReturnType<ReferencesOwner["useAddLink"]> | null } = { link: null };
    function Harness() {
      latest.link = useChatReferencesOwner(CID).useAddLink();
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <ChatHolderContext.Provider value={createChatHolder(USER)}>
          <Harness />
        </ChatHolderContext.Provider>
      </QueryClientProvider>,
    );
    const add = (body: { url: string; title: string | null }) =>
      act(
        () =>
          new Promise<unknown>((resolve) => {
            latest.link!.mutate(body, { onSuccess: (result) => resolve({ ok: result }), onError: (err) => resolve({ err }) });
          }),
      );
    return { client, add };
  }

  it("saves the link in the personal library, then adds that item to the conversation", async () => {
    const { client, add } = renderLink();
    const outcome = await add({ url: "https://example.com/", title: "Example" });
    const writes = calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url)).toEqual([LINKS_URL, LIST_URL]);
    expect(writes[0]!.body).toEqual({ url: "https://example.com/", title: "Example" });
    expect(writes[1]!.body).toEqual({ targets: [{ kind: "item", itemId: linkItem.id }] });
    expect(outcome).toEqual({ ok: { reference: itemRef(linkItem.id), created: true, alreadyReferenced: false } });
    expect(client.getQueryData(chatKeys.references(USER, CID))).toEqual([alphaRef, itemRef(linkItem.id)]);
  });

  it("an address the library already has reports created as false, and one already in the conversation is not called already referenced", async () => {
    refs = [alphaRef, itemRef(linkItem.id)];
    linkAnswer = { status: 200, body: { item: linkItem, created: false } };
    const { add } = renderLink();
    expect(await add({ url: "https://example.com/", title: null })).toEqual({ ok: { reference: itemRef(linkItem.id), created: false, alreadyReferenced: false } });
  });

  it("a refusal when adding to the conversation is told as saved but not added", async () => {
    addAnswer = { status: 429, body: { error: { code: "rate_limited", message: "slow down" } } };
    const { add } = renderLink();
    const outcome = (await add({ url: "https://example.com/", title: null })) as { err: unknown };
    expect(outcome.err).toBeInstanceOf(ApiFail);
    expect(outcome.err).toMatchObject({ status: 429, code: "chat_reference_not_added" });
  });

  it("a refused address is passed on as it came and nothing is added to the conversation", async () => {
    linkAnswer = { status: 400, body: { error: { code: "invalid_url", message: "bad" } } };
    const { add } = renderLink();
    const outcome = (await add({ url: "https://example.com/", title: null })) as { err: unknown };
    expect(outcome.err).toMatchObject({ status: 400, code: "invalid_url" });
    expect(postCalls()).toHaveLength(0);
  });

  it("after a new link every library list is refetched", async () => {
    const { client, add } = renderLink();
    const libraryKey = ["space-items", "me", "link", "", null, "created"];
    client.setQueryData(libraryKey, { pages: [], pageParams: [] });
    await add({ url: "https://example.com/", title: null });
    expect(client.getQueryState(libraryKey)?.isInvalidated).toBe(true);
  });
});

describe("useChatReferencesOwner: rows rendered by the shared category", () => {
  it("a note row opens its note with the conversation as navigation state; file and link rows are plain addresses", async () => {
    refs = [alphaRef, itemRef(fileItem.id), itemRef(linkItem.id)];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const seen: { state: unknown; path: string } = { state: undefined, path: "" };
    function Probe() {
      const location = useLocation();
      seen.state = location.state;
      seen.path = location.pathname;
      return null;
    }
    function Harness() {
      return <ReferencesContent owner={useChatReferencesOwner(CID)} />;
    }
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/chat/${CID}`]}>
          <ChatHolderContext.Provider value={createChatHolder(USER)}>
            <ReferencesProvider value={panelContext}>
              <Harness />
              <Probe />
            </ReferencesProvider>
          </ChatHolderContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const fileRow = (await screen.findByText(fileItem.fileName)).closest("li")!;
    const linkRow = (await screen.findByText(linkItem.title)).closest("li")!;
    for (const a of within(fileRow).getAllByRole("link")) expect(a.getAttribute("href")).toBe("/api/space-items/item-file/file");
    for (const a of within(linkRow).getAllByRole("link")) expect(a.getAttribute("href")).toBe(linkItem.url);
    const noteRow = (await screen.findByText("Alpha")).closest("li")!;
    fireEvent.click(within(noteRow).getByRole("link", { name: i18n.t("references.open") }));
    await waitFor(() => expect(seen.path).toBe("/n/alice/alpha"));
    expect(seen.state).toEqual({ openChat: CID });
  });
});

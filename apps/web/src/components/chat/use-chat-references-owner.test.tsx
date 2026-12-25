import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { SEARCH_LIMIT_MAX, type NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import type { ReferencesOwner } from "@/components/references/owner";
import { ReferencesContent } from "@/components/references/ReferencesContent";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { NOOP_REFERENCES, ReferencesProvider } from "@/lib/references-context";
import { useChatReferencesOwner } from "./use-chat-references-owner";

const USER = "u1";
const CID = "c1";
const LIST_URL = `/api/ai/chat/conversations/${CID}/references`;

const alphaRef: NoteReferenceDto = { id: "r-alpha", kind: "note", accessible: true, noteId: "n-alpha", title: "Alpha", path: "/n/alice/alpha" };
const hit = (id: string, title: string, slug: string) => ({ note: { id, title, slug, ownerHandle: "alice", groupId: null }, matchedOn: "title", matches: [] });

type FetchCall = { url: string; method: string; body: unknown };

let refs: NoteReferenceDto[];
let calls: FetchCall[];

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
        const { targets } = body as { targets: { noteId: string }[] };
        refs = [...refs, ...targets.map((t): NoteReferenceDto => ({ id: `r-${t.noteId}`, kind: "note", accessible: true, noteId: t.noteId, title: "Beta", path: "/n/alice/beta" }))];
        return Promise.resolve(json({ references: refs }));
      }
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
    expect(owner().kinds).toEqual(["note"]);
    expect(owner().space).toBeNull();
    expect(owner().pendingFor).toBeNull();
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

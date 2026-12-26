import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { setPendingFileTarget, takePendingFileTarget } from "@/components/file-preview/pending-target";
import { NOOP_REFERENCES, ReferencesProvider } from "@/lib/references-context";
import { __resetCollapseStateForTests, isCategoryCollapsed, setCategoryCollapsed } from "./collapse-state";
import type { ReferencesOwner } from "./owner";
import { ReferencesContent } from "./ReferencesContent";

const noteRef: NoteReferenceDto = { id: "r-note", kind: "note", accessible: true, noteId: "n-alpha", title: "Alpha", path: "/@alice/alpha" };
const fileRef: NoteReferenceDto = { id: "r-file", kind: "file", accessible: true, itemId: "item-1", fileName: "plan.pdf", mime: "application/pdf", size: 10 };

function fakeOwner(over: Partial<ReferencesOwner> = {}): ReferencesOwner {
  return {
    key: "c1",
    kinds: ["note"],
    space: null,
    list: { data: { references: [noteRef], canEdit: true, isLibraryMember: true }, isError: false },
    remove: { mutate: vi.fn(), isPending: false },
    useAdd: () => ({ mutate: vi.fn(), isPending: false }),
    useAddLink: () => ({ mutate: vi.fn(), isPending: false }),
    upload: { send: vi.fn(() => Promise.resolve()), onUploaded: vi.fn(), precheckCtx: () => Promise.resolve({ roomBytes: null }) },
    noteCandidates: { queryKey: (q) => ["fake-candidates", "c1", q], fetch: vi.fn(() => Promise.resolve([])), limit: 50, needsQuery: true },
    fileHref: (itemId) => `/fake-files/${itemId}`,
    pendingFor: null,
    ...over,
  };
}

// A provider with no note, open as a panel: the content must not need one.
const panelContext = { ...NOOP_REFERENCES, enabled: true, mode: "panel" as const, panelOpen: true };

function renderContent(owner: ReferencesOwner, context: Partial<typeof panelContext> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (o: ReferencesOwner) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReferencesProvider value={{ ...panelContext, ...context }}>
          <ReferencesContent owner={o} />
        </ReferencesProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const utils = render(view(owner));
  return { client, rerenderWith: (o: ReferencesOwner) => utils.rerender(view(o)) };
}

const fetchSpy = vi.fn(() => Promise.reject(new Error("no network in this test")));
beforeEach(async () => {
  window.localStorage.clear();
  __resetCollapseStateForTests();
  vi.stubGlobal("fetch", fetchSpy);
  await i18n.changeLanguage("en");
  await import("@/i18n/references-strings");
});
afterEach(() => {
  setPendingFileTarget(null);
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockClear();
  vi.unstubAllGlobals();
});

describe("ReferencesContent with a non-note owner", () => {
  it("an owner with no pending target id inside a note's provider leaves that note's library file target alone", async () => {
    setCategoryCollapsed("file", true);
    const waiting = { noteId: "n-host", file: { item: "item-1" }, kind: "page" as const, number: 2 };
    setPendingFileTarget(waiting);
    renderContent(
      fakeOwner({
        kinds: ["note", "file", "link"],
        pendingFor: null,
        list: { data: { references: [noteRef, fileRef], canEdit: true, isLibraryMember: true }, isError: false },
        fileHref: (itemId) => `/api/space-items/${itemId}/file?note=n-host`,
      }),
      { noteId: "n-host" },
    );
    await act(async () => {});
    expect(isCategoryCollapsed("file")).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(takePendingFileTarget("n-host", "item")).toEqual(waiting);
  });

  it("an owner with no pending target id does not leave the change log for that note's library file target", () => {
    const showList = vi.fn();
    const waiting = { noteId: "n-host", file: { item: "item-1" }, kind: "page" as const, number: 2 };
    setPendingFileTarget(waiting);
    renderContent(
      fakeOwner({
        kinds: ["note", "file", "link"],
        pendingFor: null,
        list: { data: { references: [noteRef, fileRef], canEdit: true, isLibraryMember: true }, isError: false },
        fileHref: (itemId) => `/api/space-items/${itemId}/file?note=n-host`,
      }),
      { noteId: "n-host", view: "log", showList },
    );
    act(() => setPendingFileTarget({ ...waiting, number: 3 }));
    expect(showList).not.toHaveBeenCalled();
    expect(takePendingFileTarget("n-host", "item")).toMatchObject({ number: 3 });
  });

  it("draws only the kinds the owner lists", () => {
    renderContent(fakeOwner());
    expect(screen.getAllByTestId(/^references-category-/).map((s) => s.getAttribute("data-testid"))).toEqual(["references-category-note"]);
    expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add link" })).toBeNull();
  });

  it("a file row opens the owner's file address", () => {
    renderContent(fakeOwner({
      kinds: ["note", "file", "link"],
      list: { data: { references: [noteRef, fileRef], canEdit: true, isLibraryMember: true }, isError: false },
    }));
    const fileRow = screen.getByText("plan.pdf").closest("li")!;
    expect(within(fileRow).getByRole("link", { name: "Open" })).toHaveAttribute("href", "/fake-files/item-1");
  });

  it("remove goes through the owner", () => {
    const owner = fakeOwner();
    renderContent(owner);
    fireEvent.click(screen.getByRole("button", { name: "Remove reference (does not delete)" }));
    expect(owner.remove.mutate).toHaveBeenCalledWith("r-note", expect.objectContaining({ onError: expect.any(Function) }));
  });

  it("an upload goes through the owner", async () => {
    const owner = fakeOwner({ kinds: ["note", "file", "link"] });
    renderContent(owner);
    const file = new File(["%PDF"], "plan.pdf", { type: "application/pdf" });
    fireEvent.change(screen.getByTestId("references-file-input"), { target: { files: [file] } });
    await waitFor(() => expect(owner.upload.onUploaded).toHaveBeenCalledTimes(1));
    expect(owner.upload.send).toHaveBeenCalledWith(file, expect.any(Function), expect.any(AbortSignal));
  });

  it("the note picker uses the owner's candidates: nothing until a query, then its key and fetch", async () => {
    const beta = { id: "n-beta", title: "Beta", path: "/@bob/beta", referenced: false };
    const fetchCandidates = vi.fn<ReferencesOwner["noteCandidates"]["fetch"]>(() => Promise.resolve([beta]));
    const add = vi.fn((_targets: unknown, opts?: { onSuccess?: (...args: never[]) => void }) => opts?.onSuccess?.());
    const owner = fakeOwner({ noteCandidates: { queryKey: (q) => ["fake-candidates", "c1", q], fetch: fetchCandidates, limit: 50, needsQuery: true }, useAdd: () => ({ mutate: add, isPending: false }) });
    const { client } = renderContent(owner);
    fireEvent.click(screen.getByRole("button", { name: "Pick notes from this space" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText("No matches")).toBeNull();
    expect(fetchCandidates).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "be" } });
    await within(dialog).findByText("Beta");
    expect(fetchCandidates).toHaveBeenCalledWith("be", expect.any(AbortSignal));
    expect(client.getQueryData(["fake-candidates", "c1", "be"])).toEqual([beta]);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Beta/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add (1)" }));
    expect(add).toHaveBeenCalledWith([{ kind: "note", noteId: "n-beta" }], expect.anything());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("the link form creates its own mutation from the owner when it opens", async () => {
    const mutate = vi.fn();
    const useAddLink = vi.fn(() => ({ mutate, isPending: false }));
    renderContent(fakeOwner({ kinds: ["note", "file", "link"], useAddLink }));
    expect(useAddLink).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add link" }));
    expect(useAddLink).toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(mutate).toHaveBeenCalledWith({ url: "https://example.com/", title: null }, expect.anything());
  });

  it("a form or picker opened for one owner is gone when another owner takes its place", async () => {
    const first = fakeOwner({ kinds: ["note", "file", "link"] });
    const { rerenderWith } = renderContent(first);
    fireEvent.click(screen.getByRole("button", { name: "Add link" }));
    expect(screen.getByLabelText("Address")).toBeInTheDocument();
    rerenderWith({ ...first, key: "c2" });
    expect(screen.queryByLabelText("Address")).toBeNull();
    rerenderWith(first);
    fireEvent.click(screen.getByRole("button", { name: "Pick notes from this space" }));
    await screen.findByRole("dialog");
    rerenderWith({ ...first, key: "c2" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("an owner that needs no query lists candidates for the empty search", async () => {
    const fetch = vi.fn(() => Promise.resolve([{ id: "n-beta", title: "Beta", path: "/@bob/beta", referenced: true }]));
    renderContent(fakeOwner({ noteCandidates: { queryKey: (q) => ["fake-candidates", "c1", q], fetch, limit: 1, needsQuery: false } }));
    fireEvent.click(screen.getByRole("button", { name: "Pick notes from this space" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Beta");
    expect(fetch).toHaveBeenCalledWith("", expect.any(AbortSignal));
    expect(within(dialog).getByText("Added")).toBeInTheDocument();
    expect(within(dialog).getByText(/Search to narrow the list\./)).toBeInTheDocument();
  });
});

describe("ReferencesContent: a line under a category's header", () => {
  const notes = { file: "Files go to the library.", link: "Links are not opened." };
  const threeKinds = (over: Partial<ReferencesOwner> = {}) =>
    fakeOwner({ kinds: ["note", "file", "link"], list: { data: { references: [noteRef, fileRef], canEdit: true, isLibraryMember: true }, isError: false }, ...over });
  const category = (kind: string) => screen.getByTestId(`references-category-${kind}`);
  const toggleOf = (kind: string) => within(category(kind)).getAllByRole("button").find((b) => b.hasAttribute("aria-expanded"))!;

  it("shows the owner's line under its category while the category is expanded", () => {
    renderContent(threeKinds({ categoryNotes: { link: notes.link } }));
    expect(within(category("link")).getByText(notes.link)).toBeInTheDocument();
    fireEvent.click(toggleOf("link"));
    expect(within(category("link")).queryByText(notes.link)).toBeNull();
    fireEvent.click(toggleOf("link"));
    expect(within(category("link")).getByText(notes.link)).toBeInTheDocument();
    expect(within(category("note")).queryByText(notes.link)).toBeNull();
  });

  it("the line comes before the upload rows", async () => {
    const owner = threeKinds({ categoryNotes: { file: notes.file }, upload: { send: vi.fn(() => new Promise(() => {})), onUploaded: vi.fn(), precheckCtx: () => Promise.resolve({ roomBytes: null }) } });
    renderContent(owner);
    fireEvent.change(screen.getByTestId("references-file-input"), { target: { files: [new File(["%PDF"], "plan.pdf", { type: "application/pdf" })] } });
    const uploads = await within(category("file")).findByRole("list", { name: "Upload" });
    const line = within(category("file")).getByText(notes.file);
    expect(line.compareDocumentPosition(uploads) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("an owner with no lines draws no extra paragraph in any category", () => {
    renderContent(threeKinds());
    const paragraphs = (kind: string) => Array.from(category(kind).querySelectorAll("p")).map((p) => p.textContent);
    expect(paragraphs("note")).toEqual([]);
    expect(paragraphs("file")).toEqual([]);
    expect(paragraphs("link")).toEqual([i18n.t("references.emptyCategory")]);
  });
});

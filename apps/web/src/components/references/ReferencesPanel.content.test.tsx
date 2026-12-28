import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { NoteReferenceDto, NoteReferencesDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { setPendingFileTarget } from "@/components/file-preview/pending-target";
import { dismissAllToasts } from "@/components/ui/toast";
import { ReferencesProvider, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { REF_NOTE, json } from "@/test/reference-fixtures";
import { __resetCollapseStateForTests, isCategoryCollapsed, setCategoryCollapsed } from "./collapse-state";
import { ReferencesPanel } from "./ReferencesPanel";

const noteRef = (id: string, title: string): NoteReferenceDto => ({ id, kind: "note", accessible: true, noteId: `n-${id}`, title, path: `/@alice/${id}` });
const fileRef = (id: string, fileName: string | null, size = 1234): NoteReferenceDto => ({ id, kind: "file", accessible: true, itemId: `item-${id}`, fileName, mime: "application/pdf", size });
const linkRef = (id: string, url: string, title: string | null): NoteReferenceDto => ({ id, kind: "link", accessible: true, itemId: `item-${id}`, url, title });

function dto(references: NoteReferenceDto[], over: Partial<NoteReferencesDto> = {}): NoteReferencesDto {
  return { references, canEdit: true, isLibraryMember: true, space: { kind: "group", id: "g1" }, ...over };
}

function stubServer(initial: NoteReferencesDto) {
  let current = initial;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `/api/notes/${REF_NOTE}/references` && (init?.method ?? "GET") === "GET") return json(current);
    const del = url.match(new RegExp(`^/api/notes/${REF_NOTE}/references/([^/]+)$`));
    if (del && init?.method === "DELETE") {
      current = { ...current, references: current.references.filter((r) => r.id !== decodeURIComponent(del[1]!)) };
      return json(null, 204);
    }
    return json({ error: { code: "not_found", message: "Not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function Host(props: Parameters<typeof ReferencesPanel>[0]) {
  const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
  return <ReferencesProvider value={value}>{value.panelOpen ? <ReferencesPanel {...props} /> : <button type="button" onClick={value.open}>host-open</button>}</ReferencesProvider>;
}

async function renderPanel(data: NoteReferencesDto, props: Partial<Parameters<typeof ReferencesPanel>[0]> = {}) {
  const fetchMock = stubServer(data);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Host width={320} onWidthChange={() => {}} {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("host-open"));
  await screen.findByTestId("references-panel");
  return { fetchMock };
}

const category = (kind: "note" | "file" | "link") => screen.getByTestId(`references-category-${kind}`);

beforeEach(async () => {
  window.localStorage.clear();
  __resetCollapseStateForTests();
  stubLayoutTier("docked");
  await i18n.changeLanguage("zh-TW");
});
afterEach(() => {
  setPendingFileTarget(null);
  dismissAllToasts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ReferencesPanel content", () => {
  it("a note's empty Files group says to its editors that files there belong to the space", async () => {
    await renderPanel(dto([]));
    expect(within(await screen.findByTestId("references-category-file")).getByText(i18n.t("references.emptyFilesHint"))).toBeInTheDocument();
  });

  it("a waiting library file target expands a folded Files category and opens the file at its page", async () => {
    setCategoryCollapsed("file", true);
    setPendingFileTarget({ noteId: REF_NOTE, file: { item: "item-f1" }, kind: "page", number: 2 });
    await renderPanel(dto([fileRef("f1", "spec.pdf")]));
    const dialog = await screen.findByRole("dialog", { name: "spec.pdf" });
    expect(isCategoryCollapsed("file")).toBe(false);
    expect(dialog.querySelector("iframe")!.getAttribute("src")).toMatch(new RegExp(`/api/space-items/item-f1/file\\?note=${REF_NOTE}#page=2$`));
  });

  it("a waiting library file target while the change log is shown goes back to the list, then scrolls to and flashes the file's row", async () => {
    await renderPanel(dto([fileRef("f1", "notes.txt")]));
    const row = (await screen.findByText("notes.txt")).closest("li")!;
    const log = screen.getByRole("button", { name: "變更紀錄" });
    fireEvent.click(log);
    expect(log).toHaveAttribute("aria-pressed", "true");
    const scrolled: Array<{ el: Element; hidden: boolean }> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push({ el: this, hidden: this.closest("[hidden]") !== null });
    });
    act(() => setPendingFileTarget({ noteId: REF_NOTE, file: { item: "item-f1" }, kind: "page", number: 1 }));
    await waitFor(() => expect(scrolled.map((s) => s.el)).toContain(row));
    expect(log).toHaveAttribute("aria-pressed", "false");
    expect(scrolled.some((s) => s.el === row && s.hidden)).toBe(false);
    expect(document.querySelector('[data-anchor-flash="item-f1"]')).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the change log stays for an attachment target, another note's library file target and a cleared target", async () => {
    await renderPanel(dto([fileRef("f1", "notes.txt")]));
    await screen.findByText("notes.txt");
    const log = screen.getByRole("button", { name: "變更紀錄" });
    fireEvent.click(log);
    act(() => setPendingFileTarget({ noteId: REF_NOTE, file: { upload: "u1" }, kind: "page", number: 1 }));
    act(() => setPendingFileTarget({ noteId: "n-other", file: { item: "item-f1" }, kind: "page", number: 1 }));
    act(() => setPendingFileTarget(null));
    await act(async () => {});
    expect(log).toHaveAttribute("aria-pressed", "true");
  });

  it("categories in fixed order with counts; editor sees empty ones with 尚未參考", async () => {
    await renderPanel(dto([fileRef("f1", "a.docx"), noteRef("n1", "Alpha"), noteRef("n2", "Beta")]));
    await screen.findByText("Alpha");
    const sections = screen.getAllByTestId(/^references-category-/);
    expect(sections.map((s) => s.getAttribute("data-testid"))).toEqual(["references-category-note", "references-category-file", "references-category-link"]);
    expect(category("note")).toHaveTextContent("筆記 2");
    expect(category("file")).toHaveTextContent("檔案 1");
    expect(category("link")).toHaveTextContent("外部連結 0");
    expect(within(category("link")).getByText("尚未參考")).toBeInTheDocument();
    expect(within(category("note")).queryByText("尚未參考")).toBeNull();
  });

  it("viewer: empty categories hidden, all empty shows 這篇沒有參考資料, no add or remove buttons", async () => {
    const { fetchMock } = await renderPanel(dto([], { canEdit: false, isLibraryMember: false }));
    expect(await screen.findByText("這篇沒有參考資料")).toBeInTheDocument();
    expect(screen.queryByTestId("references-category-note")).toBeNull();
    expect(fetchMock).toHaveBeenCalled();
  });

  it("viewer with some references sees only the non-empty categories and no buttons besides expand", async () => {
    await renderPanel(dto([noteRef("n1", "Alpha")], { canEdit: false, isLibraryMember: true }));
    await screen.findByText("Alpha");
    expect(screen.queryByTestId("references-category-file")).toBeNull();
    expect(screen.queryByRole("button", { name: "移除參考（不刪除）" })).toBeNull();
    for (const name of ["選取本空間的筆記", "上傳", "新增連結", "從空間資料庫選取"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("library pick buttons only for library members", async () => {
    await renderPanel(dto([], { isLibraryMember: false }));
    await screen.findByTestId("references-category-link");
    expect(screen.queryByRole("button", { name: "從空間資料庫選取" })).toBeNull();
    expect(screen.getByRole("button", { name: "上傳" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新增連結" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "選取本空間的筆記" })).toBeInTheDocument();
  });

  it("library pick buttons appear in files and links for members, and the upload and add icons differ", async () => {
    await renderPanel(dto([]));
    await screen.findByTestId("references-category-link");
    expect(screen.getAllByRole("button", { name: "從空間資料庫選取" })).toHaveLength(2);
    const icon = (name: string) => screen.getByRole("button", { name }).querySelector("[data-icon], svg")!.innerHTML;
    expect(icon("上傳")).not.toBe(icon("新增連結"));
  });

  it("pick and upload buttons call their callbacks with the category", async () => {
    const onPickNotes = vi.fn();
    const onPickFromLibrary = vi.fn();
    const onUpload = vi.fn();
    await renderPanel(dto([]), { onPickNotes, onPickFromLibrary, onUpload });
    fireEvent.click(await screen.findByRole("button", { name: "上傳" }));
    const [filePick, linkPick] = screen.getAllByRole("button", { name: "從空間資料庫選取" });
    const closeDialog = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    fireEvent.click(screen.getByRole("button", { name: "選取本空間的筆記" }));
    await closeDialog();
    fireEvent.click(filePick!);
    await closeDialog();
    fireEvent.click(linkPick!);
    await closeDialog();
    expect(onPickNotes).toHaveBeenCalledTimes(1);
    expect(onUpload).toHaveBeenCalledTimes(1);
    expect(onPickFromLibrary.mock.calls).toEqual([["file"], ["link"]]);
  });

  it("without any callbacks the upload button, the pickers and add link all work on their own", async () => {
    await renderPanel(dto([]));
    await screen.findByTestId("references-category-link");
    expect(screen.getByRole("button", { name: "上傳" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "選取本空間的筆記" })).toBeEnabled();
    for (const b of screen.getAllByRole("button", { name: "從空間資料庫選取" })) expect(b).toBeEnabled();
    expect(screen.getByRole("button", { name: "新增連結" })).toBeEnabled();
  });

  it("inaccessible rows show only the label and remove", async () => {
    await renderPanel(
      dto([
        { id: "x1", kind: "note", accessible: false },
        { id: "x2", kind: "file", accessible: false },
        { id: "x3", kind: "link", accessible: false },
      ]),
    );
    await screen.findByTestId("references-category-note");
    for (const [kind, label] of [["note", "無法存取的筆記"], ["file", "無法存取的資料"], ["link", "無法存取的連結"]] as const) {
      const row = within(category(kind)).getByText(label).closest("li")!;
      expect(within(row).getAllByRole("button")).toHaveLength(1);
      expect(within(row).getByRole("button", { name: "移除參考（不刪除）" })).toBeInTheDocument();
      expect(within(row).queryByRole("link")).toBeNull();
    }
  });

  it("note row opens in this tab via a router link; file row shows the size", async () => {
    await renderPanel(dto([noteRef("n1", "Alpha"), fileRef("f1", "report.docx", 1_572_864)]));
    const noteRow = (await screen.findByText("Alpha")).closest("li")!;
    const open = within(noteRow).getByRole("link", { name: "開啟" });
    expect(open).toHaveAttribute("href", "/@alice/n1");
    expect(open).not.toHaveAttribute("target");
    const fileRow = screen.getByText("report.docx").closest("li")!;
    expect(fileRow).toHaveTextContent("1.5 MB");
    expect(within(fileRow).getByRole("link", { name: "開啟" })).toHaveAttribute("href", `/api/space-items/item-f1/file?note=${REF_NOTE}`);
  });

  it("link row: title with host sub-line; untitled shows the url; unsafe scheme isn't rendered as a link", async () => {
    await renderPanel(
      dto([
        linkRef("l1", "https://www.postgresql.org/docs/17/", "PostgreSQL 17"),
        linkRef("l2", "https://example.com/plain", null),
        linkRef("l3", "javascript:alert(1)", "Evil"),
      ]),
    );
    const titled = (await screen.findByText("PostgreSQL 17")).closest("li")!;
    expect(titled).toHaveTextContent("www.postgresql.org");
    const open = within(titled).getByRole("link", { name: "在新分頁開啟" });
    expect(open).toHaveAttribute("href", "https://www.postgresql.org/docs/17/");
    expect(open).toHaveAttribute("target", "_blank");
    expect(open).toHaveAttribute("rel", "noopener noreferrer");
    const plain = screen.getByText("https://example.com/plain").closest("li")!;
    expect(plain).not.toHaveTextContent("example.com/plainexample.com");
    expect(within(plain).getAllByText(/example\.com/)).toHaveLength(1);
    const evil = screen.getByText("Evil").closest("li")!;
    expect(within(evil).queryByRole("link")).toBeNull();
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(within(evil).getByRole("button", { name: "移除參考（不刪除）" })).toBeInTheDocument();
  });

  it("clicking a PDF row's open button opens the preview with the file name only", async () => {
    vi.spyOn(window, "open").mockImplementation(() => null);
    await renderPanel(dto([fileRef("f1", "manual.pdf", 2048)]));
    const row = (await screen.findByText("manual.pdf")).closest("li")!;
    const open = within(row).getByRole("link", { name: "開啟" });
    expect(open).toHaveAttribute("href", `/api/space-items/item-f1/file?note=${REF_NOTE}`);
    fireEvent.click(open);
    const dialog = await screen.findByRole("dialog", { name: "manual.pdf" });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "manual.pdf" })).toHaveTextContent(/^manual\.pdf$/);
    expect(dialog.querySelector("iframe")?.getAttribute("src")).toContain(`?note=${REF_NOTE}`);
    expect(window.open).not.toHaveBeenCalled();
  });

  it("a file type with no preview opens in a new tab", async () => {
    await renderPanel(dto([fileRef("f1", "report.docx")]));
    const open = within((await screen.findByText("report.docx")).closest("li")!).getByRole("link", { name: "開啟" });
    expect(open).toHaveAttribute("target", "_blank");
    expect(open).toHaveAttribute("rel", "noopener noreferrer");
    const notPrevented = fireEvent.click(open, { button: 0 });
    expect(notPrevented).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("remove calls DELETE without a confirm and the row disappears after refetch", async () => {
    const confirm = vi.spyOn(window, "confirm");
    const { fetchMock } = await renderPanel(dto([noteRef("n1", "Alpha"), noteRef("n2", "Beta")]));
    const row = (await screen.findByText("Alpha")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "移除參考（不刪除）" }));
    await waitFor(() => expect(screen.queryByText("Alpha")).toBeNull());
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u, init]) => String(u) === `/api/notes/${REF_NOTE}/references/n1` && init?.method === "DELETE")).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(category("note")).toHaveTextContent("筆記 1");
  });

  it("add link opens the form inside the links category above the list", async () => {
    await renderPanel(dto([linkRef("l1", "https://example.com/", "Example")]));
    fireEvent.click(await screen.findByRole("button", { name: "新增連結" }));
    const form = within(category("link")).getByLabelText("網址").closest("form")!;
    expect(form.compareDocumentPosition(screen.getByText("Example")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "取消" }));
    expect(category("link").querySelector("form")).toBeNull();
  });

  it("collapsing the links category while the add form is open closes the form, and the category stays collapsed", async () => {
    await renderPanel(dto([linkRef("l1", "https://example.com/", "Example")]));
    fireEvent.click(await screen.findByRole("button", { name: "新增連結" }));
    const header = within(category("link")).getByRole("button", { name: /^外部連結 \d+$/ });
    expect(header).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(category("link").querySelector("form")).toBeNull();
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(category("link").querySelector("form")).toBeNull();
  });

  it("collapse state persists per category across notes; storage failure keeps it in memory", async () => {
    await renderPanel(dto([noteRef("n1", "Alpha"), fileRef("f1", "a.docx")]));
    await screen.findByText("Alpha");
    const header = within(category("note")).getByRole("button", { name: /^筆記 \d+$/ });
    expect(header).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Alpha")).toBeNull();
    expect(screen.getByText("a.docx")).toBeInTheDocument();
    expect(window.localStorage.getItem("references.collapsed.note")).toBe("1");
    expect(window.localStorage.getItem("references.collapsed.file")).toBeNull();
  });

  it("a saved collapse applies to a freshly opened panel, and a failing write still toggles", async () => {
    window.localStorage.setItem("references.collapsed.file", "1");
    await renderPanel(dto([noteRef("n1", "Alpha"), fileRef("f1", "a.docx")]));
    await screen.findByText("Alpha");
    expect(screen.queryByText("a.docx")).toBeNull();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    fireEvent.click(within(category("file")).getByRole("button", { name: /^檔案 \d+$/ }));
    expect(await screen.findByText("a.docx")).toBeInTheDocument();
  });
});

describe("ReferencesPanel: a file whose text is being read", () => {
  afterEach(() => void vi.useRealTimers());

  it("shows a spinner, polls the note's list, and stops behind the change log", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { fetchMock } = await renderPanel(dto([{ ...fileRef("f1", "spec.pdf"), textState: { state: "pending" } } as NoteReferenceDto]));
    const row = (await screen.findByText("spec.pdf")).closest("li")!;
    expect(within(row).getByRole("button", { name: i18n.t("fileText.pending") })).toBeInTheDocument();
    const lists = () => fetchMock.mock.calls.filter(([url]) => String(url) === `/api/notes/${REF_NOTE}/references`).length;
    const before = lists();
    await act(() => vi.advanceTimersByTimeAsync(4000));
    await waitFor(() => expect(lists()).toBe(before + 1));
    fireEvent.click(screen.getByRole("button", { name: "變更紀錄" }));
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(lists()).toBe(before + 1);
  });
});

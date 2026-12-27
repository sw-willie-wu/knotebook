import { useEffect, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import { canonicalNotePath, type NoteDto, type NoteSearchHitDto, type NoteSearchMatchDto, type NoteSearchReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { BodySearchState } from "@/api/search";
import { BlockAnchorContext, type BlockAnchorApi } from "@/hooks/block-anchor-context";
import { ActiveNoteProvider, useActiveNote } from "@/lib/active-note";
import { OWNER_PERMS } from "@/test/fixtures";
import { folderDto } from "@/test/folder-fixtures";
import { indexFolders } from "./folder-index";
import { onSearchMarkClear } from "@/hooks/search-mark";
import { takePendingFileTarget, setPendingFileTarget } from "@/components/file-preview/pending-target";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { OpenNotePagesContext, type OpenNotePage } from "@/lib/note-page-bridge";
import { NoteOpenerHost } from "@/test/note-opener-host";
import { openNotePage } from "@/test/open-note-page";
import { BodySearchView } from "./BodySearchResults";

function note(id: string, title: string, over: Partial<NoteDto> = {}): NoteDto {
  return {
    id, title, ownerId: "u1", role: "owner", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    slug: `slug-${id}`, slugIsCustom: false, prevSlug: null, ownerHandle: "owner-one", lastEdited: null, group: null, groupId: null,
    folderId: null, permissions: OWNER_PERMS, ...over,
  };
}
const m = (sectionId: string, heading: string, snippet: string): NoteSearchMatchDto => ({ sectionId, heading, snippet });
const hit = (n: NoteDto, matches: NoteSearchMatchDto[], matchedOn: NoteSearchHitDto["matchedOn"] = "body"): NoteSearchHitDto => ({ note: n, matchedOn, matches });

const FOLDERS = [folderDto({ id: "A", name: "A" }), folderDto({ id: "A1", name: "A1", parentId: "A" })];
const LOCATION = { groupIds: new Set<string>(), folders: indexFolders(FOLDERS) };
const N1 = note("n1", "First", { folderId: "A1" });
const N2 = note("n2", "Second");
const NOTES = [N1, N2];
const FAR = `${"x".repeat(18)}0123456789abNeedle tail`; // the hit is at the 30th character

function readyState(hits: NoteSearchHitDto[], over: Partial<Extract<BodySearchState, { kind: "ready" }>> = {}): BodySearchState {
  return { kind: "ready", hits, forQuery: "needle", stale: false, hasMore: false, loadingMore: false, moreError: null, loadMore: () => {}, ...over };
}

let lastLocation: { pathname: string; hash: string; state: unknown } = { pathname: "", hash: "", state: null };
let lastKey = "";
let lastSearch = "";
let lastNavType = "";
function LocationProbe() {
  const loc = useLocation();
  const navType = useNavigationType();
  useEffect(() => {
    lastLocation = { pathname: loc.pathname, hash: loc.hash, state: loc.state };
    lastKey = loc.key;
    lastSearch = loc.search;
    lastNavType = navType;
  });
  return null;
}
let activeId: string | null = null;
function ActiveProbe() {
  activeId = useActiveNote().activeNoteId;
  return null;
}

interface ViewOpts {
  titleNotes?: NoteDto[];
  notes?: NoteDto[];
  anchors?: BlockAnchorApi;
  /** The open note view; by default the note of `anchors`, as the shell's anchors are the first view's. */
  page?: OpenNotePage;
  wrap?: (n: ReactNode) => ReactNode;
  onStatus?: (s: { count: number; more: boolean } | null) => void;
  entry?: { pathname: string; search?: string; hash?: string; state?: unknown };
}
function renderView(state: BodySearchState, opts: ViewOpts = {}) {
  const view = (
    <BodySearchView
      state={state}
      titleNotes={opts.titleNotes ?? []}
      titleLowerTerms={["needle"]}
      notes={opts.notes ?? NOTES}
      location={LOCATION}
      {...(opts.onStatus ? { onStatus: opts.onStatus } : {})}
    />
  );
  const anchors = opts.anchors ?? { currentNoteId: null, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
  const pages = opts.page ? [opts.page] : anchors.currentNoteId === null ? [] : [openNotePage({ noteId: anchors.currentNoteId, anchors })];
  return render(
    <MemoryRouter initialEntries={[opts.entry ?? "/start"]}>
      <ActiveNoteProvider>
        <BlockAnchorContext.Provider value={anchors}>
          <OpenNotePagesContext.Provider value={pages}>
            <LocationProbe />
            <ActiveProbe />
            {opts.wrap ? opts.wrap(view) : view}
          </OpenNotePagesContext.Provider>
        </BlockAnchorContext.Provider>
      </ActiveNoteProvider>
    </MemoryRouter>,
  );
}
const region = () => screen.getByRole("region", { name: "搜尋結果" });

describe("BodySearchView merged list", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-TW");
  });

  it("ready: each in-text hit is one item with three lines (highlighted title / folder path / highlighted snippet), no section heading shown; a far hit's snippet starts with an ellipsis", () => {
    renderView(readyState([
      hit(N1, [m("_top", "", "a needle here")]),
      hit(N2, [m("h1", "Intro", "needle one"), m("h2", "", "two needle"), m("h3", "Third", FAR)]),
    ]));
    const items = within(region()).getAllByTestId("search-hit");
    expect(items).toHaveLength(4); // 1 + 3: a note with 3 hits gives 3 items
    const matches = within(region()).getAllByTestId("body-match");
    expect(matches).toHaveLength(4);
    const first = matches[0]!;
    const lines = first.querySelectorAll(":scope > div");
    expect(lines).toHaveLength(3);
    expect(lines[0]!.textContent).toBe("First");
    expect(lines[1]!.textContent).toBe("我的筆記 › A › A1");
    expect(lines[1]).toHaveAttribute("title", "我的筆記 › A › A1");
    expect(lines[2]!.textContent).toBe("a needle here");
    expect(lines[2]!.querySelector("mark")).toHaveTextContent("needle");
    expect(screen.queryByText("Intro")).toBeNull();
    expect(screen.queryByText("Third")).toBeNull();
    for (const [i, snippet] of [[1, "needle one"], [2, "two needle"], [3, "…0123456789abNeedle tail"]] as const) {
      const ls = matches[i]!.querySelectorAll(":scope > div");
      expect(ls).toHaveLength(3);
      expect(ls[0]!.textContent).toBe("Second");
      expect(ls[1]!.textContent).toBe("我的筆記");
      expect(ls[2]!.textContent).toBe(snippet);
    }
    expect(matches[3]!.querySelector("div:nth-child(3) mark")).toHaveTextContent("Needle");
  });

  it("no \"N more\" line: all hits are listed however many there are, no expand button", () => {
    renderView(readyState([hit(N2, [m("h1", "Intro", "needle one"), m("h2", "B", "two needle"), m("h3", "C", "three needle")])]));
    expect(within(region()).getAllByTestId("body-match")).toHaveLength(3);
    expect(screen.queryByTestId("body-more")).toBeNull();
    expect(within(region()).queryByRole("button", { name: /另外|收起/ })).toBeNull();
    expect(region().querySelectorAll("[aria-expanded]")).toHaveLength(0);
  });

  it("the title line (first) and the location line (second): the same small grey text, differing only in that the title line is bold (same for a body-hit MatchItem and a title-only SearchRow); mark is kept", () => {
    const strip = (el: Element) => el.className.split(/\s+/).filter((c) => c !== "mt-0.5").sort().join(" ");
    const noBold = (el: Element) => strip(el).split(" ").filter((c) => c !== "font-semibold").join(" ");
    const check = (lines: ArrayLike<Element>) => {
      expect(lines[0]!.className).toContain("font-semibold");
      expect(lines[1]!.className).not.toContain("font-semibold");
      expect(noBold(lines[0]!)).toBe(strip(lines[1]!)); // apart from bold, the class is identical
      expect(lines[0]!.className).toContain("text-muted-foreground");
      expect(lines[0]!.className).toContain("text-[11px]");
      expect(lines[0]!.className).not.toMatch(/font-medium|text-\[1[23]px\]/);
    };
    const first = renderView(readyState([hit(N1, [m("_top", "", "a needle here")])]), { titleNotes: [] });
    check(within(region()).getAllByTestId("body-match")[0]!.querySelectorAll(":scope > div"));
    first.unmount();
    renderView(readyState([]), { titleNotes: [N2] });
    check(within(region()).getAllByTestId("search-hit").at(-1)!.querySelectorAll("a > div"));
  });

  it("several items of the same note (the one currently open): only the first has aria-current=page, the rest do not", () => {
    function Open({ id }: { id: string }) {
      const { setActiveNoteId } = useActiveNote();
      useEffect(() => setActiveNoteId(id), [id, setActiveNoteId]);
      return null;
    }
    renderView(readyState([hit(N2, [m("_top", "", "needle a"), m("h1", "", "needle b"), m("h2", "", "needle c")]), hit(N1, [m("_top", "", "needle d")])]), {
      wrap: (n) => (
        <>
          <Open id={N2.id} />
          {n}
        </>
      ),
    });
    const links = within(region()).getAllByTestId("body-match");
    expect(links.map((a) => a.getAttribute("aria-current"))).toEqual(["page", null, null, null]);
  });

  it("the currently open note: both meta lines use text-brand-on-soft (grey on brand-soft is below AA 4.5:1), other items stay grey", () => {
    function Open({ id }: { id: string }) {
      const { setActiveNoteId } = useActiveNote();
      useEffect(() => setActiveNoteId(id), [id, setActiveNoteId]);
      return null;
    }
    renderView(readyState([hit(N2, [m("_top", "", "needle a")]), hit(N1, [m("_top", "", "needle d")])]), {
      wrap: (n) => (
        <>
          <Open id={N2.id} />
          {n}
        </>
      ),
    });
    const [open, other] = within(region()).getAllByTestId("body-match");
    for (const line of Array.from(open!.querySelectorAll(":scope > div")).slice(0, 2)) {
      expect(line.className).toContain("text-brand-on-soft");
      expect(line.className).not.toContain("text-muted-foreground");
    }
    for (const line of Array.from(other!.querySelectorAll(":scope > div")).slice(0, 2)) expect(line.className).toContain("text-muted-foreground");
    expect(open!.className).toContain("group");
  });

  it("title highlight: the mark on the first line is the title's matched text (uses titleLowerQuery)", () => {
    const hot = note("n3", "Needle Notes");
    renderView(readyState([hit(hot, [m("_top", "", "needle in body")])]), { notes: [hot] });
    const match = within(region()).getByTestId("body-match");
    expect(match.querySelector(":scope > div:nth-child(1) mark")).toHaveTextContent("Needle");
    expect(match.querySelector(":scope > div:nth-child(3) mark")).toHaveTextContent("needle");
  });

  it("title-only hit (no body snippet): two lines (title + path), not a body-match, clicking carries no kbFind", () => {
    renderView(readyState([]), { titleNotes: [N1] });
    const item = within(region()).getByTestId("search-hit");
    expect(within(item).getAllByRole("link")).toHaveLength(1);
    expect(within(item).queryByTestId("body-match")).toBeNull();
    const link = within(item).getByRole("link");
    expect(link.querySelectorAll(":scope > div")).toHaveLength(2);
    expect(link.querySelectorAll(":scope > div")[1]!.textContent).toBe("我的筆記 › A › A1");
    expect(link).toHaveAttribute("href", canonicalNotePath(N1));
    fireEvent.click(link);
    expect(lastLocation).toMatchObject({ pathname: canonicalNotePath(N1), hash: "", state: null });
  });

  it("ordering and flattening: notes with title hits come first; several hits of one note stay together in server order; a note hit in both title and body is not listed again as title-only", () => {
    // titleNotes: [N1, N3] (N1 also has body hits); server: N2 (2 hits), N1 (2 hits)
    const N3 = note("n3", "Third needle");
    renderView(
      readyState([
        hit(N2, [m("a", "", "needle a"), m("b", "", "needle b")]),
        hit(N1, [m("c", "", "needle c"), m("d", "", "needle d")]),
      ]),
      { titleNotes: [N1, N3], notes: [N1, N2, N3] },
    );
    const items = within(region()).getAllByTestId("search-hit");
    const seq = items.map((li) => {
      const link = within(li).getByRole("link");
      return `${link.querySelector("div")!.textContent}|${link.getAttribute("href")!.split("#b-")[1] ?? "-"}`;
    });
    expect(seq).toEqual(["First|c", "First|d", "Third needle|-", "Second|a", "Second|b"]);
    expect(within(region()).getAllByTestId("body-match")).toHaveLength(4); // N3 has only a title hit: not a body-match
  });

  it("pending / error / rateLimited each have one sentence; rows with title hits still show; load-more button, disabled while loading, the list stays on moreError", () => {
    const first = renderView({ kind: "pending" }, { titleNotes: [N1] });
    expect(within(region()).getByText("正在搜尋內文…")).toBeInTheDocument();
    expect(within(region()).getAllByTestId("search-hit")).toHaveLength(1);
    first.unmount();
    const second = renderView({ kind: "error", rateLimited: false, invalidTags: false });
    expect(within(region()).getByText("無法搜尋內文。")).toBeInTheDocument();
    second.unmount();
    const third = renderView({ kind: "error", rateLimited: true, invalidTags: false });
    expect(within(region()).getByText("搜尋太頻繁，請稍等一下再試。")).toBeInTheDocument();
    third.unmount();

    const loadMore = vi.fn();
    const fourth = renderView(readyState([hit(N1, [m("_top", "", "needle")])], { hasMore: true, loadMore }));
    fireEvent.click(screen.getByRole("button", { name: "載入更多" }));
    expect(loadMore).toHaveBeenCalledTimes(1);
    fourth.unmount();
    const fifth = renderView(readyState([hit(N1, [m("_top", "", "needle")])], { hasMore: true, loadingMore: true }));
    expect(screen.getByRole("button", { name: "載入中…" })).toBeDisabled();
    fifth.unmount();
    renderView(readyState([hit(N1, [m("_top", "", "needle")])], { hasMore: true, moreError: { rateLimited: false } }));
    expect(within(region()).getAllByTestId("search-hit")).toHaveLength(1);
    expect(within(region()).getByText("無法搜尋內文。")).toBeInTheDocument();
  });

  it("the search results region is found in all three states pending / error / ready", () => {
    for (const s of [{ kind: "pending" } as const, { kind: "error", rateLimited: false, invalidTags: false } as const, readyState([])]) {
      const r = renderView(s);
      expect(region()).toHaveAttribute("data-testid", "sidebar-search-results");
      r.unmount();
    }
  });

  it("onStatus: ready reports the number of listed items (one per hit) and more; pending / unmount report null", () => {
    const onStatus = vi.fn();
    const a = renderView({ kind: "pending" }, { onStatus });
    expect(onStatus).toHaveBeenLastCalledWith(null);
    a.unmount();
    onStatus.mockClear();
    const b = renderView(readyState([hit(N2, [m("_top", "", "needle"), m("h1", "", "needle 2")])], { hasMore: true }), { titleNotes: [N1], onStatus });
    expect(onStatus).toHaveBeenLastCalledWith({ count: 3, more: true }); // 1 title item + 2 items for N2's two hits
    b.unmount();
    expect(onStatus).toHaveBeenLastCalledWith(null);
  });

  it("stale (body results of an old query): onStatus reports null and the note-count line does not count the old query's body hits; it reports when not stale", () => {
    const onStatus = vi.fn();
    const a = renderView(readyState([hit(N2, [m("_top", "", "needle")])], { stale: true }), { titleNotes: [N1], onStatus });
    expect(onStatus).toHaveBeenLastCalledWith(null);
    expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ count: expect.any(Number) }));
    a.unmount();
    renderView(readyState([hit(N2, [m("_top", "", "needle")])], { stale: false }), { titleNotes: [N1], onStatus });
    expect(onStatus).toHaveBeenLastCalledWith({ count: 2, more: false });
  });

  it("cross-check: a hit not in the list is not shown; after a rename the list's name and canonicalNotePath are used", () => {
    const renamed = note("n2", "Renamed now");
    const gone = note("zz", "Gone");
    renderView(readyState([hit(gone, [m("_top", "", "needle")]), hit(note("n2", "Old name"), [m("_top", "", "needle")])]), { notes: [N1, renamed] });
    const items = within(region()).getAllByTestId("search-hit");
    expect(items).toHaveLength(1);
    const titleLink = within(items[0]!).getAllByRole("link")[0]!;
    expect(titleLink.querySelector("div")!.textContent).toBe("Renamed now");
    expect(titleLink).toHaveAttribute("href", canonicalNotePath(renamed));
    expect(screen.queryByText("Gone")).not.toBeInTheDocument();
  });

  it("a body hit with matches: [] gives only the title row, no snippet", () => {
    renderView(readyState([hit(N1, [])]));
    const item = within(region()).getByTestId("search-hit");
    expect(within(item).queryByTestId("body-match")).toBeNull();
    expect(within(item).getAllByRole("link")).toHaveLength(1);
  });

  it("a hit with matchedOn: title does not become its own row (title hits come from titleNotes)", () => {
    renderView(readyState([hit(N1, [], "title"), hit(N2, [m("_top", "", "needle")], "both")]));
    const items = within(region()).getAllByTestId("search-hit");
    expect(items).toHaveLength(1);
    expect(within(items[0]!).getAllByRole("link")[0]!.querySelector("div")!.textContent).toBe("Second");
  });

  it("forQuery: the state's forQuery is abc (the current text is already abcd): the leading text is trimmed and highlighted per abc", () => {
    const s = `${"x".repeat(18)}0123456789ababc tail`;
    renderView(readyState([hit(N1, [m("_top", "", s)])], { forQuery: "abc", stale: true }));
    const snippet = within(region()).getByTestId("body-match").querySelector(":scope > div:nth-child(3)")!;
    expect(snippet.textContent).toBe("…0123456789ababc tail");
    expect(snippet.querySelector("mark")).toHaveTextContent("abc");
  });

  it("ready, stale, hasMore false: no load-more; the list shows as is", () => {
    renderView(readyState([hit(N1, [m("_top", "", "needle")])], { stale: true, hasMore: false }));
    expect(screen.queryByRole("button", { name: "載入更多" })).not.toBeInTheDocument();
    expect(within(region()).getAllByTestId("search-hit")).toHaveLength(1);
  });

  it("noMatch: no rows, ready, not stale: shown; stale or with title-hit rows: not shown", () => {
    const a = renderView(readyState([]));
    expect(screen.getAllByText("沒有符合搜尋的筆記。")).toHaveLength(1);
    a.unmount();
    const b = renderView(readyState([], { stale: true }));
    expect(screen.queryByText("沒有符合搜尋的筆記。")).not.toBeInTheDocument();
    b.unmount();
    renderView(readyState([]), { titleNotes: [N1] });
    expect(screen.queryByText("沒有符合搜尋的筆記。")).not.toBeInTheDocument();
  });
});

describe("BodySearchView click", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-TW");
    lastLocation = { pathname: "", hash: "", state: null };
    activeId = null;
  });
  const matchLink = (i = 0) => within(region()).getAllByTestId("body-match")[i]!;

  it("clicking a match of another note: pathname is that note, hash #b-<id>, the query is in the navigation state (not in the URL); requestAnchor is not called", () => {
    const anchors = { currentNoteId: null, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
    renderView(readyState([hit(N2, [m("h1", "Intro", "needle")])]), { anchors });
    expect(matchLink()).toHaveAttribute("href", `${canonicalNotePath(N2)}#b-h1`);
    fireEvent.click(matchLink());
    expect(lastLocation).toEqual({ pathname: canonicalNotePath(N2), hash: "#b-h1", state: { kbFind: "needle" } });
    expect(anchors.requestAnchor).not.toHaveBeenCalled();
  });

  it("same note: requestAnchor(id, query) once, hash changes, pathname unchanged", () => {
    const anchors = { currentNoteId: N2.id, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
    renderView(readyState([hit(N2, [m("h1", "Intro", "needle")])]), { anchors });
    fireEvent.click(matchLink());
    expect(anchors.requestAnchor).toHaveBeenCalledTimes(1);
    expect(anchors.requestAnchor).toHaveBeenCalledWith("h1", "needle");
    expect(lastLocation).toMatchObject({ pathname: "/start", hash: "#b-h1" });
  });

  it("the query is forQuery (the text that produced this batch), not the current text", () => {
    const anchors = { currentNoteId: N2.id, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
    renderView(readyState([hit(N2, [m("h1", "Intro", "abc")])], { forQuery: "abc", stale: true }), { anchors });
    fireEvent.click(matchLink());
    expect(anchors.requestAnchor).toHaveBeenCalledWith("h1", "abc");
  });

  it("_top: another note has no hash and the query is in state; the same note calls requestAnchor(_top, query) and does not scrollToTop", () => {
    const other = { currentNoteId: null, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
    const r = renderView(readyState([hit(N2, [m("_top", "", "needle")])]), { anchors: other });
    expect(matchLink()).toHaveAttribute("href", canonicalNotePath(N2));
    fireEvent.click(matchLink());
    expect(lastLocation).toEqual({ pathname: canonicalNotePath(N2), hash: "", state: { kbFind: "needle" } });
    r.unmount();
    const same = { currentNoteId: N2.id, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
    renderView(readyState([hit(N2, [m("_top", "", "needle")])]), { anchors: same });
    fireEvent.click(matchLink());
    expect(same.requestAnchor).toHaveBeenCalledWith("_top", "needle");
    expect(same.scrollToTop).not.toHaveBeenCalled();
    // `_top` in the same note also writes the query into the current history entry's state (replace, no extra entry), so a reload can jump back
    expect(lastLocation).toEqual({ pathname: "/start", hash: "", state: { kbFind: "needle" } });
    expect(lastNavType).toBe("REPLACE"); // no extra history entry
  });

  it("Ctrl + click: no preventDefault, URL unchanged, requestAnchor not called", () => {
    const anchors = { currentNoteId: N2.id, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
    renderView(readyState([hit(N2, [m("h1", "Intro", "needle")])]), { anchors });
    expect(fireEvent.click(matchLink(), { ctrlKey: true })).toBe(true);
    expect(lastLocation).toEqual({ pathname: "/start", hash: "", state: null });
    expect(anchors.requestAnchor).not.toHaveBeenCalled();
  });

  it("clicking a match and clicking a title row both setActiveNoteId", () => {
    const r = renderView(readyState([hit(N2, [m("h1", "Intro", "needle")])]));
    fireEvent.click(matchLink());
    expect(activeId).toBe(N2.id);
    r.unmount();
    activeId = null;
    renderView(readyState([hit(N1, [m("h1", "Intro", "needle")])]));
    fireEvent.click(within(within(region()).getByTestId("search-hit")).getAllByRole("link")[0]!);
    expect(activeId).toBe(N1.id);
  });
  it("several hits in one note: each item carries the right sectionId and kbFind when clicked (navigate for another note / requestAnchor for the same note)", () => {
    const hits = [hit(N2, [m("h1", "A", "needle one"), m("h2", "B", "needle two"), m("_top", "", "needle top")])];
    const expected = [
      { hash: "#b-h1", id: "h1" },
      { hash: "#b-h2", id: "h2" },
      { hash: "", id: "_top" },
    ];
    for (const [i, e] of expected.entries()) {
      const other = renderView(readyState(hits), { anchors: { currentNoteId: null, requestAnchor: vi.fn(), scrollToTop: vi.fn() } });
      fireEvent.click(matchLink(i));
      expect(lastLocation).toEqual({ pathname: canonicalNotePath(N2), hash: e.hash, state: { kbFind: "needle" } });
      other.unmount();
      const anchors = { currentNoteId: N2.id, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
      const same = renderView(readyState(hits), { anchors });
      fireEvent.click(matchLink(i));
      expect(anchors.requestAnchor).toHaveBeenCalledTimes(1);
      expect(anchors.requestAnchor).toHaveBeenCalledWith(e.id, "needle");
      same.unmount();
    }
  });
});

const attachment = (over: Partial<NonNullable<NoteSearchMatchDto["attachment"]>> = {}): NoteSearchMatchDto => ({
  sectionId: "p1", heading: "", snippet: "scanned needle text", attachment: { uploadId: "up1", name: "report.pdf", kind: "page", number: 2, ...over },
});
const reference = (itemId: string, name: string): NoteSearchMatchDto => ({ sectionId: "_refs", heading: "", snippet: name, reference: { itemId, name } });
const referencePart = (itemId: string, name: string, number: number): NoteSearchMatchDto => ({
  sectionId: `p${number}`, heading: "", snippet: "needle in the file", reference: { itemId, name, kind: "page", number },
});
const origins = () => Array.from(screen.getByTestId("sidebar-search-results").querySelectorAll("[data-match-origin]")).map((el) => el.textContent);
const clickLink = (i = 0) => fireEvent.click(within(screen.getByTestId("sidebar-search-results")).getAllByTestId("body-match")[i]!);
const anchorsFor = (currentNoteId: string | null) => ({ currentNoteId, requestAnchor: vi.fn(), scrollToTop: vi.fn() });
const referenceText = (over: Partial<NoteSearchReferenceDto> = {}): NoteSearchMatchDto => ({
  sectionId: `p${over.number ?? 2}`, heading: over.label ?? "", snippet: "scanned needle text",
  reference: { itemId: "i1", name: "minutes.pdf", kind: "page", number: 2, ...over },
});

describe("attachment and reference matches", () => {
  beforeEach(() => {
    lastLocation = { pathname: "", hash: "", state: null };
    lastNavType = "";
    activeId = null;
    setPendingFileTarget(null);
  });

  const kinds: [string, NoteSearchMatchDto, string, string][] = [
    ["page", attachment(), "In attachment “report.pdf”, page 2", "在附件「report.pdf」第 2 頁"],
    ["slide", attachment({ kind: "slide", name: "deck.pptx", number: 3 }), "In attachment “deck.pptx”, slide 3", "在附件「deck.pptx」第 3 張投影片"],
    ["sheet with label", attachment({ kind: "sheet", name: "b.xlsx", number: 1, label: "Budget" }), "In attachment “b.xlsx”, sheet “Budget”", "在附件「b.xlsx」工作表「Budget」"],
    ["sheet without label", attachment({ kind: "sheet", name: "b.xlsx", number: 4 }), "In attachment “b.xlsx”, sheet 4", "在附件「b.xlsx」第 4 個工作表"],
    ["section", attachment({ kind: "section", name: "n.docx", number: 12 }), "In attachment “n.docx”, section 12", "在附件「n.docx」第 12 段"],
  ];

  const textKinds: [string, NoteSearchMatchDto, string, string][] = [
    ["page", referenceText(), "In referenced file “minutes.pdf”, page 2", "在參考資料「minutes.pdf」第 2 頁"],
    ["slide", referenceText({ kind: "slide", name: "deck.pptx", number: 3 }), "In referenced file “deck.pptx”, slide 3", "在參考資料「deck.pptx」第 3 張投影片"],
    ["sheet with label", referenceText({ kind: "sheet", name: "b.xlsx", number: 1, label: "Budget" }), "In referenced file “b.xlsx”, sheet “Budget”", "在參考資料「b.xlsx」工作表「Budget」"],
    ["sheet without label", referenceText({ kind: "sheet", name: "b.xlsx", number: 4 }), "In referenced file “b.xlsx”, sheet 4", "在參考資料「b.xlsx」第 4 個工作表"],
    ["section", referenceText({ kind: "section", name: "n.docx", number: 12 }), "In referenced file “n.docx”, section 12", "在參考資料「n.docx」第 12 段"],
  ];

  it.each(["en", "zh-TW"] as const)("an attachment match shows the file and its part for each kind (%s)", async (lng) => {
    await i18n.changeLanguage(lng);
    for (const [, match, en, zh] of kinds) {
      const r = renderView(readyState([hit(N2, [match])]));
      expect(origins()).toEqual([lng === "en" ? en : zh]);
      const snippet = within(screen.getByTestId("sidebar-search-results")).getByTestId("body-match").querySelector(":scope > div:last-child")!;
      expect(snippet.textContent).toBe("scanned needle text");
      expect(snippet.querySelector("mark")).toHaveTextContent("needle");
      r.unmount();
    }
  });

  it("machine-recognised text is marked, other text is not", async () => {
    await i18n.changeLanguage("zh-TW");
    renderView(readyState([hit(N2, [attachment({ machineRecognized: true }), attachment({ uploadId: "up2" })])]));
    const rows = within(screen.getByTestId("sidebar-search-results")).getAllByTestId("body-match");
    expect(rows[0]!.querySelector("[data-machine-recognized]")).toHaveTextContent("機器辨識");
    expect(rows[0]!.textContent).toContain("第 2 頁 · 機器辨識");
    expect(rows[1]!.querySelector("[data-machine-recognized]")).toBeNull();
  });

  it.each(["en", "zh-TW"] as const)("a referenced file text match shows the file, its part and the snippet for each kind (%s)", async (lng) => {
    await i18n.changeLanguage(lng);
    for (const [, match, en, zh] of textKinds) {
      const r = renderView(readyState([hit(N2, [match])]));
      expect(origins()).toEqual([lng === "en" ? en : zh]);
      const snippet = within(screen.getByTestId("sidebar-search-results")).getByTestId("body-match").querySelector(":scope > div:last-child")!;
      expect(snippet.textContent).toBe("scanned needle text");
      expect(snippet.querySelector("mark")).toHaveTextContent("needle");
      r.unmount();
    }
  });

  it("machine-recognised referenced file text is marked, other text is not; a file name match still has no snippet", async () => {
    await i18n.changeLanguage("en");
    renderView(readyState([hit(N2, [referenceText({ machineRecognized: true }), referenceText({ number: 3 }), reference("i2", "needle.txt")])]));
    const rows = within(screen.getByTestId("sidebar-search-results")).getAllByTestId("body-match");
    expect(rows[0]!.textContent).toContain("page 2 · Machine-recognised");
    expect(rows[1]!.querySelector("[data-machine-recognized]")).toBeNull();
    expect(rows[2]!.querySelectorAll(":scope > div")).toHaveLength(3);
  });

  it("a reference match shows the file name with the keyword marked and no snippet line", async () => {
    await i18n.changeLanguage("en");
    renderView(readyState([hit(N2, [reference("i1", "needle-budget.txt")])]));
    const row = within(screen.getByTestId("sidebar-search-results")).getByTestId("body-match");
    expect(origins()).toEqual(["Referenced file “needle-budget.txt”"]);
    expect(row.querySelector("[data-match-origin] mark")).toHaveTextContent("needle");
    expect(row.querySelectorAll(":scope > div")).toHaveLength(3);
  });

  it("two attachments with the same part, two references and a part of a referenced file render as five rows", async () => {
    await i18n.changeLanguage("en");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const onStatus = vi.fn();
    renderView(
      readyState([hit(N2, [attachment(), attachment({ uploadId: "up2", name: "other.pdf" }), reference("i1", "a.txt"), reference("i2", "b.txt"), referenceText({ itemId: "i1", number: 5 })])]),
      { onStatus },
    );
    expect(within(screen.getByTestId("sidebar-search-results")).getAllByTestId("body-match")).toHaveLength(5);
    expect(origins()).toEqual([
      "In attachment “report.pdf”, page 2",
      "In attachment “other.pdf”, page 2",
      "Referenced file “a.txt”",
      "Referenced file “b.txt”",
      "In referenced file “minutes.pdf”, page 5",
    ]);
    expect(onStatus).toHaveBeenLastCalledWith({ count: 5, more: false });
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("key"))).toEqual([]);
    errors.mockRestore();
  });

  it("an attachment match links to the note without an anchor", () => {
    renderView(readyState([hit(N2, [attachment(), reference("i1", "a.txt")])]));
    for (const link of within(screen.getByTestId("sidebar-search-results")).getAllByTestId("body-match")) expect(link.getAttribute("href")).toBe(canonicalNotePath(N2));
  });

  it("clicking an attachment match of another note navigates without find state and sets the target", () => {
    const setOpen = vi.fn();
    renderView(readyState([hit(N2, [attachment()])]), {
      anchors: anchorsFor(null),
      entry: { pathname: "/start", state: { kbFind: "old" } },
      wrap: (n) => <SidebarDrawerContext.Provider value={{ setOpen, dock: () => {} }}>{n}</SidebarDrawerContext.Provider>,
    });
    clickLink();
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(lastLocation.pathname).toBe(canonicalNotePath(N2));
    expect(lastLocation.hash).toBe("");
    expect(lastLocation.state).toBeNull();
    expect(activeId).toBe(N2.id);
    expect(takePendingFileTarget(N2.id, "upload")).toEqual({ noteId: N2.id, file: { upload: "up1" }, kind: "page", number: 2 });
  });

  it("an attachment match of the open note replaces the entry without scrolling to the top", () => {
    const anchors = anchorsFor(N2.id);
    renderView(readyState([hit(N2, [attachment()])]), { anchors, entry: { pathname: "/start", hash: "#b-h1", state: { kbFind: "old", keep: 1 } } });
    const keyBefore = lastKey;
    clickLink();
    expect(lastNavType).toBe("REPLACE");
    expect(lastKey).not.toBe(keyBefore);
    expect(lastLocation.pathname).toBe("/start");
    expect(lastLocation.hash).toBe("");
    expect(lastLocation.state).toEqual({ keep: 1 });
    expect(anchors.scrollToTop).not.toHaveBeenCalled();
    expect(anchors.requestAnchor).not.toHaveBeenCalled();
    expect(takePendingFileTarget(N2.id, "upload")).toMatchObject({ file: { upload: "up1" }, number: 2 });
  });

  it("a modified click on an attachment match sets no target and keeps the default", () => {
    renderView(readyState([hit(N2, [attachment()])]), { anchors: anchorsFor(null) });
    expect(fireEvent.click(within(screen.getByTestId("sidebar-search-results")).getByTestId("body-match"), { ctrlKey: true })).toBe(true);
    expect(takePendingFileTarget(N2.id, "upload")).toBeNull();
    expect(lastLocation.pathname).toBe("/start");
  });

  it("clicking an attachment or reference match clears the search mark", () => {
    const cleared = vi.fn();
    const off = onSearchMarkClear(cleared);
    renderView(readyState([hit(N2, [attachment(), reference("i1", "a.txt")])]), { anchors: anchorsFor(null) });
    clickLink(0);
    expect(cleared).toHaveBeenCalledTimes(1);
    clickLink(1);
    expect(cleared).toHaveBeenCalledTimes(2);
    off();
  });

  it("a reference match of another note navigates with openReferences state", () => {
    renderView(readyState([hit(N2, [reference("i1", "a.txt")])]), { anchors: anchorsFor(null) });
    clickLink();
    expect(lastLocation.pathname).toBe(canonicalNotePath(N2));
    expect(lastLocation.state).toEqual({ openReferences: true });
    expect(activeId).toBe(N2.id);
  });

  it("a reference match of another note keeps the second note beside the first", () => {
    const pane = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    renderView(readyState([hit(N2, [reference("i1", "a.txt")])]), {
      anchors: anchorsFor(null),
      entry: { pathname: "/start", search: `?pane=${pane}` },
      wrap: (view) => <NoteOpenerHost>{view}</NoteOpenerHost>,
    });
    clickLink();
    expect(lastLocation.pathname).toBe(canonicalNotePath(N2));
    expect(lastSearch).toBe(`?pane=${pane}`);
    expect(lastLocation.state).toEqual({ openReferences: true });
  });

  it("two parts of one referenced file are two rows that name their pages, link to the note without the part's id and set a library target", async () => {
    await i18n.changeLanguage("en");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    renderView(readyState([hit(N2, [m("p1", "", "needle in the note"), referencePart("i1", "a.pdf", 1), referencePart("i1", "a.pdf", 2)])]), { anchors: anchorsFor(null) });
    const links = within(screen.getByTestId("sidebar-search-results")).getAllByTestId("body-match");
    expect(links).toHaveLength(3);
    expect(links.map((l) => l.getAttribute("href"))).toEqual([`${canonicalNotePath(N2)}#b-p1`, canonicalNotePath(N2), canonicalNotePath(N2)]);
    expect(origins()).toEqual(["In referenced file “a.pdf”, page 1", "In referenced file “a.pdf”, page 2"]);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("key"))).toEqual([]);
    errors.mockRestore();
    clickLink(1);
    expect(lastLocation.pathname).toBe(canonicalNotePath(N2));
    expect(lastLocation.hash).toBe("");
    expect(lastLocation.state).toEqual({ openReferences: true });
    expect(takePendingFileTarget(N2.id, "item")).toEqual({ noteId: N2.id, file: { item: "i1" }, kind: "page", number: 1 });
  });

  it("clicking a referenced file text match of another note navigates with openReferences and sets a library target", () => {
    renderView(readyState([hit(N2, [referenceText()])]), { anchors: anchorsFor(null) });
    clickLink();
    expect(lastLocation.pathname).toBe(canonicalNotePath(N2));
    expect(lastLocation.state).toEqual({ openReferences: true });
    expect(takePendingFileTarget(N2.id, "upload")).toBeNull();
    expect(takePendingFileTarget(N2.id, "item")).toEqual({ noteId: N2.id, file: { item: "i1" }, kind: "page", number: 2 });
  });

  it("a referenced file text match of the open note opens References with the target already set", () => {
    let seen: unknown = "unset";
    const openReferences = vi.fn(() => { seen = takePendingFileTarget(N2.id, "item"); });
    const anchors = anchorsFor(N2.id);
    renderView(readyState([hit(N2, [referenceText()])]), {
      anchors,
      page: openNotePage({ noteId: N2.id, openReferences, anchors }),
      entry: { pathname: "/start", state: { kbFind: "old" } },
    });
    clickLink();
    expect(openReferences).toHaveBeenCalledTimes(1);
    expect(seen).toMatchObject({ file: { item: "i1" }, number: 2 });
    expect(lastNavType).toBe("REPLACE");
  });

  it("a referenced file text match of a note other than the open one navigates there, closes the drawer, clears the search mark and marks the note active", () => {
    const openReferences = vi.fn();
    const setOpen = vi.fn();
    const cleared = vi.fn();
    const off = onSearchMarkClear(cleared);
    const anchors = anchorsFor(N1.id);
    renderView(readyState([hit(N2, [referenceText()])]), {
      anchors,
      page: openNotePage({ noteId: N1.id, openReferences, anchors }),
      wrap: (n) => <SidebarDrawerContext.Provider value={{ setOpen, dock: () => {} }}>{n}</SidebarDrawerContext.Provider>,
    });
    clickLink();
    off();
    expect(openReferences).not.toHaveBeenCalled();
    expect(lastLocation.pathname).toBe(canonicalNotePath(N2));
    expect(lastLocation.state).toEqual({ openReferences: true });
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(activeId).toBe(N2.id);
    expect(takePendingFileTarget(N2.id, "item")).toEqual({ noteId: N2.id, file: { item: "i1" }, kind: "page", number: 2 });
  });

  it("a modified click on a referenced file text match sets no target; a file name match clears any target", () => {
    renderView(readyState([hit(N2, [referenceText(), reference("i2", "a.txt")])]), { anchors: anchorsFor(null) });
    expect(fireEvent.click(within(screen.getByTestId("sidebar-search-results")).getAllByTestId("body-match")[0]!, { ctrlKey: true })).toBe(true);
    expect(takePendingFileTarget(N2.id, "item")).toBeNull();
    setPendingFileTarget({ noteId: N2.id, file: { item: "i1" }, kind: "page", number: 2 });
    clickLink(1);
    expect(takePendingFileTarget(N2.id, "item")).toBeNull();
  });

  it("a text match in a library file stored without a name gets a row named as served and a click that sets its target", async () => {
    await i18n.changeLanguage("en");
    const served = "0b4c3a1e-5d6f-4a7b-9c8d-1e2f3a4b5c6d.pdf";
    renderView(readyState([hit(N2, [referenceText({ itemId: "0b4c3a1e-5d6f-4a7b-9c8d-1e2f3a4b5c6d", name: served })])]), { anchors: anchorsFor(null) });
    expect(origins()).toEqual([`In referenced file “${served}”, page 2`]);
    clickLink();
    expect(takePendingFileTarget(N2.id, "item")).toEqual({ noteId: N2.id, file: { item: "0b4c3a1e-5d6f-4a7b-9c8d-1e2f3a4b5c6d" }, kind: "page", number: 2 });
  });

  it("a reference match of the open note calls openReferences and replaces the entry", () => {
    const openReferences = vi.fn();
    const anchors = anchorsFor(N2.id);
    renderView(readyState([hit(N2, [reference("i1", "a.txt")])]), {
      anchors,
      page: openNotePage({ noteId: N2.id, openReferences, anchors }),
      entry: { pathname: "/start", state: { kbFind: "old" } },
    });
    const keyBefore = lastKey;
    clickLink();
    expect(openReferences).toHaveBeenCalledTimes(1);
    expect(lastNavType).toBe("REPLACE");
    expect(lastKey).not.toBe(keyBefore);
    expect(lastLocation.pathname).toBe("/start");
    expect(lastLocation.state).toBeNull();
  });

  it("any other result click clears a waiting target", () => {
    const rows = [hit(N2, [attachment(), m("h1", "Intro", "needle"), reference("i1", "a.txt")])];
    for (const index of [1, 2]) {
      const r = renderView(readyState(rows), { anchors: anchorsFor(null) });
      clickLink(0);
      expect(takePendingFileTarget(N2.id, "upload")).not.toBeNull();
      setPendingFileTarget({ noteId: N2.id, file: { upload: "up1" }, kind: "page", number: 2 });
      clickLink(index);
      expect(takePendingFileTarget(N2.id, "upload")).toBeNull();
      r.unmount();
    }
    const r = renderView(readyState([hit(N1, [m("h1", "Intro", "needle")])], {}), { titleNotes: [N2], anchors: anchorsFor(null) });
    setPendingFileTarget({ noteId: N2.id, file: { upload: "up1" }, kind: "page", number: 2 });
    fireEvent.click(within(screen.getByTestId("sidebar-search-results")).getAllByRole("link")[0]!);
    expect(takePendingFileTarget(N2.id, "upload")).toBeNull();
    r.unmount();
  });
});

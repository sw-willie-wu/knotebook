import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import { canonicalNotePath, type SearchGroupKind, type SearchResultDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { setPendingFileTarget, takePendingFileTarget } from "@/components/file-preview/pending-target";
import { BlockAnchorContext, type BlockAnchorApi } from "@/hooks/block-anchor-context";
import { onSearchMarkClear } from "@/hooks/search-mark";
import { ActiveNoteProvider, useActiveNote } from "@/lib/active-note";
import { OpenNotePagesContext, type OpenNotePage } from "@/lib/note-page-bridge";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { SidebarQueryProvider, useSidebarQuery } from "@/lib/sidebar-query";
import { folderDto } from "@/test/folder-fixtures";
import { NoteOpenerHost } from "@/test/note-opener-host";
import { openNotePage } from "@/test/open-note-page";
import { foundAttachment, foundLibrary, foundNote, group, groupsBody, jsonResponse, lineReply, place, searchNote } from "@/test/search-fixtures";
import { indexFolders } from "../folder-index";
import { GroupedResults, type GroupedResultsProps } from "./GroupedResults";

const LOCATION = { groupIds: new Set<string>(), folders: indexFolders([folderDto({ id: "A", name: "A" })]) };
const N1 = searchNote("n1", "First needle", { folderId: "A" });
const N2 = searchNote("n2", "Second");

let calls: URL[] = [];
let handler: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response> = () => jsonResponse(groupsBody());
beforeEach(async () => {
  await i18n.changeLanguage("en");
  calls = [];
  handler = () => jsonResponse(groupsBody());
  setPendingFileTarget(null);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://x");
    calls.push(url);
    return handler(url, init?.signal);
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

let last = { pathname: "", search: "", hash: "", state: null as unknown, key: "", nav: "" };
let activeId: string | null = null;
let sidebar!: ReturnType<typeof useSidebarQuery>;
function Probe({ activeNote }: { activeNote?: string }) {
  const { pathname, search, hash, state, key } = useLocation();
  const nav = useNavigationType();
  const active = useActiveNote();
  activeId = active.activeNoteId;
  sidebar = useSidebarQuery();
  useEffect(() => void (last = { pathname, search, hash, state, key, nav }));
  const { setActiveNoteId } = active;
  useEffect(() => {
    if (activeNote !== undefined) setActiveNoteId(activeNote);
  }, [activeNote, setActiveNoteId]);
  return null;
}

interface Opts extends Partial<GroupedResultsProps> {
  open?: Pick<OpenNotePage, "noteId"> & Partial<OpenNotePage>;
  entry?: { pathname: string; search?: string; hash?: string; state?: unknown };
  wrap?: (n: ReactNode) => ReactNode;
  activeNote?: string;
}
const setDrawer = vi.fn();
function show(text: string, { open, entry, wrap, activeNote, ...props }: Opts = {}) {
  setDrawer.mockClear();
  const client = new QueryClient();
  const anchors: BlockAnchorApi = open?.anchors ?? { currentNoteId: open?.noteId ?? null, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
  const tree = (query: string, over: Partial<GroupedResultsProps> = {}) => {
    const view = <GroupedResults query={query} debounced={query} notes={[N1, N2]} location={LOCATION} {...props} {...over} />;
    return (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry ?? "/start"]}>
          <ActiveNoteProvider>
            <SidebarQueryProvider>
              <BlockAnchorContext.Provider value={anchors}>
                <OpenNotePagesContext.Provider value={open ? [openNotePage({ anchors, ...open })] : []}>
                  <SidebarDrawerContext.Provider value={{ setOpen: setDrawer, dock: () => {} }}>
                    <Probe activeNote={activeNote} />
                    {wrap ? wrap(view) : view}
                  </SidebarDrawerContext.Provider>
                </OpenNotePagesContext.Provider>
              </BlockAnchorContext.Provider>
            </SidebarQueryProvider>
          </ActiveNoteProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
  const r = render(tree(text));
  return { ...r, anchors, client, update: (query: string, over?: Partial<GroupedResultsProps>) => r.rerender(tree(query, over)) };
}
const region = () => screen.getByRole("region", { name: i18n.t("sidebar.resultsRegion") });
const chip = (name: string) => within(region()).getByRole("button", { name: new RegExp(`^${name}`) });
const kindRegion = (name: string) => within(region()).getByRole("region", { name });
const docs = (within_: HTMLElement = region()) => within(within_).queryAllByTestId("search-hit");
const finds = (...results: SearchResultDto[]) => {
  const kinds = [...new Set(results.map((r) => r.kind))];
  handler = () => jsonResponse(groupsBody(kinds.map((k) => group(k, results.filter((r) => r.kind === k)))));
};
const many = (kind: SearchGroupKind, n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => (kind === "note" ? foundNote(searchNote(`m${from + i}`), [place("needle")]) : foundAttachment(`f${from + i}`, `f${from + i}.pdf`)));

describe("kinds as they come in", () => {
  it("a kind shows as soon as it is done; the others keep a skeleton and no number; the numbers come with the results", async () => {
    let lines!: ReturnType<typeof lineReply>;
    handler = (_url, signal) => (lines = lineReply(signal)).response;
    const onStatus = vi.fn();
    show("needle", { onStatus });
    await waitFor(() => expect(region().querySelectorAll("[data-search-skeleton]")).toHaveLength(3));
    expect(region()).toHaveAttribute("aria-busy", "true");
    expect(chip("Note text")).toHaveAccessibleName("Note text Searching…");
    expect(onStatus).toHaveBeenLastCalledWith("Searching…");
    act(() => lines.group(group("library", [foundLibrary("l1", "report.pdf")])));
    expect(await screen.findByRole("link", { name: /report\.pdf/ })).toBeInTheDocument();
    expect(chip("References")).toHaveAccessibleName("References 1");
    expect(chip("Attachments")).toHaveAccessibleName("Attachments Searching…");
    expect(region().querySelectorAll("[data-search-skeleton]")).toHaveLength(2);
    expect(onStatus).toHaveBeenLastCalledWith("References 1 · Searching…");
    act(() => {
      lines.group(group("note", [foundNote(N1)], { total: 80, nextCursor: "c" }));
      lines.group(group("attachment"));
      lines.done();
    });
    await waitFor(() => expect(region()).toHaveAttribute("aria-busy", "false"));
    expect(onStatus).toHaveBeenLastCalledWith("Note text 80 · Attachments 0 · References 1");
    // A fixed order, and a kind that found nothing has no section.
    expect(within(region()).getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Note text", "References"]);
  });

  it("sending a new search clears the old numbers at once; the old rows stay until the skeleton, 200 ms later", async () => {
    finds(foundNote(N1));
    const { update } = show("needle");
    await waitFor(() => expect(chip("Note text")).toHaveAccessibleName("Note text 1"));
    handler = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    update("needles");
    expect(chip("Note text")).toHaveAccessibleName("Note text Searching…");
    expect(chip("Note text").querySelector("[data-kind-count]")).toBeNull();
    act(() => void vi.advanceTimersByTime(199));
    expect(docs()).toHaveLength(1);
    expect(region().querySelector("[data-search-skeleton]")).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(docs()).toHaveLength(0);
    expect(region().querySelectorAll("[data-search-skeleton]")).toHaveLength(3);
  });

  it("a retry waits its 200 ms too before it shows the skeleton", async () => {
    let fail!: (err: unknown) => void;
    handler = () => new Promise((_, reject) => (fail = reject));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    show("needle");
    act(() => void vi.advanceTimersByTime(200));
    expect(region().querySelector("[data-search-skeleton]")).not.toBeNull();
    await act(async () => fail(new TypeError("network")));
    await act(async () => void vi.advanceTimersByTime(1));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => void vi.advanceTimersByTime(1));
    expect(region()).toHaveAttribute("aria-busy", "true");
    expect(region().querySelector("[data-search-skeleton]")).toBeNull();
    act(() => void vi.advanceTimersByTime(200));
    expect(region().querySelector("[data-search-skeleton]")).not.toBeNull();
  });

  it("while still typing, the last results and numbers stay, and no status is given", async () => {
    finds(foundNote(N1));
    const onStatus = vi.fn();
    const { update } = show("needle", { onStatus });
    await waitFor(() => expect(docs()).toHaveLength(1));
    update("needle x", { debounced: "needle" });
    expect(docs()).toHaveLength(1);
    expect(chip("Note text")).toHaveAccessibleName("Note text 1");
    expect(onStatus).toHaveBeenLastCalledWith(null);
    expect(calls).toHaveLength(1);
  });

  it("a new search starts at the top of the list; the same one again leaves it where it is", async () => {
    finds(foundNote(N1));
    const { update } = show("needle");
    await waitFor(() => expect(docs()).toHaveLength(1));
    const list = docs()[0]!.closest<HTMLElement>(".overflow-y-auto")!;
    list.scrollTop = 50;
    update("needle");
    expect(list.scrollTop).toBe(50);
    update("needles");
    expect(list.scrollTop).toBe(0);
  });

  it("one character left over from the debounce isn't searched", async () => {
    show("ne", { debounced: "n" });
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(calls).toEqual([]);
  });
});

describe("not fully searched, failed, nothing found", () => {
  it("timed out with name matches: the hint, no number, and the name matches below it", async () => {
    handler = () => jsonResponse(groupsBody([group("attachment", [foundAttachment("f1", "needle.pdf")], { timedOut: true })]));
    const onStatus = vi.fn();
    show("needle", { onStatus });
    const section = await waitFor(() => kindRegion("Attachments"));
    expect(within(section).getByText("Search incomplete. Use longer words, or put + before a word.")).toBeInTheDocument();
    expect(docs(section)).toHaveLength(1);
    expect(chip("Attachments")).toHaveAccessibleName("Attachments search incomplete");
    expect(chip("Attachments").querySelector("[data-kind-count]")).toBeNull();
    expect(onStatus).toHaveBeenLastCalledWith("Note text 0 · Attachments search incomplete · References 0");
  });

  it("timed out with nothing: only the hint; the other kinds being empty doesn't turn it into nothing found", async () => {
    handler = () => jsonResponse(groupsBody([group("note", [], { timedOut: true })]));
    show("needle");
    const section = await waitFor(() => kindRegion("Note text"));
    expect(section.textContent).toBe("Note textSearch incomplete. Use longer words, or put + before a word.");
    expect(screen.queryByText("No notes or files match your search.")).toBeNull();
  });

  it("one kind failed: its own words and a button that searches only that kind again; focus stays in the results", async () => {
    handler = () => jsonResponse(groupsBody([group("note", [foundNote(N1)]), group("library", [], { failed: true })]));
    show("needle");
    const again = await screen.findByRole("button", { name: "Try again: References" });
    expect(kindRegion("References")).toHaveTextContent("Search failed.");
    expect(chip("References")).toHaveAccessibleName("References search failed");
    handler = () => jsonResponse({ groups: [group("library", [foundLibrary("l1", "needle.pdf")])], fileText: true });
    again.focus();
    fireEvent.click(again);
    expect(region()).toHaveFocus();
    await waitFor(() => expect(chip("References")).toHaveAccessibleName("References 1"));
    expect(calls[1]!.searchParams.get("kinds")).toBe("library");
    expect(docs()).toHaveLength(2);
  });

  it("the connection cut off halfway: the kinds that didn't come have failed, not found 0", async () => {
    let lines!: ReturnType<typeof lineReply>;
    handler = (_url, signal) => (lines = lineReply(signal)).response;
    show("needle");
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => lines.group(group("note", [foundNote(N1)])));
    await waitFor(() => expect(docs()).toHaveLength(1));
    act(() => lines.cut());
    await waitFor(() => expect(chip("Attachments")).toHaveAccessibleName("Attachments search failed"));
    expect(chip("References")).toHaveAccessibleName("References search failed");
    expect(docs()).toHaveLength(1);
  });

  it.each([
    [429, "Too many searches. Wait a moment and try again."],
    [500, "Search failed."],
  ])("%i: one message for all kinds", async (status, message) => {
    handler = () => jsonResponse({ error: { code: "x", message: "y" } }, status);
    show("needle");
    expect(await screen.findAllByText(message)).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
  });

  it("nothing found anywhere: said once, without the kind buttons", async () => {
    const onStatus = vi.fn();
    show("needle", { onStatus });
    expect(await screen.findByText("No notes or files match your search.")).toBeInTheDocument();
    expect(screen.queryByRole("group")).toBeNull();
    expect(onStatus).toHaveBeenLastCalledWith("No notes or files match your search.");
  });

  it.each([
    ["-needle", "This only says what to leave out. Add a word to look for."],
    ["a b c d e f g h i", "Too many words: up to 8."],
    ["a".repeat(201), "The search text is too long: up to 200 characters."],
  ])("%j: says why, and sends nothing", async (text, message) => {
    show(text);
    expect(screen.getByText(message)).toBeInTheDocument();
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(calls).toEqual([]);
  });
});

describe("the kind buttons", () => {
  it("each turns one kind off and on without a new search; with all off there is a way back", async () => {
    finds(foundNote(N1), foundAttachment("f1", "a.pdf"), foundLibrary("l1", "b.pdf"));
    show("needle");
    await waitFor(() => expect(docs()).toHaveLength(3));
    expect(within(region()).getByRole("group", { name: "Kinds of result to show" })).toBeInTheDocument();
    for (const name of ["Note text", "Attachments", "References"]) expect(chip(name)).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(chip("Note text"));
    expect(chip("Note text")).toHaveAttribute("aria-pressed", "false");
    expect(chip("Note text")).toHaveAccessibleName("Note text 1");
    expect(docs().map((d) => d.dataset.nodeKind)).toEqual(["attachment", "library"]);
    fireEvent.click(chip("Attachments"));
    fireEvent.click(chip("References"));
    expect(screen.getByText("All three kinds are turned off.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Turn all on" }));
    expect(chip("Note text")).toHaveFocus();
    expect(docs()).toHaveLength(3);
    expect(calls).toHaveLength(1);
  });

  it("the choice lasts while there is text, and not after it is cleared", async () => {
    finds(foundNote(N1));
    const { update } = show("needle");
    await waitFor(() => expect(docs()).toHaveLength(1));
    act(() => sidebar.setQuery("needle"));
    fireEvent.click(chip("References"));
    update("needles");
    expect(chip("References")).toHaveAttribute("aria-pressed", "false");
    act(() => sidebar.setQuery(""));
    expect(chip("References")).toHaveAttribute("aria-pressed", "true");
  });

  it("the kinds that are on found nothing, another did: says so instead of nothing found", async () => {
    finds(foundNote(N1));
    show("needle");
    await waitFor(() => expect(docs()).toHaveLength(1));
    fireEvent.click(chip("Note text"));
    expect(screen.getByText("Nothing found in the kinds that are on.")).toBeInTheDocument();
  });

  it("filetype: makes note text not applicable, and says why", async () => {
    finds(foundAttachment("f1", "needle.pdf"));
    show("filetype:pdf needle");
    await waitFor(() => expect(docs()).toHaveLength(1));
    expect(chip("Note text")).toBeDisabled();
    expect(chip("Note text")).toHaveAccessibleName("Note text not applicable");
    expect(screen.getByText("filetype: finds files only, so note text isn't listed.")).toBeInTheDocument();
  });

  it("a site that doesn't read files says that they are found by name only", async () => {
    handler = () => jsonResponse(groupsBody([group("note", [foundNote(N1)])], false));
    show("needle");
    expect(await screen.findByText(/attachments and references are found by file name only/)).toBeInTheDocument();
  });

  it("with a tag filter, says what References lists", async () => {
    finds(foundNote(N1));
    show("needle", { tagIds: ["t1"], tagSpace: { kind: "personal" } });
    expect(await screen.findByText("With a tag filter, References lists only the files those notes reference.")).toBeInTheDocument();
    expect(calls[0]!.searchParams.get("tags")).toBe("t1");
  });
});

describe("rows", () => {
  it("a note: its name, where it is, and one link for each place, with the words marked", async () => {
    finds(foundNote(N1, [place("a needle here"), place(`${"x".repeat(18)}0123456789abNeedle tail`, { sectionId: "h1", heading: "Intro" })]));
    show("needle");
    const doc = await screen.findByTestId("search-hit");
    const [head, first, second] = within(doc).getAllByRole("link");
    expect(head).toHaveAttribute("href", canonicalNotePath(N1));
    expect(head!.textContent).toBe("First needleMy notes › A");
    expect(head!.querySelector("mark")).toHaveTextContent("needle");
    expect(first).toHaveAttribute("href", canonicalNotePath(N1));
    expect(first!.textContent).toBe("a needle here");
    expect(second).toHaveAttribute("href", `${canonicalNotePath(N1)}#b-h1`);
    expect(second!.textContent).toBe("…0123456789abNeedle tail");
    expect(second!.querySelector("mark")).toHaveTextContent("Needle");
    expect(within(doc).queryByRole("button")).toBeNull();
  });

  it.each([
    ["en", ["Page 2", "Slide 3", "Sheet “Budget”", "Sheet 4", "Section 12", "Page 5 · Machine-recognised"], "In note “Second”"],
    ["zh-TW", ["第 2 頁", "第 3 張投影片", "工作表「Budget」", "第 4 個工作表", "第 12 段", "第 5 頁 · 機器辨識"], "在筆記〈Second〉"],
  ])("a file's places say which part they are in (%s)", async (lng, labels, where) => {
    await i18n.changeLanguage(lng);
    const parts = [
      { part: { kind: "page", number: 2 } },
      { part: { kind: "slide", number: 3 } },
      { part: { kind: "sheet", number: 1, label: "Budget" } },
      { part: { kind: "sheet", number: 4 } },
      { part: { kind: "section", number: 12 } },
      { part: { kind: "page", number: 5 }, machineRecognized: true as const },
    ] as const;
    // Two results, as only the first three places of one show.
    finds(...[parts.slice(0, 3), parts.slice(3)].map((some, i) => foundAttachment(`f${i}`, "a.bin", some.map((p) => place("needle", p)), { noteId: "n2", noteTitle: "Second" })));
    show("needle");
    await waitFor(() => expect(docs()).toHaveLength(2));
    expect([...region().querySelectorAll("[data-match-origin]")].map((e) => e.textContent)).toEqual(labels);
    expect(docs()[0]!).toHaveTextContent(where);
  });

  it("a snippet is cut around the word it was found by, not a single character that comes first", async () => {
    finds(foundNote(N1, [place("b and a good deal of other text before the vitamin table")]));
    show("vitamin b");
    const hit = await screen.findByTestId("body-match");
    expect(hit).toHaveTextContent("… before the vitamin table");
  });

  it("an image has no page number, only that its text was recognised by machine", async () => {
    finds(foundAttachment("f1", "scan.png", [place("needle", { part: { kind: "page", number: 1 }, machineRecognized: true })], { mime: "image/png" }));
    show("needle");
    await waitFor(() => expect(region().querySelector("[data-match-origin]")).toHaveTextContent(/^Machine-recognised$/));
    expect(docs()[0]!.querySelector('[data-icon="image"]')).not.toBeNull();
  });

  it("where a library file is: personal space, a group, or the note it was reached through", async () => {
    finds(
      foundLibrary("l1", "a.pdf"),
      foundLibrary("l2", "b.pdf", [], { space: { kind: "group", id: "g1", name: "Workshop" } }),
      foundLibrary("l3", "c.pdf", [], { space: null, viaNote: { id: "n2", title: "Second", path: "/@alice/slug-n2" } }),
    );
    show("needle");
    await waitFor(() => expect(docs()).toHaveLength(3));
    expect(docs().map((d) => d.textContent)).toEqual(["a.pdfPersonal space", "b.pdfGroups › Workshop", "c.pdfIn note “Second”"]);
  });

  it("uses the sidebar's own name for a note, and drops a note that has left the sidebar since; one it never had stays", async () => {
    const stranger = searchNote("n9", "Shared just now");
    finds(foundNote({ ...N1, title: "Old name" }), foundNote(N2), foundNote(stranger), foundAttachment("f1", "a.pdf", [], { noteId: "n2" }));
    const { update } = show("needle");
    await waitFor(() => expect(docs()).toHaveLength(4));
    expect(screen.queryByText("Old name")).toBeNull();
    update("needle", { notes: [N1] });
    expect(docs().map((d) => d.dataset.nodeId)).toEqual(["n1", "n9"]);
  });

  it("the open note is marked at its name, and the place clicked last is marked instead", async () => {
    finds(foundNote(N1, [place("needle one"), place("needle two", { sectionId: "h1" })]), foundNote(N2, [place("needle")]));
    show("needle", { activeNote: "n1" });
    await waitFor(() => expect(docs()).toHaveLength(2));
    const [head, , second] = within(docs()[0]!).getAllByRole("link");
    expect(head).toHaveAttribute("aria-current", "page");
    expect(head!.className).toContain("bg-brand-soft text-brand-on-soft");
    expect(region().querySelectorAll("[aria-current]")).toHaveLength(1);
    fireEvent.click(second!);
    expect(second!.className).toContain("bg-brand-soft text-brand-on-soft");
    expect(head!.className).not.toContain("bg-brand-soft text-brand-on-soft");
    expect(head).toHaveAttribute("aria-current", "page");
  });
});

describe("showing more", () => {
  it("10 of each kind at first, 20 with one kind on, then 20 more from the next page, and back", async () => {
    handler = (url) =>
      jsonResponse(url.searchParams.has("cursor") ? { groups: [group("note", many("note", 20, 20), { total: 50, nextCursor: "c2" })], fileText: true } : groupsBody([group("note", many("note", 20), { total: 50, nextCursor: "c1" }), group("library", [foundLibrary("l1", "x.pdf")])]));
    show("needle");
    const section = await waitFor(() => kindRegion("Note text"));
    expect(docs(section)).toHaveLength(10);
    const more = within(section).getByRole("button", { name: "40 more notes" });
    fireEvent.click(chip("References"));
    fireEvent.click(chip("Attachments"));
    expect(docs(section)).toHaveLength(20);
    expect(more).toHaveTextContent("30 more notes");
    fireEvent.click(more);
    await waitFor(() => expect(docs(section)).toHaveLength(40));
    expect(calls[1]!.searchParams.get("cursor")).toBe("c1");
    expect(more).toHaveTextContent("10 more notes");
    fireEvent.click(within(section).getByRole("button", { name: "Show less: Note text" }));
    expect(docs(section)).toHaveLength(20);
    expect(more).toHaveFocus();
    expect(within(section).queryByRole("button", { name: /^Show less/ })).toBeNull();
  });

  it("rows already at hand show without asking the server", async () => {
    finds(...many("attachment", 15), foundNote(N1));
    show("needle");
    const section = await waitFor(() => kindRegion("Attachments"));
    fireEvent.click(within(section).getByRole("button", { name: "5 more files" }));
    expect(docs(section)).toHaveLength(15);
    expect(calls).toHaveLength(1);
  });

  it("the button that brought the last of a list hands the focus to the one that shortens it", async () => {
    finds(...many("attachment", 15), foundNote(N1));
    show("needle");
    const section = await waitFor(() => kindRegion("Attachments"));
    const more = within(section).getByRole("button", { name: "5 more files" });
    more.focus();
    fireEvent.click(more);
    expect(within(section).getByRole("button", { name: "Show less: Attachments" })).toHaveFocus();
  });

  it("the focus stays where it was moved to while the last page was loading", async () => {
    let answer!: (r: Response) => void;
    handler = (url) => (url.searchParams.has("cursor") ? new Promise((resolve) => (answer = resolve)) : jsonResponse(groupsBody([group("attachment", many("attachment", 10), { total: 12, nextCursor: "c1" }), group("note", [foundNote(N1)])])));
    show("needle");
    const more = await screen.findByRole("button", { name: "2 more files" });
    more.focus();
    fireEvent.click(more);
    await waitFor(() => expect(calls).toHaveLength(2));
    chip("Note text").focus();
    await act(async () => answer(jsonResponse({ groups: [group("attachment", many("attachment", 2, 10), { total: 12 })], fileText: true })));
    await waitFor(() => expect(docs(kindRegion("Attachments"))).toHaveLength(12));
    expect(chip("Note text")).toHaveFocus();
  });

  it("a page that lost a note to the sidebar's list doesn't take a press of the button to fill up", async () => {
    handler = (url) => jsonResponse(url.searchParams.has("cursor") ? { groups: [group("note", many("note", 20, 10), { total: 60, nextCursor: "c2" })], fileText: true } : groupsBody([group("note", [foundNote(N1), ...many("note", 9)], { total: 60, nextCursor: "c1" })]));
    const { update } = show("needle");
    await waitFor(() => expect(docs()).toHaveLength(10));
    update("needle", { notes: [N2] });
    await waitFor(() => expect(docs()).toHaveLength(9));
    fireEvent.click(screen.getByRole("button", { name: "50 more notes" }));
    await waitFor(() => expect(docs()).toHaveLength(29));
    expect(screen.getByRole("button", { name: "Show less: Note text" })).toBeInTheDocument();
  });

  it("a list that was opened is short again in the next search, also when the same results come back", async () => {
    finds(...many("attachment", 15), foundNote(N1));
    const { update } = show("needle");
    fireEvent.click(await screen.findByRole("button", { name: "5 more files" }));
    expect(docs(kindRegion("Attachments"))).toHaveLength(15);
    update("needles");
    await waitFor(() => expect(calls).toHaveLength(2));
    await waitFor(() => expect(region()).toHaveAttribute("aria-busy", "false"));
    expect(docs(kindRegion("Attachments"))).toHaveLength(10);
  });

  it("a page that didn't come: the rows stay, it says so, and the same button asks again", async () => {
    let fail = true;
    handler = (url) => {
      if (!url.searchParams.has("cursor")) return jsonResponse(groupsBody([group("note", many("note", 20), { total: 25, nextCursor: "c1" })]));
      return jsonResponse({ groups: [fail ? group("note", [], { timedOut: true, nextCursor: "c1" }) : group("note", many("note", 5, 20), { total: 25 })], fileText: true });
    };
    show("needle");
    await waitFor(() => expect(docs()).toHaveLength(10));
    fireEvent.click(chip("References"));
    fireEvent.click(chip("Attachments"));
    fireEvent.click(screen.getByRole("button", { name: "5 more notes" }));
    expect(await screen.findByText("Search incomplete. Try again.")).toBeInTheDocument();
    expect(docs()).toHaveLength(20);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "5 more notes" }));
    await waitFor(() => expect(docs()).toHaveLength(25));
    expect(screen.queryByText("Search incomplete. Try again.")).toBeNull();
    expect(screen.queryByRole("button", { name: /more note/ })).toBeNull();
  });

  it("the places of one file: three at first, the rest on request, with the file's name in the button", async () => {
    const at = (n: number) => place(`needle ${n}`, { sectionId: `p${n}`, part: { kind: "page", number: n } });
    handler = (url) =>
      jsonResponse(url.pathname === "/api/search/places" ? { places: [at(4), at(5)], nextCursor: null } : groupsBody([group("attachment", [foundAttachment("f1", "a.pdf", [at(1), at(2), at(3)], { placeCount: 5, nextPlaces: "p3" })])]));
    show("needle");
    fireEvent.click(await screen.findByRole("button", { name: "2 more places: a.pdf" }));
    await waitFor(() => expect(within(region()).getAllByTestId("body-match")).toHaveLength(5));
    expect(Object.fromEntries(calls[1]!.searchParams)).toMatchObject({ kind: "attachment", id: "f1", cursor: "p3" });
    const less = screen.getAllByRole("button", { name: "Show less: a.pdf" });
    expect(less).toHaveLength(2); // beside the name, which stays in view, and at the end
    fireEvent.click(less[0]!);
    expect(within(region()).getAllByTestId("body-match")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "2 more places: a.pdf" })).toHaveFocus();
  });
});

describe("clicking a result", () => {
  const link = async (i: number) => (await waitFor(() => within(docs()[0]!).getAllByRole("link")))[i]!;

  it("a place in another note: goes to its section, with the search in the navigation state", async () => {
    finds(foundNote(N2, [place("needle", { sectionId: "h1" })]));
    const { anchors } = show("needle");
    fireEvent.click(await link(1));
    expect(last).toMatchObject({ pathname: canonicalNotePath(N2), hash: "#b-h1", state: { kbFind: "needle" } });
    expect(anchors.requestAnchor).not.toHaveBeenCalled();
    expect(activeId).toBe("n2");
    expect(setDrawer).toHaveBeenCalledWith(false);
  });

  it("a place in the open note: asks the note to go there", async () => {
    finds(foundNote(N2, [place("needle", { sectionId: "h1" }), place("needle")]));
    const { anchors } = show("needle", { open: { noteId: "n2" } });
    fireEvent.click(await link(1));
    expect(anchors.requestAnchor).toHaveBeenLastCalledWith("h1", "needle");
    fireEvent.click(await link(2));
    expect(anchors.requestAnchor).toHaveBeenLastCalledWith("_top", "needle");
    expect(last.pathname).toBe("/start");
  });

  it("a note's name: opens it at the top, without the search, and drops a waiting file", async () => {
    finds(foundNote(N2, [place("needle", { sectionId: "h1" })]));
    setPendingFileTarget({ noteId: "n2", file: { upload: "f1" }, kind: "page", number: 2 });
    show("needle");
    fireEvent.click(await link(0));
    expect(last).toMatchObject({ pathname: canonicalNotePath(N2), hash: "", state: null });
    expect(activeId).toBe("n2");
    expect(setDrawer).toHaveBeenCalledWith(false);
    expect(takePendingFileTarget("n2", "upload")).toBeNull();
  });

  it("the name of the note one is at replaces the history entry, as a link does", async () => {
    finds(foundNote(N2));
    show("needle", { entry: { pathname: canonicalNotePath(N2), state: { kbFind: "needle" } } });
    const { key } = last;
    fireEvent.click(await link(0));
    expect(last).toMatchObject({ pathname: canonicalNotePath(N2), state: null, nav: "REPLACE" });
    expect(last.key).not.toBe(key);
  });

  it("with a second note beside, a note's name keeps it there", async () => {
    const pane = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    finds(foundNote(N2));
    show("needle", { entry: { pathname: "/start", search: `?pane=${pane}` }, wrap: (view) => <NoteOpenerHost>{view}</NoteOpenerHost> });
    fireEvent.click(await link(0));
    expect(last).toMatchObject({ pathname: canonicalNotePath(N2), search: `?pane=${pane}` });
  });

  it("a place in an attachment: opens its note with the part waiting, and clears the search mark", async () => {
    const cleared = vi.fn();
    const off = onSearchMarkClear(cleared);
    finds(foundAttachment("f1", "a.pdf", [place("needle", { part: { kind: "page", number: 2 } })], { noteId: "n2", notePath: canonicalNotePath(N2) }));
    show("needle", { entry: { pathname: "/start", state: { kbFind: "old" } } });
    expect(await link(1)).toHaveAttribute("href", canonicalNotePath(N2));
    fireEvent.click(await link(1));
    off();
    expect(last).toMatchObject({ pathname: canonicalNotePath(N2), hash: "", state: null });
    expect(takePendingFileTarget("n2", "upload")).toEqual({ noteId: "n2", file: { upload: "f1" }, kind: "page", number: 2 });
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(setDrawer).toHaveBeenCalledWith(false);
  });

  it("an attachment's name in the open note: only brings it into view, in the same history entry", async () => {
    finds(foundAttachment("f1", "a.pdf", [], { noteId: "n2", notePath: canonicalNotePath(N2) }));
    const { anchors } = show("needle", { open: { noteId: "n2" }, entry: { pathname: "/start", hash: "#b-h1", state: { kbFind: "old", keep: 1 } } });
    const head = await link(0);
    const { key } = last;
    fireEvent.click(head);
    expect(last).toMatchObject({ pathname: "/start", hash: "", state: { keep: 1 }, nav: "REPLACE" });
    expect(last.key).not.toBe(key);
    expect(anchors.scrollToTop).not.toHaveBeenCalled();
    expect(takePendingFileTarget("n2", "upload")).toEqual({ noteId: "n2", file: { upload: "f1" } });
  });

  it("a library file of one's own space: a link to the file at its page, which leaves the note and the drawer alone", async () => {
    finds(foundLibrary("l1", "a.pdf", [place("needle", { part: { kind: "page", number: 7 } })]));
    show("needle");
    const [head, page] = [await link(0), await link(1)];
    expect(head).toHaveAttribute("href", "/api/space-items/l1/file");
    expect(page.getAttribute("href")).toMatch(/^\/api\/space-items\/l1\/file#page=7/);
    expect(page).toHaveAttribute("data-file-preview-name", "a.pdf");
    expect(page).toHaveAttribute("target", "_blank");
    expect(setDrawer).not.toHaveBeenCalled();
  });

  it("a library file reached through a note: opens that note's References with the part waiting", async () => {
    finds(foundLibrary("l1", "a.pdf", [place("needle", { part: { kind: "page", number: 7 } })], { space: null, viaNote: { id: "n2", title: "Second", path: canonicalNotePath(N2) } }));
    show("needle");
    fireEvent.click(await link(1));
    expect(last).toMatchObject({ pathname: canonicalNotePath(N2), state: { openReferences: true } });
    expect(takePendingFileTarget("n2", "item")).toEqual({ noteId: "n2", file: { item: "l1" }, kind: "page", number: 7 });
  });

  it("the same when that note is open: its References open with the part already waiting", async () => {
    let seen: unknown;
    const openReferences = vi.fn(() => void (seen = takePendingFileTarget("n2", "item")));
    finds(foundLibrary("l1", "a.pdf", [], { space: null, viaNote: { id: "n2", title: "Second", path: canonicalNotePath(N2) } }));
    show("needle", { open: { noteId: "n2", openReferences } });
    fireEvent.click(await link(0));
    expect(seen).toEqual({ noteId: "n2", file: { item: "l1" } });
    expect(last).toMatchObject({ pathname: "/start", nav: "REPLACE" });
  });

  it("a click with Ctrl is left to the browser", async () => {
    finds(foundAttachment("f1", "a.pdf", [place("needle")], { noteId: "n2" }));
    show("needle");
    expect(fireEvent.click(await link(1), { ctrlKey: true })).toBe(true);
    expect(takePendingFileTarget("n2", "upload")).toBeNull();
    expect(last.pathname).toBe("/start");
  });
});

import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { canonicalNotePath, type GroupDto, type NoteDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ActiveNoteProvider, useActiveNote } from "@/lib/active-note";
import { adminRole, EDITOR_PERMS, groupDto, OWNER_PERMS } from "@/test/fixtures";
import { SearchResults, highlightTitle } from "./SearchResults";
import { FOLDER_LIST_EMPTY, folderDto } from "@/test/folder-fixtures";
import { foundNote, group, groupsBody, jsonResponse, place } from "@/test/search-fixtures";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

function fakeResponse(ok: boolean, status: number, body?: unknown): Response {
  return {
    ok,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

function note(id: string, title: string, over: Partial<NoteDto> = {}): NoteDto {
  return {
    id,
    title,
    ownerId: "u1",
    role: "owner",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    slug: `slug-${id}`,
    slugIsCustom: false,
    prevSlug: null,
    ownerHandle: "owner-one",
    lastEdited: null,
    group: null,
    groupId: null,
    folderId: null,
    permissions: OWNER_PERMS,
    ...over,
  };
}

const GROUP_A: GroupDto = groupDto({ id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", name: "Workshop A" }, adminRole());

const ALPHA_PLAN = note("n1", "Alpha Plan");
const ALPHA_GROUP = note("n2", "Alpha Group", {
  ownerId: null,
  ownerHandle: null,
  role: "editor",
  groupId: GROUP_A.id,
  group: { id: GROUP_A.id, name: GROUP_A.name },
  permissions: EDITOR_PERMS,
});
const ALPHA_SHARED = note("n3", "alpha shared", {
  ownerId: "u9",
  role: "editor",
  ownerHandle: "owner-nine",
  permissions: EDITOR_PERMS,
});
const BETA = note("n4", "Beta");
const FIXTURE = [ALPHA_PLAN, ALPHA_GROUP, ALPHA_SHARED, BETA];

const EMPTY_SEARCH = () => jsonResponse(groupsBody());
let searchHandler: (url: string) => Response | Promise<Response> = EMPTY_SEARCH;
let searchUrls: string[] = [];

function stubFetch(notes: NoteDto[] | "pending" | "error", groups: GroupDto[] = [GROUP_A]) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/search/groups?")) {
        searchUrls.push(url);
        return Promise.resolve(searchHandler(url));
      }
      if (url === "/api/folders") return Promise.resolve(new Response(JSON.stringify(FOLDER_LIST_EMPTY), { status: 200, headers: { "Content-Type": "application/json" } }));
      if (url === "/api/notes" && method === "GET") {
        if (notes === "pending") return new Promise(() => {});
        if (notes === "error") return Promise.resolve(fakeResponse(false, 500, { error: "internal" }));
        return Promise.resolve(fakeResponse(true, 200, notes));
      }
      if (url === "/api/groups" && method === "GET") return Promise.resolve(fakeResponse(true, 200, groups));
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }),
  );
}

function SetActive({ id }: { id: string }) {
  const { setActiveNoteId } = useActiveNote();
  useEffect(() => {
    setActiveNoteId(id);
  }, [id, setActiveNoteId]);
  return null;
}

function renderResults(query: string, activeId?: string) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ActiveNoteProvider>
          {activeId !== undefined && <SetActive id={activeId} />}
          <SearchResults query={query} />
        </ActiveNoteProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Gets a result row link by `^title` (its accessible name is "title location"). */
function rowLink(title: string): HTMLElement {
  return screen.getByRole("link", { name: new RegExp("^" + escapeRe(title)) });
}

describe("SearchResults with one character: titles only", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("flat results, server order, location line and result count", async () => {
    stubFetch(FIXTURE);
    renderResults("p");
    await screen.findByRole("link", { name: /^Alpha Plan/ });
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items.map((li) => li.querySelector("div:nth-child(1)")?.textContent)).toEqual([
      "Alpha Plan",
      "Alpha Group",
      "alpha shared",
    ]);
    expect(items.map((li) => li.querySelector("div:nth-child(2)")?.textContent)).toEqual([
      "My notes",
      "Groups › Workshop A",
      "Shared with me · Editor",
    ]);
    expect(screen.getByRole("status")).toHaveTextContent("3 title matches");
  });

  it("with only one result it says 1 result", async () => {
    stubFetch(FIXTURE);
    renderResults("b");
    await screen.findByRole("link", { name: /^Beta/ });
    expect(screen.getByRole("status").textContent).toMatch(/\b1 title match$/);
  });

  it("result count in zh-TW", async () => {
    await i18n.changeLanguage("zh-TW");
    stubFetch(FIXTURE);
    renderResults("p");
    await screen.findByRole("link", { name: /^Alpha Plan/ });
    expect(screen.getByRole("status")).toHaveTextContent("標題符合 · 3 篇");
  });

  it("marks only the first hit, keeps the original case, and the title text is complete", async () => {
    stubFetch([note("s1", "Has A Slug")]);
    renderResults("a");
    const link = await screen.findByRole("link", { name: /^Has A Slug/ });
    const marks = link.querySelectorAll("mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveClass("bg-search-highlight");
    expect(link.querySelector("div")?.textContent).toBe("Has A Slug");
  });

  it("a title whose length changes after toLowerCase is still listed, with no mark and the full title", async () => {
    stubFetch([note("s1", "İstanbul notes")]);
    renderResults("n");
    const link = await screen.findByRole("link", { name: /^İstanbul notes/ });
    expect(link.querySelector("mark")).toBeNull();
    expect(link.querySelector("div")?.textContent).toBe("İstanbul notes");
  });

  it("the character is matched literally", async () => {
    stubFetch([note("s1", "x (y)"), note("s2", "axb")]);
    renderResults("(");
    await screen.findByRole("link", { name: /^x \(y\)/ });
    expect(screen.queryByRole("link", { name: /^axb/ })).not.toBeInTheDocument();
  });

  it("no hit: 0 results, the hint is visible, no listitem", async () => {
    stubFetch(FIXTURE);
    renderResults("z");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("0 title matches"));
    expect(await screen.findByText("No notes match your search.")).toBeVisible();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("no kebab, href is canonicalNotePath, the accessible name includes the location, aria-current and optimistic active", async () => {
    stubFetch(FIXTURE);
    renderResults("p", ALPHA_PLAN.id);
    await screen.findByRole("link", { name: /^Alpha Plan/ });
    expect(screen.queryAllByRole("button", { name: /^Note actions for/ })).toHaveLength(0);
    expect(rowLink("Alpha Plan")).toHaveAttribute("href", canonicalNotePath(ALPHA_PLAN));
    expect(rowLink("Alpha Group")).toHaveAttribute("href", canonicalNotePath(ALPHA_GROUP));
    expect(screen.getByRole("link", { name: "Alpha Group Groups › Workshop A" })).toBeInTheDocument();

    await waitFor(() => expect(rowLink("Alpha Plan")).toHaveAttribute("aria-current", "page"));
    expect(rowLink("Alpha Group")).not.toHaveAttribute("aria-current");
    expect(rowLink("alpha shared")).not.toHaveAttribute("aria-current");

    fireEvent.click(rowLink("alpha shared"));
    await waitFor(() => expect(rowLink("alpha shared")).toHaveAttribute("aria-current", "page"));
    expect(document.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  });

  it("notes pending: Loading...; 500: role=alert", async () => {
    stubFetch("pending");
    const first = renderResults("a");
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-search")).toHaveClass("flex-1");
    first.unmount();
    vi.unstubAllGlobals();

    stubFetch("error");
    renderResults("a");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-search")).toHaveClass("flex-1");
  });

  it("long title: the title and location elements truncate, the link has min-w-0", async () => {
    stubFetch([note("s1", "L".repeat(120))]);
    renderResults("l");
    const link = await screen.findByRole("link");
    expect(link).toHaveClass("min-w-0");
    const lines = link.querySelectorAll("div");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toHaveClass("truncate");
    expect(within(link).getByText("My notes")).toHaveClass("truncate");
  });
});

describe("SearchResults x folder path", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a search hit on p2: the second line shows the folder path, with the same title text", async () => {
    const p2 = note("p2", "Deep note", { folderId: "A1" });
    const folders = [folderDto({ id: "A", name: "A" }), folderDto({ id: "A1", name: "A1", parentId: "A" })];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/folders") return Promise.resolve(new Response(JSON.stringify({ folders }), { status: 200, headers: { "Content-Type": "application/json" } }));
        if (url === "/api/notes") return Promise.resolve(fakeResponse(true, 200, [p2]));
        if (url === "/api/groups") return Promise.resolve(fakeResponse(true, 200, []));
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    renderResults("d");
    await waitFor(() => expect(screen.getByTitle("My notes › A › A1")).toHaveTextContent("My notes › A › A1"));
  });
});

describe("SearchResults with more than one character", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    searchUrls = [];
    searchHandler = EMPTY_SEARCH;
  });
  afterEach(() => {
    vi.useRealTimers();
    searchHandler = EMPTY_SEARCH;
  });
  const qOf = (url: string) => new URL(url, "http://x").searchParams.get("q");

  /** lazy is a module-level singleton: mount once with real timers first so the later fake-timer cases do not have to wait for the chunk. */
  async function warmLazy() {
    stubFetch(FIXTURE);
    const r = renderResults("warmup");
    await screen.findByRole("region", { name: "Search results" });
    r.unmount();
    searchUrls = [];
  }

  function renderControlled(initial: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (q: string) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ActiveNoteProvider>
            <SearchResults query={q} />
          </ActiveNoteProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const r = render(tree(initial));
    return { ...r, setQuery: (q: string) => r.rerender(tree(q)) };
  }

  it("only what the server found is listed, and the one status line, for screen readers only, says how much", async () => {
    stubFetch(FIXTURE);
    searchHandler = () => jsonResponse(groupsBody([group("note", [foundNote(BETA, [place("alpha one")])])]));
    renderResults("alpha");
    expect(await screen.findByRole("link", { name: /^Beta/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Alpha Plan/ })).toBeNull();
    const status = within(screen.getByTestId("sidebar-search")).getByRole("status");
    expect(status).toHaveTextContent("Note text 1 · Attachments 0 · References 0");
    expect(status).toHaveClass("sr-only");
    expect(status.closest(".overflow-y-auto")).toBeNull();
  });

  it("debounce: a -> ab -> abc -> abcd 100 ms apart, then advancing past 300 ms: the search is sent once with q=abcd", async () => {
    await warmLazy();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = renderControlled("a");
    await screen.findByRole("status");
    for (const q of ["ab", "abc", "abcd"]) {
      r.setQuery(q);
      await act(async () => vi.advanceTimersByTime(100));
    }
    await act(async () => vi.advanceTimersByTime(300));
    await waitFor(() => expect(searchUrls.length).toBe(1));
    await act(async () => vi.advanceTimersByTime(400));
    expect(searchUrls.map(qOf)).toEqual(["abcd"]);
  });

  it("remount does not resend: abcd comes back -> a (lazy unmounts) -> ab within 100 ms (remount) -> advancing past 300 ms: only one more request, q=ab", async () => {
    await warmLazy();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = renderControlled("abcd");
    await waitFor(() => expect(searchUrls.map(qOf)).toEqual(["abcd"]));
    await screen.findByText("No notes or files match your search.", { selector: "[data-testid=sidebar-search-results] *" });
    r.setQuery("a");
    expect(screen.queryByTestId("sidebar-search-results")).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTime(50));
    r.setQuery("ab");
    await act(async () => vi.advanceTimersByTime(50));
    expect(searchUrls.map(qOf)).toEqual(["abcd"]);
    await act(async () => vi.advanceTimersByTime(300));
    await waitFor(() => expect(searchUrls.map(qOf)).toEqual(["abcd", "ab"]));
    await act(async () => vi.advanceTimersByTime(400));
    expect(searchUrls.map(qOf)).toEqual(["abcd", "ab"]);
  });
});

describe("highlightTitle", () => {
  it("not found, or lowercasing changes the length: returns the original string", () => {
    expect(highlightTitle("Beta", ["zz"])).toBe("Beta");
    expect(highlightTitle("İstanbul", ["stan"])).toBe("İstanbul");
  });

  it("two hits: only the first is marked, original case kept", () => {
    const { container } = render(<>{highlightTitle("Alpha alpha", ["alpha"])}</>);
    const marks = container.querySelectorAll("mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent("Alpha");
    expect(marks[0].previousSibling).toBeNull();
    expect(container.textContent).toBe("Alpha alpha");
    expect(marks[0].nextSibling?.textContent).toBe(" alpha");
  });

  it("#399 several keywords: the first hit of each is marked in text order; overlapping hits merge into one mark", () => {
    const { container } = render(<>{highlightTitle("Deploy to Prod tonight", ["prod", "deploy"])}</>);
    expect(Array.from(container.querySelectorAll("mark")).map((m) => m.textContent)).toEqual(["Deploy", "Prod"]);
    expect(container.textContent).toBe("Deploy to Prod tonight");
    const merged = render(<>{highlightTitle("database", ["data", "tab"])}</>);
    expect(Array.from(merged.container.querySelectorAll("mark")).map((m) => m.textContent)).toEqual(["datab"]);
  });
});

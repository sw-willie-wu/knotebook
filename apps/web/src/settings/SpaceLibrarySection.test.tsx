import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { FileTextStateDto, SpaceFileDto, SpaceItemDto, SpaceLinkDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { chooseOption } from "@/test/ui-select";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { SpaceLibrarySection } from "./SpaceLibrarySection";

function fileItem(over: Partial<SpaceFileDto> = {}): SpaceFileDto {
  return { id: "f1", kind: "file", fileName: "plan.pdf", mime: "application/pdf", size: 2048, createdAt: "2026-01-02T00:00:00.000Z", createdByHandle: "alice", canDelete: true, ...over };
}
function linkItem(over: Partial<SpaceLinkDto> = {}): SpaceLinkDto {
  return { id: "l1", kind: "link", url: "https://example.org/a", title: "Example", createdAt: "2026-01-02T00:00:00.000Z", createdByHandle: "bob", canDelete: true, ...over };
}

function json(status: number, body?: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)) } as unknown as Response;
}

type Call = { method: string; url: string; body: unknown };

function stub(handler: (call: Call) => Response | null) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        method: (init?.method ?? "GET").toUpperCase(),
        url: String(input),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return Promise.resolve(handler(call) ?? json(404, { error: { code: "not_found", message: "x" } }));
    }),
  );
  return calls;
}

function renderSection(space: Parameters<typeof SpaceLibrarySection>[0]["space"] = { kind: "user" }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <SpaceLibrarySection space={space} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

const list = (items: SpaceItemDto[]) => json(200, { items, nextCursor: null });

beforeEach(async () => {
  await i18n.changeLanguage("en");
  dismissAllToasts();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SpaceLibrarySection", () => {
  it("files tab filters, searches and sorts via query params", async () => {
    const calls = stub((c) => (c.url.startsWith("/api/spaces/me/items?") ? list([fileItem()]) : null));
    renderSection();
    expect(await screen.findByText("plan.pdf")).toBeInTheDocument();
    expect(calls.map((c) => c.url)).toContain("/api/spaces/me/items?kind=file&sort=created");

    await chooseOption(screen.getByRole("combobox", { name: "Type" }), "Images");
    await waitFor(() => expect(calls.map((c) => c.url)).toContain("/api/spaces/me/items?kind=file&sort=created&type=image"));

    await chooseOption(screen.getByRole("combobox", { name: "Sort by" }), "Largest first");
    await waitFor(() => expect(calls.map((c) => c.url)).toContain("/api/spaces/me/items?kind=file&sort=size&type=image"));

    fireEvent.change(screen.getByRole("searchbox", { name: "Search files" }), { target: { value: "plan" } });
    await waitFor(() => expect(calls.map((c) => c.url)).toContain("/api/spaces/me/items?kind=file&sort=size&q=plan&type=image"));
  });

  it("a failed next page keeps the loaded files on screen", async () => {
    stub((c) => {
      if (!c.url.startsWith("/api/spaces/me/items?")) return null;
      return c.url.includes("cursor=") ? json(500, { error: { code: "internal", message: "boom" } }) : json(200, { items: [fileItem()], nextCursor: "c1" });
    });
    renderSection();
    expect(await screen.findByText("plan.pdf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Show more" })).not.toBeDisabled());
    expect(screen.getByText("plan.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens a file with the bare download address in a new tab", async () => {
    stub((c) => (c.url.startsWith("/api/spaces/me/items?") ? list([fileItem()]) : null));
    renderSection();
    const link = await screen.findByRole("link", { name: "plan.pdf" });
    expect(link).toHaveAttribute("href", "/api/space-items/f1/file");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("uploads picked files through the library endpoint and refreshes the list", async () => {
    const posts: string[] = [];
    class FakeXhr {
      upload: Record<string, unknown> = {};
      status = 201;
      responseText = JSON.stringify({ item: fileItem({ id: "f2" }) });
      onload: (() => void) | null = null;
      url = "";
      open(_m: string, url: string) {
        this.url = url;
      }
      send() {
        posts.push(this.url);
        this.onload?.();
      }
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    let listed = 0;
    const calls = stub((c) => {
      if (c.url === "/api/auth/config") return json(200, { maxUploadBytes: 1_000_000, maxMediaUploadBytes: 1_000_000 });
      if (c.url.startsWith("/api/spaces/me/items?")) {
        listed++;
        return list(listed === 1 ? [] : [fileItem({ id: "f2", fileName: "notes.txt" })]);
      }
      return null;
    });
    renderSection();
    await screen.findByText("No files yet.");
    const input = screen.getByTestId("library-file-input");
    fireEvent.change(input, { target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] } });
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
    expect(posts).toEqual(["/api/spaces/me/items/files"]);
    expect(calls.filter((c) => c.url.startsWith("/api/spaces/me/items?")).length).toBeGreaterThanOrEqual(2);
  });

  it("switching tabs keeps an in-flight upload and its row", async () => {
    let aborted = 0;
    class HangingXhr {
      upload: Record<string, unknown> = {};
      open() {}
      send() {}
      abort() {
        aborted++;
      }
    }
    vi.stubGlobal("XMLHttpRequest", HangingXhr);
    stub((c) => {
      if (c.url === "/api/auth/config") return json(200, { maxUploadBytes: 1_000_000, maxMediaUploadBytes: 1_000_000 });
      if (c.url.startsWith("/api/spaces/me/items?")) return list([]);
      return null;
    });
    renderSection();
    await screen.findByText("No files yet.");
    fireEvent.change(screen.getByTestId("library-file-input"), { target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] } });
    expect(await screen.findByText("Uploading notes.txt")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Links" }));
    await screen.findByText("No links yet.");
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(await screen.findByText("Uploading notes.txt")).toBeInTheDocument();
    expect(aborted).toBe(0);
  });

  it("links tab: add reuses an existing URL and says so; rename title inline", async () => {
    const calls = stub((c) => {
      if (c.url.startsWith("/api/spaces/me/items?")) return list([linkItem()]);
      if (c.method === "POST" && c.url === "/api/spaces/me/items/links") return json(200, { item: linkItem(), created: false });
      if (c.method === "PATCH" && c.url === "/api/space-items/l1") return json(200, { item: linkItem({ title: "Renamed" }) });
      return null;
    });
    renderSection();
    fireEvent.click(await screen.findByRole("tab", { name: "Links" }));
    expect(await screen.findByRole("link", { name: "Example" })).toHaveAttribute("href", "https://example.org/a");

    fireEvent.click(screen.getByRole("button", { name: "Add a link" }));
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "https://example.org/a" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("status")).toHaveTextContent("already in the library");
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ url: "https://example.org/a", title: null });

    fireEvent.click(screen.getByRole("button", { name: "Edit title: Example" }));
    const box = screen.getByRole("textbox", { name: "Title of Example" });
    fireEvent.change(box, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ title: "Renamed" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /Title of/ })).toBeNull());
  });

  it("links tab: add normalizes the address, trims the title and refuses a bad address in place", async () => {
    const calls = stub((c) => {
      if (c.url.startsWith("/api/spaces/me/items?")) return list([]);
      if (c.method === "POST" && c.url === "/api/spaces/me/items/links") return json(201, { item: linkItem(), created: true });
      return null;
    });
    renderSection();
    fireEvent.click(await screen.findByRole("tab", { name: "Links" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add a link" }));
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "ftp://example.org/a" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Only http and https links can be added.");
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "  HTTPS://Example.ORG:443/a  " } });
    fireEvent.change(screen.getByLabelText("Title (optional)"), { target: { value: "  Docs  " } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST")?.body).toEqual({ url: "https://example.org/a", title: "Docs" }));
  });

  it("links tab searches and sorts via query params", async () => {
    const calls = stub((c) => (c.url.startsWith("/api/spaces/me/items?") ? list([]) : null));
    renderSection();
    fireEvent.click(await screen.findByRole("tab", { name: "Links" }));
    await chooseOption(await screen.findByRole("combobox", { name: "Sort by" }), "Title");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search links" }), { target: { value: "ex" } });
    await waitFor(() => expect(calls.map((c) => c.url)).toContain("/api/spaces/me/items?kind=link&sort=title&q=ex"));
  });

  it("does not render an unsafe address as a link", async () => {
    stub((c) => (c.url.startsWith("/api/spaces/me/items?") ? list([linkItem({ url: "javascript:alert(1)", title: "Bad" })]) : null));
    renderSection();
    fireEvent.click(await screen.findByRole("tab", { name: "Links" }));
    expect(await screen.findByText("Bad")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Bad" })).toBeNull();
  });

  it("delete dialog lists referrers, hidden count and trash badge; no delete button without the right", async () => {
    const calls = stub((c) => {
      if (c.url.startsWith("/api/spaces/me/items?")) return list([fileItem(), fileItem({ id: "f2", fileName: "locked.pdf", canDelete: false })]);
      if (c.url === "/api/space-items/f1/referrers") {
        return json(200, {
          notes: [
            { id: "n1", title: "Alpha note", path: "/n/alice/alpha", trashed: false },
            { id: "n2", title: "Old note", path: "n2", trashed: true },
          ],
          hiddenCount: 3,
          nextCursor: null,
        });
      }
      if (c.method === "DELETE" && c.url === "/api/space-items/f1") return json(204);
      return null;
    });
    renderSection();
    await screen.findByText("plan.pdf");
    expect(screen.getAllByRole("button", { name: /^Delete:/ })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Delete: locked.pdf" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete: plan.pdf" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/can't be undone/)).toBeInTheDocument();
    expect(await within(dialog).findByRole("link", { name: "Alpha note" })).toHaveAttribute("href", "/n/alice/alpha");
    expect(within(dialog).getByRole("link", { name: "Old note" })).toHaveAttribute("href", "/trash/n2");
    expect(within(dialog).getByText("Trash")).toBeInTheDocument();
    expect(within(dialog).getByText("3 more notes you can't access")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/space-items/f1")).toBe(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("an item expands to the notes that reference it", async () => {
    stub((c) => {
      if (c.url.startsWith("/api/spaces/me/items?")) return list([fileItem()]);
      if (c.url === "/api/space-items/f1/referrers") return json(200, { notes: [], hiddenCount: 2, nextCursor: null });
      return null;
    });
    renderSection();
    await screen.findByText("plan.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Referenced by" }));
    expect(await screen.findByText("2 more notes you can't access")).toBeInTheDocument();
  });

  it("the referrers list loads later pages on Show more and adds up the hidden notes", async () => {
    stub((c) => {
      if (c.url.startsWith("/api/spaces/me/items?")) return list([fileItem()]);
      if (c.url === "/api/space-items/f1/referrers") {
        return json(200, { notes: [{ id: "n1", title: "Alpha note", path: "/n/alice/alpha", trashed: false }], hiddenCount: 1, nextCursor: "c1" });
      }
      if (c.url === "/api/space-items/f1/referrers?cursor=c1") {
        return json(200, { notes: [{ id: "n2", title: "Beta note", path: "/n/alice/beta", trashed: false }], hiddenCount: 2, nextCursor: null });
      }
      return null;
    });
    renderSection();
    await screen.findByText("plan.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Referenced by" }));
    expect(await screen.findByRole("link", { name: "Alpha note" })).toBeInTheDocument();
    expect(screen.getByText("1 or more notes you can't access")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Beta note" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("link", { name: "Beta note" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Alpha note" })).toBeInTheDocument();
    expect(screen.getByText("3 more notes you can't access")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("the delete dialog says the hidden count is a lower bound while more referrers remain", async () => {
    stub((c) => {
      if (c.url.startsWith("/api/spaces/me/items?")) return list([fileItem()]);
      if (c.url === "/api/space-items/f1/referrers") return json(200, { notes: [], hiddenCount: 50, nextCursor: "c1" });
      if (c.url === "/api/space-items/f1/referrers?cursor=c1") return json(200, { notes: [], hiddenCount: 4, nextCursor: null });
      return null;
    });
    renderSection();
    await screen.findByText("plan.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Delete: plan.pdf" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("50 or more notes you can't access")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Show more" }));
    expect(await within(dialog).findByText("54 more notes you can't access")).toBeInTheDocument();

    await i18n.changeLanguage("zh-TW");
    expect(await within(dialog).findByText("另有 54 篇無法存取")).toBeInTheDocument();
  });

  it("uses the group's library path for a group space", async () => {
    const calls = stub((c) => (c.url.startsWith("/api/spaces/groups/") ? list([]) : null));
    renderSection({ kind: "group", groupId: "g1" });
    await screen.findByText("No files yet.");
    expect(calls[0]!.url).toBe("/api/spaces/groups/g1/items?kind=file&sort=created");
  });
});

describe("SpaceLibrarySection: whether a file's text can be searched", () => {
  const pending = fileItem({ textState: { state: "pending" } });
  const lists = (calls: Call[]) => calls.filter((c) => c.url.startsWith("/api/spaces/me/items?kind=file"));
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => void vi.useRealTimers());

  it("marks a file after its name, says how it ended, and asks no more then", async () => {
    let file = pending;
    const calls = stub((c) => (c.url.startsWith("/api/spaces/me/items?") ? list([file, fileItem({ id: "f2", fileName: "read.pdf", textState: { state: "done" } })]) : null));
    renderSection();
    const link = await screen.findByRole("link", { name: "plan.pdf" });
    expect(link.nextElementSibling).toHaveAccessibleName(i18n.t("fileText.pending"));
    expect(screen.getByRole("link", { name: "read.pdf" }).nextElementSibling).toBeNull();
    file = fileItem({ textState: { state: "failed", reason: "encrypted" } });
    await pass(4000);
    expect(await screen.findByRole("button", { name: i18n.t("fileText.failed.encrypted") })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(`plan.pdf: ${i18n.t("fileText.failed.encrypted")}`);
    const asked = lists(calls).length;
    await pass(120_000);
    expect(lists(calls)).toHaveLength(asked);
  });

  it("a name without an icon is a link as wide as the row; one with an icon ends where the icon starts", async () => {
    stub((c) =>
      c.url.startsWith("/api/spaces/me/items?")
        ? list([pending, fileItem({ id: "f2", fileName: "read.pdf", textState: { state: "done" } }), fileItem({ id: "f3", fileName: "photo.png" })])
        : null,
    );
    renderSection();
    expect(await screen.findByRole("link", { name: "plan.pdf" })).not.toHaveClass("flex-1");
    for (const name of ["read.pdf", "photo.png"]) expect(screen.getByRole("link", { name })).toHaveClass("flex-1");
  });

  it("the Links tab stops the polling", async () => {
    const calls = stub((c) => (c.url.startsWith("/api/spaces/me/items?kind=file") ? list([pending]) : list([])));
    renderSection();
    await screen.findByText("plan.pdf");
    fireEvent.click(screen.getByRole("tab", { name: "Links" }));
    await screen.findByText("No links yet.");
    const asked = lists(calls).length;
    await pass(120_000);
    expect(lists(calls)).toHaveLength(asked);
  });

  it("a poll while the next page is loading leaves that page alone", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const aborted = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).includes("cursor=")) return json(200, { items: [pending], nextCursor: "c1" });
        init?.signal?.addEventListener("abort", aborted);
        await held;
        return list([fileItem({ id: "f2", fileName: "second.pdf" })]);
      }),
    );
    renderSection();
    await screen.findByText("plan.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await pass(5000);
    expect(aborted).not.toHaveBeenCalled();
    release();
    expect(await screen.findByText("second.pdf")).toBeInTheDocument();
  });
});

const partial: FileTextStateDto = { state: "partial", reason: "time", readPages: 3, pageCount: 9, unrecognizedPages: 0 };
const encrypted: FileTextStateDto = { state: "failed", reason: "encrypted" };
const PENDING: FileTextStateDto = { state: "pending" };

describe("SpaceLibrarySection: the Text filter", () => {
  const textFilter = () => screen.queryByRole("combobox", { name: "Text" });

  it("isn't there on a site without an extractor", async () => {
    stub((c) => (c.url.startsWith("/api/spaces/me/items?") ? list([fileItem()]) : null));
    renderSection();
    await screen.findByText("plan.pdf");
    expect(textFilter()).toBeNull();
  });

  it("lists only the files whose text wasn't read in full, together with a search", async () => {
    const release: Array<() => void> = [];
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (!url.includes("text=unread")) return json(200, { items: [fileItem()], nextCursor: null, textStates: true });
        await new Promise<void>((resolve) => release.push(resolve));
        return json(200, { items: url.includes("q=") ? [] : [fileItem({ id: "f2", fileName: "scan.pdf", textState: partial })], nextCursor: null, textStates: true });
      }),
    );
    renderSection();
    await screen.findByText("plan.pdf");
    await chooseOption(textFilter()!, "Text not fully read");
    await waitFor(() => expect(urls).toContain("/api/spaces/me/items?kind=file&sort=created&text=unread"));
    // The filter stays while its own list is still loading.
    expect(textFilter()).toHaveTextContent("Text not fully read");
    release.shift()!();
    expect(await screen.findByText("scan.pdf")).toBeInTheDocument();
    expect(screen.queryByText("plan.pdf")).toBeNull();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search files" }), { target: { value: "x" } });
    await waitFor(() => expect(urls).toContain("/api/spaces/me/items?kind=file&sort=created&q=x&text=unread"));
    release.shift()!();
    expect(await screen.findByText("No files match.")).toBeInTheDocument();
  });

  it("says that nothing matches, not that the library is empty, when every file was read", async () => {
    stub((c) => (c.url.startsWith("/api/spaces/me/items?") ? json(200, { items: c.url.includes("text=unread") ? [] : [fileItem()], nextCursor: null, textStates: true }) : null));
    renderSection();
    await screen.findByText("plan.pdf");
    await chooseOption(textFilter()!, "Text not fully read");
    expect(await screen.findByText("No files match.")).toBeInTheDocument();
  });

  it("no longer filters once the site has no extractor", async () => {
    const calls = stub((c) => {
      if (!c.url.startsWith("/api/spaces/me/items?")) return null;
      return c.url.includes("text=unread") ? list([]) : json(200, { items: [fileItem()], nextCursor: null, textStates: true });
    });
    const { queryClient } = renderSection();
    await screen.findByText("plan.pdf");
    await chooseOption(textFilter()!, "Text not fully read");
    await waitFor(() => expect(calls.some((c) => c.url.includes("text=unread"))).toBe(true));
    expect(await screen.findByText("plan.pdf")).toBeInTheDocument();
    queryClient.clear();
  });
});

describe("SpaceLibrarySection: having a file's text read again", () => {
  const POST = "/api/space-items/f1/text-retry";
  const retryButton = () => screen.queryByRole("button", { name: "Read the text again: plan.pdf" });
  const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST");
  const lists = (calls: Call[]) => calls.filter((c) => c.url.startsWith("/api/spaces/me/items?"));

  function setup(first: FileTextStateDto | undefined, answer: () => Response | Promise<Response>, after: FileTextStateDto = PENDING) {
    let state = first;
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body };
        calls.push(call);
        if (call.method === "GET") return list([fileItem({ textState: state })]);
        const response = await answer();
        if (response.ok) state = after;
        return response;
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SpaceLibrarySection space={{ kind: "user" }} />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { calls, set: (next: FileTextStateDto) => (state = next) };
  }
  const accepted = () => json(200, { textState: PENDING });

  it.each<[string, FileTextStateDto | undefined, boolean]>([
    ["partly read", partial, true],
    ["too large before, no longer", { state: "failed", reason: "too_large_before" }, true],
    ["encrypted", encrypted, true],
    ["failed for another reason", { state: "failed", reason: "other" }, true],
    ["still too large", { state: "failed", reason: "too_large", limitBytes: 1024 }, false],
    ["being read", PENDING, false],
    ["read", { state: "done" }, false],
    ["no state", undefined, false],
  ])("%s: %j has a button: %s", async (_name, state, shown) => {
    setup(state, accepted);
    await screen.findByText("plan.pdf");
    expect(retryButton() !== null).toBe(shown);
  });

  it("two presses send one request; the list is asked for again and the focus moves to the spinner", async () => {
    let release = () => {};
    const { calls } = setup(encrypted, () => new Promise((resolve) => (release = () => resolve(accepted()))));
    await screen.findByText("plan.pdf");
    const button = retryButton()!;
    act(() => button.focus());
    act(() => {
      button.click();
      button.click();
    });
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(posts(calls)).toEqual([{ method: "POST", url: POST, body: undefined }]);
    expect(lists(calls)).toHaveLength(1);
    await act(async () => release());
    const spinner = await screen.findByRole("button", { name: i18n.t("fileText.pending") });
    expect(retryButton()).toBeNull();
    expect(lists(calls)).toHaveLength(2);
    expect(spinner).toHaveFocus();
    expect(posts(calls)).toHaveLength(1);
  });

  it("the focus goes to the file's name when the text was read at once", async () => {
    setup(encrypted, accepted, { state: "done" });
    await screen.findByText("plan.pdf");
    act(() => retryButton()!.focus());
    fireEvent.click(retryButton()!);
    await waitFor(() => expect(retryButton()).toBeNull());
    expect(screen.getByRole("link", { name: "plan.pdf" })).toHaveFocus();
  });

  it("leaves the focus where the person has moved it", async () => {
    let release = () => {};
    setup(encrypted, () => new Promise((resolve) => (release = () => resolve(accepted()))));
    await screen.findByText("plan.pdf");
    act(() => retryButton()!.focus());
    fireEvent.click(retryButton()!);
    const search = screen.getByRole("searchbox", { name: "Search files" });
    act(() => search.focus());
    await act(async () => release());
    await waitFor(() => expect(retryButton()).toBeNull());
    expect(search).toHaveFocus();
  });

  it.each([
    [409, "text_retry_too_large", "This file is still larger than the site reads text from."],
    [409, "text_retry_unavailable", "The text of this file can't be read again right now."],
    [429, "too_many_requests", "Too many requests. Please slow down."],
  ])("%i %s is said in a toast, and the button can be pressed again", async (status, code, text) => {
    const { calls } = setup(partial, () => json(status, { error: { code, message: "x" } }));
    await screen.findByText("plan.pdf");
    fireEvent.click(retryButton()!);
    expect(await screen.findByText(text)).toBeInTheDocument();
    await waitFor(() => expect(retryButton()).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(retryButton()!);
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
  });

  it("a refused retry shows what has become of the file meanwhile", async () => {
    const { set } = setup(partial, () => json(409, { error: { code: "text_retry_unavailable", message: "x" } }));
    await screen.findByText("plan.pdf");
    set({ state: "done" });
    fireEvent.click(retryButton()!);
    await waitFor(() => expect(retryButton()).toBeNull());
  });

  it("asks 4 s after the press how it went", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { calls, set } = setup(encrypted, accepted);
      await screen.findByText("plan.pdf");
      fireEvent.click(retryButton()!);
      await screen.findByRole("button", { name: i18n.t("fileText.pending") });
      set({ state: "done" });
      const before = lists(calls).length;
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(lists(calls)).toHaveLength(before + 1);
      expect(screen.getAllByRole("status")[0]).toHaveTextContent("Finished reading the text in plan.pdf.");
    } finally {
      vi.useRealTimers();
    }
  });
});

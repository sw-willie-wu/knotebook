import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLayoutEffect, useMemo, useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import type { ChatStatusDto } from "@knotebook/shared";
import { stubLayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { groupsBody, jsonResponse } from "@/test/search-fixtures";

// The bar's lazy() keeps the first result of its import for good, so every case loads fresh copies of the modules.
const mocks = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("@/lib/chat-chunk", () => ({ loadChatChunk: mocks.load, prefetchChatChunk: () => undefined }));

const uploadLibraryFile = vi.hoisted(() => vi.fn());
vi.mock("@/api/space-items", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/space-items")>()), uploadLibraryFile }));

const CID = "33333333-3333-4333-8333-333333333333";
const CID2 = "44444444-4444-4444-8444-444444444444";
const CHAT_FLAG = "knotebook:chunk-reload:chat";
const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000, answeringMax: 3 };
const NO_MODEL: ChatStatusDto = { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3 };

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
/** Ids for the next creates, in order; CID once they run out. */
let createdIds: string[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown) });
      if (url === "/api/auth/config") return json({ maxUploadBytes: 1_000_000, maxMediaUploadBytes: 1_000_000 });
      if (url === "/api/storage") return json({ quotaBytes: null, usedBytes: 0 });
      if (method === "POST" && url === "/api/ai/chat/conversations") return json({ id: createdIds.shift() ?? CID }, 201);
      // The answer stream: left open, the question stays running.
      if (method === "POST" && url === "/api/ai/chat/questions") return new Promise<Response>(() => {});
      if (method === "GET" && url.startsWith("/api/search/groups?")) return jsonResponse(groupsBody());
      return json({});
    }),
  );
}

/** What the real chunk gives the bar: the raised question box and the start function the home flow calls. */
async function chatChunk() {
  await import("@/i18n/chat-strings");
  const { PhoneAsk } = await import("./PhoneAsk");
  const { createAndOpenConversation } = await import("@/components/chat/start-conversation");
  return { PhoneAsk, createAndOpenConversation };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface BarOptions {
  status?: ChatStatusDto | null;
  userId?: string | null;
  showNewNote?: boolean;
  showNewConversation?: boolean;
  lang?: "en" | "zh-TW";
  path?: string;
}

/** Stand-ins for what the app shell changes around the bar: the route, the sidebar tab, the signed-in person. */
let shell: { navigate(to: string): void; setShowNewNote(show: boolean): void; setUserId(id: string | null): void };

async function renderBar(o: BarOptions = {}) {
  // One at a time: importing these in parallel after a module reset deadlocks on their shared imports.
  const { default: i18n } = await import("@/i18n");
  await import("@/i18n/chat-strings");
  const { chatKeys } = await import("@/api/ai-chat-status");
  const { ChatHolderContext, createChatHolder } = await import("@/lib/chat-holder");
  const { Toaster } = await import("@/components/ui/toast");
  const { PhoneListFabs } = await import("@/components/sidebar/PhoneListFabs");
  await i18n.changeLanguage(o.lang ?? "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const userId = o.userId === undefined ? "alice" : o.userId;
  const status = o.status === undefined ? ON : o.status;
  if (status !== null && userId !== null) queryClient.setQueryData(chatKeys.status(userId), status);
  const onSearch = vi.fn();
  const onCreateNote = vi.fn();
  function LocationProbe() {
    return <div data-testid="location">{useLocation().pathname}</div>;
  }
  function Shell() {
    const [showNewNote, setShowNewNote] = useState(o.showNewNote ?? true);
    const [user, setUserId] = useState(userId);
    const holder = useMemo(() => createChatHolder(user), [user]);
    const navigate = useNavigate();
    useLayoutEffect(() => {
      shell = { navigate: (to) => void navigate(to), setShowNewNote, setUserId };
    }, [navigate]);
    return (
      <ChatHolderContext.Provider value={holder}>
        <div data-testid="list">
          <a href="/notes/n1">A note</a>
        </div>
        <PhoneListFabs
          onSearch={onSearch}
          showNewNote={showNewNote}
          onCreateNote={onCreateNote}
          newNotePending={false}
          showNewConversation={o.showNewConversation}
        />
        <LocationProbe />
        <Toaster />
      </ChatHolderContext.Provider>
    );
  }
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[o.path ?? "/"]}>
        <Shell />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { i18n, onSearch, onCreateNote, queryClient, chatKeys, statusKey: chatKeys.status(userId ?? "") };
}

/** By the start of its name: a pill holding text is named by the placeholder and then the text. */
const pill = () => screen.getByRole("button", { name: /^Ask a question…/ });
const queryPill = () => screen.queryByRole("button", { name: /^Ask a question…/ });
const field = () => screen.getByRole("textbox", { name: "Ask a question…" }) as HTMLTextAreaElement;
/** A modal menu or dialog hides the rest of the page from assistive tech; the box is still on screen under it. */
const fieldUnderModal = () => screen.getByRole("textbox", { name: "Ask a question…", hidden: true });
const layer = () => field().closest("[data-phone-ask]") as HTMLElement;
const plus = () => screen.getByRole("button", { name: "Add references" });
const fabs = () => ({ search: screen.queryByRole("button", { name: "Search notes" }), newNote: screen.queryByRole("button", { name: "New note" }) });
const location = () => screen.getByTestId("location");
const posts = (url: string) => calls.filter((c) => c.method === "POST" && c.url === url);

/** The focus and reading order follows the screen: Search on the left, then the bar, then New note on the right. */
function expectScreenOrder() {
  const { search, newNote } = fabs();
  expect(search!.compareDocumentPosition(pill()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(pill().compareDocumentPosition(newNote!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

/** Lets the bar's lazy question box resolve and mount. */
async function chunkSettled() {
  await act(async () => {
    await chatChunk();
  });
  await act(async () => {});
}

/** The element that had the focus when the tap's click event finished, before anything after the gesture ran. */
function focusAtEndOfTap(target: HTMLElement): Element | null {
  let seen: Element | null = null;
  const record = () => (seen = document.activeElement);
  document.addEventListener("click", record);
  fireEvent.click(target);
  document.removeEventListener("click", record);
  return seen;
}

async function raise() {
  fireEvent.click(pill());
  await act(async () => {});
  return field();
}

let viewport: EventTarget & { height: number; offsetTop: number; scale: number };
let frames: Array<() => void>;

function setKeyboard(inset: number) {
  viewport.height = 800 - inset;
  act(() => {
    viewport.dispatchEvent(new Event("resize"));
    frames.splice(0).forEach((run) => run());
  });
}

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
  calls = [];
  createdIds = [];
  uploadLibraryFile.mockReset();
  mocks.load.mockReset();
  mocks.load.mockImplementation(() => chatChunk());
  stubLayoutTier("phone");
  stubServer();
  viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
  vi.stubGlobal("innerHeight", 800);
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
  Object.defineProperty(window, "visualViewport", { value: viewport, configurable: true, writable: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, "visualViewport", { value: undefined, configurable: true, writable: true });
  sessionStorage.clear();
});

describe("PhoneAskBar: where it shows", () => {
  it("on a notes tab with chat available, a frosted pill sits between Search and New note and loads the chat code ahead of a tap", async () => {
    await renderBar();
    const bar = pill();
    expect(bar).toHaveClass("h-14", "rounded-full", "bg-card/95", "supports-[backdrop-filter]:backdrop-blur-xs");
    const wrapper = bar.parentElement;
    expect(wrapper).toHaveClass("fixed", "left-20", "right-20", "bottom-[calc(1rem+env(safe-area-inset-bottom))]");
    expect(bar.querySelector("svg")).toHaveAttribute("data-icon", "messages-square");
    expect(bar.querySelector("svg")).toHaveClass("text-brand-on-soft");
    expect(within(bar).getByText("Ask a question…")).toHaveClass("text-muted-foreground");
    expect(fabs().search).toBeInTheDocument();
    expect(fabs().newNote).toBeInTheDocument();
    expectScreenOrder();
    expect(mocks.load).toHaveBeenCalled();
    // No text field until a tap needs one: the hand-off field is out of the accessibility tree.
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
    await chunkSettled();
    // The chunk's pill takes over in the same place and looks the same.
    const loaded = pill();
    expect(loaded).not.toBe(bar);
    expect(loaded).toHaveClass("h-14", "rounded-full", "bg-card/95", "supports-[backdrop-filter]:backdrop-blur-xs");
    expect(loaded.parentElement).toBe(wrapper);
    expect(loaded.querySelector("svg")).toHaveAttribute("data-icon", "messages-square");
    expect(within(loaded).getByText("Ask a question…")).toHaveClass("text-muted-foreground");
    expect(fabs().search).toBeInTheDocument();
    expectScreenOrder();
  });

  it("behind a page, where the list is hidden: no pill and no chat code until the list has been on screen; then it stays", async () => {
    await renderBar({ path: "/n/alice/a-note" });
    await act(async () => {});
    expect(queryPill()).toBeNull();
    expect(fabs().search).toBeInTheDocument();
    expect(mocks.load).not.toHaveBeenCalled();
    act(() => shell.navigate("/"));
    expect(pill()).toBeInTheDocument();
    expect(mocks.load).toHaveBeenCalled();
    await chunkSettled();
    act(() => shell.navigate("/n/alice/a-note"));
    expect(pill()).toBeInTheDocument();
  });

  it("uses the Traditional Chinese placeholder", async () => {
    await renderBar({ lang: "zh-TW" });
    expect(screen.getByRole("button", { name: "問一個問題…" })).toHaveTextContent("問一個問題…");
    await chunkSettled();
  });

  it.each([
    ["chat off", OFF],
    ["no model", NO_MODEL],
    ["the status not received yet", null],
  ])("%s: no pill, no chat code downloaded, the floating buttons as before", async (_name, status) => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    await renderBar({ status });
    await act(async () => {});
    expect(queryPill()).toBeNull();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(fabs().search).toBeInTheDocument();
    expect(fabs().newNote).toBeInTheDocument();
  });

  it("no signed-in holder: no pill and no chat code", async () => {
    await renderBar({ userId: null });
    await act(async () => {});
    expect(queryPill()).toBeNull();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("a tab without the New note button (trash, chat): no pill", async () => {
    await renderBar({ showNewNote: false });
    await act(async () => {});
    expect(queryPill()).toBeNull();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("a note page: no pill, even where New note shows", async () => {
    await renderBar({ showNewConversation: false });
    await act(async () => {});
    expect(queryPill()).toBeNull();
    expect(fabs().newNote).toBeInTheDocument();
    expect(mocks.load).not.toHaveBeenCalled();
  });
});

describe("PhoneAskBar: the raised question box", () => {
  it("with the chat code loaded, the tap mounts the box and focuses it inside the same click; the floating buttons and the pill step aside", async () => {
    await renderBar();
    await chunkSettled();
    const focused = focusAtEndOfTap(pill());
    expect(focused).toBe(field());
    expect(layer()).toHaveStyle({ bottom: "0px" });
    expect(queryPill()).toBeNull();
    expect(fabs().search).toBeNull();
    expect(fabs().newNote).toBeNull();
  });

  it("keyboard up: the box rides on it (bottom = keyboard height) and the floating buttons stay hidden", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    setKeyboard(300);
    expect(layer()).toHaveStyle({ bottom: "300px" });
    expect(field()).toHaveFocus();
    expect(fabs().search).toBeNull();
  });

  it("the keyboard closing with text, the focus gone: back to the pill, which shows the text and takes the focus; a tap reopens with it", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    setKeyboard(300);
    fireEvent.change(field(), { target: { value: "Which notes mention the budget?" } });
    act(() => field().blur());
    // The focus left while the keyboard was still closing: nothing changes until it has.
    expect(field()).toBeInTheDocument();
    setKeyboard(0);
    expect(screen.queryByRole("textbox", { name: "Ask a question…" })).toBeNull();
    expect(within(pill()).getByText("Which notes mention the budget?")).not.toHaveClass("text-muted-foreground");
    expect(pill()).toHaveAccessibleName("Ask a question… Which notes mention the budget?");
    await waitFor(() => expect(pill()).toHaveFocus());
    expect(fabs().search).toBeInTheDocument();
    await raise();
    expect(field()).toHaveValue("Which notes mention the budget?");
    expect(field()).toHaveFocus();
  });

  it("emptied before leaving: the pill shows the placeholder again", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "x" } });
    fireEvent.change(field(), { target: { value: "" } });
    act(() => field().blur());
    expect(within(pill()).getByText("Ask a question…")).toHaveClass("text-muted-foreground");
  });

  it("the focus moving to another control collapses the box without taking the focus from it", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    const link = screen.getByRole("link", { name: "A note" });
    act(() => link.focus());
    expect(queryPill()).toBeInTheDocument();
    expect(link).toHaveFocus();
  });

  it("Escape collapses and returns the focus to the pill", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.keyDown(field(), { key: "Escape" });
    await waitFor(() => expect(pill()).toHaveFocus());
    expect(screen.queryByRole("textbox", { name: "Ask a question…" })).toBeNull();
  });

  it("stays raised while the + sheet is open, with the keyboard closed", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    setKeyboard(300);
    pressTrigger(plus());
    const menu = await screen.findByRole("menu");
    expect(menu).toContainElement(document.activeElement as HTMLElement);
    setKeyboard(0);
    expect(fieldUnderModal()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ask a question…", hidden: true })).toBeNull();
  });

  it("stays raised while the sheet of the mode button is open, with the keyboard closed; the choice goes with the question", async () => {
    await renderBar({ status: { ...ON, writing: { mode: "ask", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true } } });
    await chunkSettled();
    await raise();
    setKeyboard(300);
    pressTrigger(screen.getByRole("button", { name: "Writing notes: Ask" }));
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveAttribute("data-menu-sheet");
    expect(menu).toContainElement(document.activeElement as HTMLElement);
    setKeyboard(0);
    expect(fieldUnderModal()).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Automatic" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getByRole("button", { name: "Writing notes: Automatic" })).toHaveFocus();
    fireEvent.change(field(), { target: { value: "Q" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts("/api/ai/chat/questions")[0]?.body).toMatchObject({ write_mode: "auto" }));
  });

  it("stays raised while a picker opened from + is open; closing it returns to +", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    pressTrigger(plus());
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Pick notes" }));
    });
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    setKeyboard(300);
    setKeyboard(0);
    expect(fieldUnderModal()).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(plus()).toHaveFocus());
    expect(field()).toBeInTheDocument();
  });

  it("stays raised while a home upload runs, chip and hint shown, with the keyboard closed and the focus elsewhere", async () => {
    uploadLibraryFile.mockImplementation(() => new Promise(() => {}));
    await renderBar();
    await chunkSettled();
    await raise();
    // The same node throughout: a collapse that the upload raises again at once would replace it.
    const box = field();
    fireEvent.change(screen.getByTestId("composer-file-input"), { target: { files: [new File(["x"], "a.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(uploadLibraryFile).toHaveBeenCalled());
    act(() => (document.activeElement as HTMLElement).blur());
    setKeyboard(300);
    setKeyboard(0);
    expect(field()).toBe(box);
    expect(screen.getByRole("progressbar", { name: "a.pdf" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("A new conversation opens when the upload finishes.");
    act(() => box.focus());
    fireEvent.keyDown(box, { key: "Escape" });
    expect(field()).toBe(box);
    expect(box).toHaveFocus();
  });

  it("a file chosen after the box collapsed still uploads (the input stayed mounted), and the box comes back with its chip", async () => {
    uploadLibraryFile.mockImplementation(() => new Promise(() => {}));
    await renderBar();
    await chunkSettled();
    await raise();
    act(() => field().blur());
    expect(screen.queryByRole("textbox", { name: "Ask a question…" })).toBeNull();
    fireEvent.change(screen.getByTestId("composer-file-input"), { target: { files: [new File(["x"], "a.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(uploadLibraryFile).toHaveBeenCalled());
    expect(await screen.findByRole("progressbar", { name: "a.pdf" })).toBeInTheDocument();
    expect(field()).toBeInTheDocument();
    expect(field()).not.toHaveFocus();
  });

  it("the floating buttons stay the same elements when the status arrives, and come back when chat is turned off with the box up", async () => {
    const { queryClient, statusKey } = await renderBar({ status: null });
    await waitFor(() => expect(calls.some((c) => c.url === "/api/ai/chat/status")).toBe(true));
    await act(async () => {});
    const search = fabs().search;
    expect(search).toBeInTheDocument();
    // The cache tells its observers on a timer, not inside a synchronous act.
    await act(async () => void queryClient.setQueryData(statusKey, ON));
    expect(await screen.findByRole("button", { name: "Ask a question…" })).toBeInTheDocument();
    expect(fabs().search).toBe(search);
    await chunkSettled();
    expect(fabs().search).toBe(search);
    await raise();
    expect(fabs().search).toBeNull();
    await act(async () => void queryClient.setQueryData(statusKey, OFF));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(fabs().search).toBeInTheDocument();
    expect(fabs().newNote).toBeInTheDocument();
  });

  it("Escape inside the + sheet closes only the sheet", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    pressTrigger(plus());
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(field()).toBeInTheDocument();
  });

  it("what was typed is in the pill again after the bar was away (another tab, Search, select mode)", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "Budget" } });
    act(() => screen.getByRole("link", { name: "A note" }).focus());
    act(() => shell.setShowNewNote(false));
    expect(queryPill()).toBeNull();
    act(() => shell.setShowNewNote(true));
    expect(within(pill()).getByText("Budget")).toBeInTheDocument();
    await raise();
    expect(field()).toHaveValue("Budget");
  });

  it("signing out with the box up takes it away and brings the floating buttons back; the next person doesn't get the text", async () => {
    const { queryClient, chatKeys } = await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "Budget" } });
    act(() => shell.setUserId(null));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(queryPill()).toBeNull();
    expect(fabs().search).toBeInTheDocument();
    expect(fabs().newNote).toBeInTheDocument();
    queryClient.setQueryData(chatKeys.status("bob"), ON);
    act(() => shell.setUserId("bob"));
    expect(within(pill()).getByText("Ask a question…")).toHaveClass("text-muted-foreground");
  });

  it("with the keyboard height never changing, the box goes down behind the chat page after Send; Back shows the pill and the floating buttons", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "What did we decide on the budget?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Ask a question…" })).toBeNull());
    act(() => shell.navigate("/"));
    act(() => shell.setShowNewNote(false));
    act(() => shell.setShowNewNote(true));
    expect(pill()).toHaveAccessibleName("Ask a question…");
    expect(pill()).toBeInTheDocument();
    expect(fabs().search).toBeInTheDocument();
    expect(fabs().newNote).toBeInTheDocument();
  });

  it("a direct switch to another account (its chat status already cached) doesn't show the first account's text", async () => {
    const { queryClient, chatKeys } = await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "Budget" } });
    act(() => screen.getByRole("link", { name: "A note" }).focus());
    expect(pill()).toHaveAccessibleName("Ask a question… Budget");
    queryClient.setQueryData(chatKeys.status("bob"), ON);
    act(() => shell.setUserId("bob"));
    expect(pill()).toHaveAccessibleName("Ask a question…");
    act(() => shell.setShowNewNote(false));
    act(() => shell.setShowNewNote(true));
    expect(pill()).toHaveAccessibleName("Ask a question…");
  });

  it("Send runs the home flow: one start at a time, the question goes into a new conversation and its page opens", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "What did we decide on the budget?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(plus()).toBeDisabled();
    expect(field()).toHaveAttribute("readonly");
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    expect(posts("/api/ai/chat/conversations")).toHaveLength(1);
    expect(posts("/api/ai/chat/questions")).toHaveLength(1);
    expect(JSON.stringify(posts("/api/ai/chat/questions")[0]!.body)).toContain("What did we decide on the budget?");
  });

  it("references only as the default: the raised box has the switch before Send and the line, pressing it keeps the keyboard, and Send passes the choice", async () => {
    await renderBar({ status: { ...ON, referencesOnlyByDefault: true } });
    await chunkSettled();
    await raise();
    const scope = () => screen.getByRole("button", { name: /^Looking in/ });
    expect(within(field().closest("form")!).getAllByRole("button")).toEqual([plus(), scope(), screen.getByRole("button", { name: "Send" })]);
    expect(screen.getByRole("status")).toHaveTextContent("The new conversation looks only in its references.");
    expect(field()).toHaveFocus();
    // Not cancelled, the browser's default for this moves the focus to the button.
    expect(fireEvent.pointerDown(scope())).toBe(false);
    fireEvent.click(scope());
    expect(field()).toHaveFocus();
    expect(scope()).toHaveAccessibleName("Looking in: All notes");
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.change(field(), { target: { value: "Q" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts("/api/ai/chat/conversations").map((c) => c.body)).toEqual([{ references_only: false }]));
    await waitFor(() => expect(posts("/api/ai/chat/questions")).toHaveLength(1));
  });

  it("references only as the default: while a file uploads and the conversation starts, the switch is disabled and the line says what is happening", async () => {
    let finish!: () => void;
    uploadLibraryFile.mockImplementation(() => new Promise((resolve) => (finish = () => resolve({ item: { id: "item-file" } }))));
    await renderBar({ status: { ...ON, referencesOnlyByDefault: true } });
    await chunkSettled();
    await raise();
    const scope = () => screen.getByRole("button", { name: "Looking in: References only" });
    expect(scope()).toBeEnabled();
    fireEvent.change(screen.getByTestId("composer-file-input"), { target: { files: [new File(["x"], "a.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(uploadLibraryFile).toHaveBeenCalled());
    expect(scope()).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("A new conversation opens when the upload finishes. What you typed stays.");
    let created!: () => void;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/ai/chat/conversations" ? new Promise<Response>((resolve) => (created = () => void real(input, init).then(resolve))) : real(input, init),
    );
    await act(async () => finish());
    await waitFor(() => expect(created).toBeDefined());
    expect(scope()).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Starting a new conversation…");
    await act(async () => created());
  });

  it("default off: the raised box's switch starts at all notes, without the line; pressed, the line appears and Send passes the choice", async () => {
    await renderBar();
    await chunkSettled();
    await raise();
    const scope = screen.getByRole("button", { name: "Looking in: All notes" });
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(scope);
    expect(scope).toHaveAccessibleName("Looking in: References only");
    expect(screen.getByRole("status")).toHaveTextContent("The new conversation looks only in its references.");
    fireEvent.change(field(), { target: { value: "Q" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posts("/api/ai/chat/conversations").map((c) => c.body)).toEqual([{ references_only: true }]));
    await waitFor(() => expect(posts("/api/ai/chat/questions")).toHaveLength(1));
  });

  it("below the answering limit, a second Send runs alongside the question still being answered, in a conversation of its own (#738)", async () => {
    createdIds = [CID, CID2];
    await renderBar();
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "What did we decide on the budget?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    act(() => shell.navigate("/"));
    await raise();
    fireEvent.change(field(), { target: { value: "Who signed it off?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID2}`));
    expect(posts("/api/ai/chat/conversations")).toHaveLength(2);
    expect(posts("/api/ai/chat/questions").map((c) => (c.body as { conversation_id: string }).conversation_id)).toEqual([CID, CID2]);
  });

  it("at the answering limit, Send creates nothing: the text stays, and the line under the box names the conversation still being answered (#738)", async () => {
    await renderBar({ status: { ...ON, answeringMax: 1 } });
    await chunkSettled();
    await raise();
    fireEvent.change(field(), { target: { value: "What did we decide on the budget?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(location()).toHaveTextContent(`/chat/${CID}`));
    act(() => shell.navigate("/"));
    await raise();
    fireEvent.change(field(), { target: { value: "Who signed it off?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(
      await screen.findByText("\u2039\u2068What did we decide on the budget?\u2069\u203A is still being answered. Wait for it to finish, or stop it there."),
    ).toBeInTheDocument();
    expect(field()).toHaveValue("Who signed it off?");
    expect(location()).toHaveTextContent(/^\/$/);
    expect(posts("/api/ai/chat/conversations")).toHaveLength(1);
    expect(posts("/api/ai/chat/questions")).toHaveLength(1);
  });
});

describe("PhoneAskBar: a tap before the chat code has loaded", () => {
  it("a tap in the same turn as the code arriving, before the box's first render: the box is up with the focus in it", async () => {
    const chunk = deferred<Awaited<ReturnType<typeof chatChunk>>>();
    mocks.load.mockReturnValue(chunk.promise);
    await renderBar();
    const loaded = await chatChunk();
    // Outside act, so the code is in but React hasn't rendered the box yet when the tap comes.
    chunk.resolve(loaded);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    // The box's file input: absent, so the box really hasn't rendered yet.
    expect(document.querySelector('input[type="file"]')).toBeNull();
    const focused = focusAtEndOfTap(pill());
    // Not the hidden hand-off field, which has the same name.
    expect(focused?.closest("[data-phone-ask]")).not.toBeNull();
    await act(async () => {});
    expect(field()).toHaveFocus();
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    fireEvent.change(field(), { target: { value: "Budget" } });
    expect(field()).toHaveValue("Budget");
  });

  it("the tap focuses a hidden, labelled field within the click; the box then takes the focus and what was typed", async () => {
    const chunk = deferred<Awaited<ReturnType<typeof chatChunk>>>();
    mocks.load.mockReturnValue(chunk.promise);
    await renderBar();
    const held = focusAtEndOfTap(pill()) as HTMLTextAreaElement;
    expect(held.tagName).toBe("TEXTAREA");
    expect(held).toHaveAccessibleName("Ask a question…");
    expect(held).not.toHaveAttribute("aria-hidden");
    expect(held).toHaveClass("opacity-0", "text-base");
    // Still visible while the box isn't there: the pill is the only thing on screen.
    expect(pill()).toBeInTheDocument();
    fireEvent.change(held, { target: { value: "Budget" } });
    await act(async () => {
      chunk.resolve(await chatChunk());
    });
    await act(async () => {});
    expect(field()).toHaveFocus();
    expect(field()).toHaveValue("Budget");
    expect(field().selectionStart).toBe("Budget".length);
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(queryPill()).toBeNull();
  });

  it("the focus leaving before the code arrives puts the pill back, and the box doesn't rise when it does", async () => {
    const chunk = deferred<Awaited<ReturnType<typeof chatChunk>>>();
    mocks.load.mockReturnValue(chunk.promise);
    await renderBar();
    fireEvent.click(pill());
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
    expect(fabs().search).toBeInTheDocument();
    await act(async () => {
      chunk.resolve(await chatChunk());
    });
    await act(async () => {});
    expect(screen.queryByRole("textbox", { name: "Ask a question…" })).toBeNull();
    expect(pill()).toBeInTheDocument();
  });

  it("the code failing to load shows the inline error with Retry and gives the focus back to the pill; a later tap does nothing", async () => {
    sessionStorage.setItem(CHAT_FLAG, "1");
    const chunk = deferred<Awaited<ReturnType<typeof chatChunk>>>();
    mocks.load.mockReturnValue(chunk.promise);
    const { i18n } = await renderBar();
    fireEvent.click(pill());
    await act(async () => {
      // Chromium's message for a failed dynamic import, which the error boundary classes as a chunk error.
      chunk.reject(new TypeError("Failed to fetch dynamically imported module: http://localhost/assets/ChatLazy-abc.js"));
    });
    await act(async () => {});
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("app.chunkLoadError"));
    expect(within(alert).getByRole("button", { name: i18n.t("app.retry") })).toBeInTheDocument();
    expect(pill()).toHaveFocus();
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
    expect(fabs().search).toBeInTheDocument();
    fireEvent.click(pill());
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
    expect(fabs().search).toBeInTheDocument();
  });
});

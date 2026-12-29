import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import type { ChatStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { chatKeys } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { PhoneBrowseContext, type PhoneBrowseState } from "@/lib/phone-list";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { stubLayoutTier } from "@/test/layout-tier";
import { HomeAsk } from "@/components/home/HomeAsk";
import HomePage from "./HomePage";

const mocks = vi.hoisted(() => ({ create: vi.fn(), load: vi.fn() }));
vi.mock("@/lib/chat-chunk", () => ({ loadChatChunk: mocks.load, prefetchChatChunk: () => undefined }));

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const NO_MODEL: ChatStatusDto = { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3 };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000, answeringMax: 3 };

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function response(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as unknown as Response;
}

/** Notes answer an empty list; the chat status answers `status` (a Response), or stays pending when it is undefined. */
function stubFetch(status?: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("/api/ai/chat/status")) return status === undefined ? new Promise<Response>(() => {}) : Promise.resolve(status());
      return Promise.resolve(response(200, []));
    }),
  );
}

function LocationProbe() {
  return <div data-testid="location">{useLocation().pathname}</div>;
}

function renderHome(o: { status?: ChatStatusDto | null; holder?: ChatHolder; path?: string; createNote?: PhoneBrowseState["createNote"] } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder = o.holder ?? createChatHolder("alice");
  const status = o.status === undefined ? ON : o.status;
  if (status !== null && holder.userId !== null) queryClient.setQueryData(chatKeys.status(holder.userId), status);
  const createNote = o.createNote ?? vi.fn(() => Promise.resolve());
  const tree = (h: ChatHolder) => (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={h}>
        <MemoryRouter initialEntries={[o.path ?? "/"]}>
          <SidebarDrawerContext.Provider value={{ setOpen: () => {}, dock: () => {} }}>
            <PhoneBrowseContext.Provider value={{ openSearch: () => {}, createNote }}>
              <HomePage />
              <LocationProbe />
            </PhoneBrowseContext.Provider>
          </SidebarDrawerContext.Provider>
        </MemoryRouter>
      </ChatHolderContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(holder));
  return { ...view, queryClient, holder, createNote, switchHolder: (h: ChatHolder) => view.rerender(tree(h)) };
}

/** React Query tells its readers of new data in a later task. */
const answerStatus = (set: () => unknown) =>
  act(async () => {
    set();
    await new Promise((r) => setTimeout(r, 0));
  });

const card = (container: HTMLElement) => container.firstElementChild as HTMLElement;
const field = () => screen.getByRole("textbox", { name: "Ask a question…" }) as HTMLTextAreaElement;
/** The question box is part of the chat chunk, so it appears once that has loaded. */
const findField = () => screen.findByRole("textbox", { name: "Ask a question…" });
const send = () => screen.getByRole("button", { name: "Send" });
const newNote = () => screen.getByRole("button", { name: "New personal note" });

beforeEach(async () => {
  await i18n.changeLanguage("en");
  stubLayoutTier("docked");
  mocks.create.mockReset();
  mocks.load.mockReset();
  mocks.create.mockResolvedValue({ ok: true, id: "c1", opened: true });
  mocks.load.mockImplementation(() => Promise.resolve({ createAndOpenConversation: mocks.create, HomeAsk }));
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HomePage: while the chat status loads", () => {
  it("draws only the card and its top bar", () => {
    const { container } = renderHome({ status: null });
    expect(card(container).children).toHaveLength(1);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("No notes yet.")).toBeNull();
    expect(screen.queryByRole("button", { name: "New personal note" })).toBeNull();
  });

  it("draws the question box once the status arrives, focused on the home address", async () => {
    const { queryClient } = renderHome({ status: null });
    act(() => queryClient.setQueryData(chatKeys.status("alice"), ON));
    expect(await findField()).toHaveFocus();
  });

  it("arriving late, it leaves the focus where the person already put it", async () => {
    const { queryClient } = renderHome({ status: null });
    const search = document.createElement("input");
    document.body.append(search);
    search.focus();
    act(() => queryClient.setQueryData(chatKeys.status("alice"), ON));
    expect(await findField()).not.toHaveFocus();
    expect(search).toHaveFocus();
    search.remove();
  });
});

describe("HomePage: chat not available", () => {
  it.each([
    ["there is no signed-in holder", { holder: createChatHolder(null), status: null }],
    ["chat is off", { status: OFF }],
    ["chat has no usable model", { status: NO_MODEL }],
  ] as const)("shows the empty state with one brand New personal note button when %s", (_label, o) => {
    renderHome(o);
    expect(screen.getByText("No notes yet.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New personal note" })).toHaveLength(1);
    expect(newNote()).toHaveClass("bg-brand-soft", "text-brand-on-soft");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("chat that stops answering for a while takes the box away and gives it back with what was typed; another person's box is empty", async () => {
    const { queryClient, switchHolder } = renderHome();
    fireEvent.change(await findField(), { target: { value: "Half a question" } });
    await answerStatus(() => queryClient.setQueryData(chatKeys.status("alice"), { ...NO_MODEL, hasConversations: false }));
    expect(screen.queryByRole("textbox")).toBeNull();
    await answerStatus(() => queryClient.setQueryData(chatKeys.status("alice"), ON));
    expect(await findField()).toHaveValue("Half a question");
    queryClient.setQueryData(chatKeys.status("bob"), ON);
    switchHolder(createChatHolder("bob"));
    expect(await findField()).toHaveValue("");
  });

  it("a question being started when the box goes isn't in it again afterwards", async () => {
    mocks.create.mockReturnValue(new Promise(() => {}));
    const { queryClient } = renderHome();
    fireEvent.change(await findField(), { target: { value: "Started" } });
    fireEvent.click(send());
    await act(async () => {});
    await answerStatus(() => queryClient.setQueryData(chatKeys.status("alice"), NO_MODEL));
    await answerStatus(() => queryClient.setQueryData(chatKeys.status("alice"), ON));
    expect(await findField()).toHaveValue("");
  });

  it("shows the empty state when the status request failed", async () => {
    stubFetch(() => response(500, { error: { code: "internal", message: "x" } }));
    renderHome({ status: null });
    expect(await screen.findByRole("button", { name: "New personal note" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("the button makes a personal note and stays disabled until that ends", async () => {
    const done = deferred<void>();
    const createNote = vi.fn(() => done.promise);
    renderHome({ status: OFF, createNote });
    fireEvent.click(newNote());
    fireEvent.click(newNote());
    expect(createNote).toHaveBeenCalledTimes(1);
    expect(createNote).toHaveBeenCalledWith();
    expect(newNote()).toBeDisabled();
    await act(async () => done.resolve());
    expect(newNote()).toBeEnabled();
  });
});

describe("HomePage: chat available", () => {
  it("shows the heading, the description, the question box and a quiet New personal note button", async () => {
    renderHome();
    await findField();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(i18n.t("home.ask.title"));
    expect(screen.getByText(i18n.t("home.ask.description"))).toBeInTheDocument();
    expect(field()).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New personal note" })).toHaveLength(1);
    expect(newNote()).not.toHaveClass("bg-brand-soft");
    expect(newNote()).toHaveClass("text-muted-foreground");
    expect(screen.queryByText("No notes yet.")).toBeNull();
  });

  it("uses the Traditional Chinese strings", async () => {
    await i18n.changeLanguage("zh-TW");
    renderHome();
    expect(await screen.findByRole("textbox", { name: "問一個問題…" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(i18n.t("home.ask.title"));
    expect(screen.getByRole("button", { name: "新增個人筆記" })).toBeInTheDocument();
  });

  it("focuses the question box on the home address", async () => {
    renderHome();
    expect(await findField()).toHaveFocus();
  });

  it.each(["/groups/g1", "/admin/users"])("does not take the focus behind the dialog on %s", async (path) => {
    renderHome({ path });
    expect(await findField()).not.toHaveFocus();
  });

  it("Send is disabled until there is text", async () => {
    renderHome();
    await findField();
    expect(send()).toBeDisabled();
    fireEvent.change(field(), { target: { value: "   " } });
    expect(send()).toBeDisabled();
    fireEvent.change(field(), { target: { value: "What did we decide?" } });
    expect(send()).toBeEnabled();
  });

  it("over the question limit, Send is disabled and the line under the box says by how much", async () => {
    renderHome({ status: { ...ON, questionMaxChars: 10 } });
    await findField();
    fireEvent.change(field(), { target: { value: "  0123456789x  " } });
    expect(send()).toBeDisabled();
    expect(screen.getByText("1 character over the limit")).toBeInTheDocument();
    expect(field()).toHaveAttribute("aria-invalid", "true");
  });

  it("sending prepares the conversation: read-only box, disabled Send, a status line, and no navigation until the start ends", async () => {
    const start = deferred<unknown>();
    mocks.create.mockReturnValue(start.promise);
    const { holder, queryClient } = renderHome();
    await findField();
    fireEvent.change(field(), { target: { value: "  What did we decide?  " } });
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const [ctx, options] = mocks.create.mock.calls[0] as [{ holder: ChatHolder; queryClient: QueryClient }, { question: string; stillWanted: () => boolean }];
    expect(ctx.holder).toBe(holder);
    expect(ctx.queryClient).toBe(queryClient);
    expect(options.question).toBe("What did we decide?");
    expect(options.stillWanted()).toBe(true);
    expect(field()).toHaveAttribute("readonly");
    expect(send()).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Starting a new conversation…");
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/$/);
    fireEvent.click(send());
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await act(async () => start.resolve({ ok: true, id: "c1", opened: true }));
  });

  it("a start that fails shows its sentence under the box and keeps the text", async () => {
    mocks.create.mockResolvedValue({ ok: false, code: "conversation_limit", message: "Delete an old conversation first." });
    renderHome();
    await findField();
    fireEvent.change(field(), { target: { value: "What did we decide?" } });
    fireEvent.click(send());
    expect(await screen.findByRole("alert")).toHaveTextContent("Delete an old conversation first.");
    expect(field()).toHaveValue("What did we decide?");
    expect(field()).not.toHaveAttribute("readonly");
    expect(screen.queryByRole("status")).toBeNull();
    expect(send()).toBeEnabled();
  });

  it("when the chat code can't be loaded, the line under the box says something went wrong and the text stays", async () => {
    renderHome();
    await findField();
    mocks.load.mockRejectedValue(new Error("chunk"));
    fireEvent.change(field(), { target: { value: "What did we decide?" } });
    fireEvent.click(send());
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("errors.fallback"));
    expect(field()).toHaveValue("What did we decide?");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("the quiet button makes a personal note and stays disabled until that ends", async () => {
    const done = deferred<void>();
    const createNote = vi.fn(() => done.promise);
    renderHome({ createNote });
    await findField();
    fireEvent.click(newNote());
    expect(createNote).toHaveBeenCalledTimes(1);
    expect(newNote()).toBeDisabled();
    await act(async () => done.resolve());
    expect(newNote()).toBeEnabled();
  });

  it("a direct switch to another account (its chat status already cached) doesn't show the first account's text", async () => {
    const { queryClient, switchHolder } = renderHome();
    await findField();
    fireEvent.change(field(), { target: { value: "Budget" } });
    queryClient.setQueryData(chatKeys.status("bob"), ON);
    act(() => switchHolder(createChatHolder("bob")));
    expect(await findField()).toHaveValue("");
  });

  it("starts fresh: no conversations or notes are listed", async () => {
    const { container } = renderHome();
    await findField();
    expect(within(card(container)).queryByRole("list")).toBeNull();
    expect(within(card(container)).queryByRole("link")).toBeNull();
  });
});

describe("HomePage on a phone", () => {
  it("renders nothing, also when chat is available", async () => {
    stubLayoutTier("phone");
    renderHome();
    await act(async () => {});
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("button", { name: "New personal note" })).toBeNull();
  });
});

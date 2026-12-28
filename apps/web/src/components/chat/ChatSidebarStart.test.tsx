import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { ChatStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { chatKeys } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { ChatFooterButton, ChatNewConversationFab } from "./ChatSidebarStart";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("./start-conversation", () => ({ createAndOpenConversation: mocks.create }));

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const NO_MODEL: ChatStatusDto = { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3 };
const READING_UNAVAILABLE: ChatStatusDto = { enabled: true, available: false, reason: "reading_unavailable", questionMaxChars: 4000, answeringMax: 3 };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000, answeringMax: 3 };

const WHY = "Chat isn't available right now. AI isn't set up on this site. Ask the site admin.";

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function renderButton(o: { status?: ChatStatusDto | null; holder?: ChatHolder } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder = o.holder ?? createChatHolder("alice");
  const status = o.status === undefined ? ON : o.status;
  if (status !== null) queryClient.setQueryData(chatKeys.status("alice"), status);
  render(
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter>
          <ChatFooterButton />
        </MemoryRouter>
        <Toaster />
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  return { queryClient, holder };
}

/** React Query tells its readers of new data in a later task. */
const answerStatus = (set: () => unknown) =>
  act(async () => {
    set();
    await new Promise((r) => setTimeout(r, 0));
  });

const button = () => screen.getByRole("button", { name: "New conversation" });

beforeEach(async () => {
  await i18n.changeLanguage("en");
  dismissAllToasts();
  mocks.create.mockReset();
  mocks.create.mockResolvedValue({ ok: true, id: "c1", opened: true });
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => dismissAllToasts());
});

describe("ChatFooterButton", () => {
  it("is the New note button's element: a full-width brand button in an m-2 box, with a plus and the label", () => {
    renderButton();
    expect(button()).toHaveClass("w-full", "h-8", "bg-brand-soft", "text-brand-on-soft");
    expect(button().parentElement).toHaveClass("m-2");
    expect(button().querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(button().querySelector("svg")).toHaveClass("h-4", "w-4");
  });

  it("has no tour target", () => {
    renderButton();
    expect(button().closest("[data-kb-tour-target]")).toBeNull();
    expect(button().getAttributeNames().filter((name) => name.includes("tour"))).toEqual([]);
  });

  it("uses the Traditional Chinese label", async () => {
    await i18n.changeLanguage("zh-TW");
    renderButton();
    expect(screen.getByRole("button", { name: "新增對話" })).toBeInTheDocument();
  });

  it("while chat can't answer it stays in reach of the keyboard, says why and starts nothing; it works again once chat does", async () => {
    const { queryClient } = renderButton({ status: NO_MODEL });
    const off = screen.getByRole("button", { name: "New conversation (chat isn't available right now)" });
    expect(off).toHaveAttribute("aria-disabled", "true");
    expect(off).not.toHaveAttribute("disabled");
    act(() => off.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(WHY);
    expect(off).toHaveAccessibleDescription(WHY);
    fireEvent.click(off);
    await act(async () => {});
    expect(mocks.create).not.toHaveBeenCalled();
    await answerStatus(() => queryClient.setQueryData(chatKeys.status("alice"), ON));
    expect(button()).toBe(off);
    expect(off).toHaveFocus();
    expect(off).not.toHaveAttribute("aria-disabled");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    fireEvent.click(off);
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["reading is unavailable", READING_UNAVAILABLE, createChatHolder("alice")],
    ["chat is off", OFF, createChatHolder("alice")],
    ["the status has not arrived", null, createChatHolder("alice")],
    ["there is no holder user", ON, createChatHolder(null)],
  ] as const)("renders nothing when %s", (_label, status, holder) => {
    renderButton({ status, holder });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a press starts one conversation with the holder, query client and navigate", async () => {
    const { holder, queryClient } = renderButton();
    fireEvent.click(button());
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const ctx = mocks.create.mock.calls[0]![0] as { holder: ChatHolder; queryClient: QueryClient; navigate: unknown };
    expect(ctx.holder).toBe(holder);
    expect(ctx.queryClient).toBe(queryClient);
    expect(typeof ctx.navigate).toBe("function");
    expect(mocks.create.mock.calls[0]).toHaveLength(1);
  });

  it("a second press while the start is pending does nothing, and the button is disabled until it ends", async () => {
    const start = deferred<unknown>();
    mocks.create.mockReturnValue(start.promise);
    renderButton();
    fireEvent.click(button());
    fireEvent.click(button());
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(button()).toBeDisabled();
    await act(async () => start.resolve({ ok: true, id: "c1", opened: true }));
    expect(button()).toBeEnabled();
    fireEvent.click(button());
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it("two presses in the same tick start once", async () => {
    mocks.create.mockReturnValue(new Promise(() => {}));
    renderButton();
    const el = button();
    act(() => {
      el.click();
      el.click();
    });
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("a failure shows the message it came with, as given", async () => {
    mocks.create.mockResolvedValue({ ok: false, code: "conversation_limit", message: "You have as many conversations as you can keep." });
    renderButton();
    fireEvent.click(button());
    expect(await screen.findByText("You have as many conversations as you can keep.")).toBeInTheDocument();
    expect(button()).toBeEnabled();
  });

  it("a start another component began (joined) is not reported again", async () => {
    mocks.create.mockResolvedValue({ ok: false, code: "internal", message: "joined failure text", joined: true });
    renderButton();
    fireEvent.click(button());
    await act(async () => {});
    expect(screen.queryByText("joined failure text")).toBeNull();
    expect(button()).toBeEnabled();
  });

  it("not_found (chat turned off meanwhile) shows no toast", async () => {
    mocks.create.mockResolvedValue({ ok: false, code: "not_found", message: "not found text" });
    renderButton();
    fireEvent.click(button());
    await act(async () => {});
    expect(screen.queryByText("not found text")).toBeNull();
  });
});

function renderFab(o: { status?: ChatStatusDto | null; holder?: ChatHolder } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder = o.holder ?? createChatHolder("alice");
  const status = o.status === undefined ? ON : o.status;
  if (status !== null) queryClient.setQueryData(chatKeys.status("alice"), status);
  render(
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter>
          <ChatNewConversationFab />
        </MemoryRouter>
        <Toaster />
      </ChatHolderContext.Provider>
    </QueryClientProvider>,
  );
  return { queryClient, holder };
}

const fab = () => screen.getByRole("button", { name: "New conversation" });

describe("ChatNewConversationFab", () => {
  it("while chat can't answer, a tap says why and starts nothing", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    renderFab({ status: NO_MODEL });
    fireEvent.click(screen.getByRole("button", { name: "New conversation (chat isn't available right now)" }));
    expect(await screen.findByText(WHY)).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("is the new-note FAB's button: 56px round, frosted, pen icon, bottom right, named by the conversation label", () => {
    renderFab();
    expect(fab()).toHaveClass("fixed", "h-14", "w-14", "rounded-full", "text-brand-on-soft", "bottom-[calc(1rem+env(safe-area-inset-bottom))]", "right-[calc(1rem+env(safe-area-inset-right))]", "shadow-lg");
    expect(fab().querySelector("svg")).toHaveAttribute("data-icon", "pen-line");
    expect(fab().querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(fab().getAttributeNames().filter((name) => name.includes("tour"))).toEqual([]);
  });

  it("uses the Traditional Chinese label", async () => {
    await i18n.changeLanguage("zh-TW");
    renderFab();
    expect(screen.getByRole("button", { name: "新增對話" })).toBeInTheDocument();
  });

  it.each([
    ["reading is unavailable", READING_UNAVAILABLE, createChatHolder("alice")],
    ["chat is off", OFF, createChatHolder("alice")],
    ["the status has not arrived", null, createChatHolder("alice")],
    ["there is no holder user", ON, createChatHolder(null)],
  ] as const)("renders nothing when %s", (_label, status, holder) => {
    renderFab({ status, holder });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a press starts one conversation, is disabled while pending, and a failure shows its message", async () => {
    let finish!: (v: unknown) => void;
    mocks.create.mockReturnValue(new Promise((r) => (finish = r)));
    const { holder, queryClient } = renderFab();
    fireEvent.click(fab());
    fireEvent.click(fab());
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({ holder, queryClient });
    expect(fab()).toBeDisabled();
    await act(async () => finish({ ok: false, code: "conversation_limit", message: "You've reached the conversation limit." }));
    expect(await screen.findByText("You've reached the conversation limit.")).toBeInTheDocument();
    expect(fab()).toBeEnabled();
  });

  it("a joined failure shows no toast", async () => {
    mocks.create.mockResolvedValueOnce({ ok: false, code: "internal", message: "joined failure text", joined: true });
    renderFab();
    fireEvent.click(fab());
    await act(async () => {});
    expect(screen.queryByText("joined failure text")).toBeNull();
  });

  it("not_found shows no toast", async () => {
    mocks.create.mockResolvedValueOnce({ ok: false, code: "not_found", message: "not found text" });
    renderFab();
    fireEvent.click(fab());
    await act(async () => {});
    expect(screen.queryByText("not found text")).toBeNull();
  });
});

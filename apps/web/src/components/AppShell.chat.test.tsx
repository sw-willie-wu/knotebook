import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ChatStatusDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ActiveNoteProvider } from "@/lib/active-note";
import { ThemeProvider } from "@/theme";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { chatKeys, useChatStatus } from "@/api/ai-chat-status";
import { useChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { stubLayoutTier } from "@/test/layout-tier";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { AppShell, SidebarDrawerButton } from "./AppShell";

const USER: UserDto = {
  id: "u1",
  email: "a@example.com",
  handle: "tester",
  displayName: "Ann",
  isAdmin: false,
  mustChangePassword: false,
  hasPassword: true,
  autoVersions: true,
  noteHeaderButtons: ["favorite", "width"],
  avatar: null,
};
const OTHER: UserDto = { ...USER, id: "u2", email: "b@example.com", handle: "other", displayName: "Bea" };

const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const NO_MODEL: ChatStatusDto = { enabled: true, available: false, reason: "no_model", questionMaxChars: 4000, answeringMax: 3 };
const OFF: ChatStatusDto = { enabled: false, available: false, questionMaxChars: 4000, answeringMax: 3 };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type StatusReply = ChatStatusDto | "pending" | "fail";

let statusFor: (userId: string) => StatusReply = () => ON;
let me: UserDto = USER;

function stubFetch() {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === "/api/ai/chat/status" && method === "GET") {
      const reply = statusFor(me.id);
      if (reply === "pending") return new Promise<Response>(() => {});
      if (reply === "fail") return Promise.resolve(json({ error: { code: "internal", message: "boom" } }, 500));
      return Promise.resolve(json(reply));
    }
    if (url === "/api/auth/me") return Promise.resolve(json(me));
    if (url === "/api/groups" && method === "GET") return Promise.resolve(json([]));
    if (url === "/api/folders") return Promise.resolve(json(FOLDER_LIST_EMPTY));
    if (url === "/api/notes" && method === "GET") return Promise.resolve(json([]));
    return Promise.resolve(json({ error: { code: "not_found", message: "not stubbed" } }, 404));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const seenHolders: ChatHolder[] = [];

function HolderProbe() {
  const holder = useChatHolder();
  if (!seenHolders.includes(holder)) {
    seenHolders.push(holder);
    holder.abortRunning = vi.fn();
  }
  return null;
}

/** Shares the shell's status query, so once it shows a change the shell has been told of it in the same batch. */
function StatusProbe() {
  const status = useChatStatus(useChatHolder().userId);
  return <span data-testid="status-probe">{status.isError ? "error" : status.data === undefined ? "none" : "ok"}</span>;
}

function renderShell() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  // Signed in from the first render, so the first holder is already the user's.
  queryClient.setQueryData(SESSION_QUERY_KEY, me);
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={["/"]}>
          <ActiveNoteProvider>
            <Routes>
              <Route
                path="/"
                element={
                  <AppShell>
                    <HolderProbe />
                    <StatusProbe />
                  </AppShell>
                }
              />
            </Routes>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, ...view };
}

const aside = () => document.querySelector("aside[data-sidebar-instance]") as HTMLElement;
const tabNames = () => within(aside()).getAllByRole("tab").map((tab) => tab.getAttribute("aria-label"));
const SIX = ["Recent", "Favorites", "My notes", "Groups", "Shared with me", "Trash"];
const SEVEN = ["Recent", "Favorites", "My notes", "Groups", "Shared with me", "Chat", "Trash"];

async function signedIn(): Promise<void> {
  await within(aside()).findByRole("button", { name: "Ann" });
}

function abortOf(holder: ChatHolder) {
  return holder.abortRunning as ReturnType<typeof vi.fn>;
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  statusFor = () => ON;
  me = USER;
  seenHolders.length = 0;
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("AppShell - the chat tab follows the chat status", () => {
  it("status not back yet: six tabs, and a remembered chat tab shows its name and loading", async () => {
    localStorage.setItem("sidebar.tab", "chat");
    statusFor = () => "pending";
    stubFetch();
    renderShell();
    await signedIn();
    expect(tabNames()).toEqual(SIX);
    const panel = within(aside()).getByRole("tabpanel");
    expect(within(panel).getByText("Chat", { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText("Loading…", { exact: true })).toBeInTheDocument();
  });

  it("chat on: seven tabs and the remembered chat tab stays selected", async () => {
    localStorage.setItem("sidebar.tab", "chat");
    stubFetch();
    renderShell();
    await waitFor(() => expect(tabNames()).toEqual(SEVEN));
    expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
    expect(within(within(aside()).getByRole("tabpanel")).getByText("Loading…", { exact: true })).toBeInTheDocument();
  });

  it("chat off: six tabs, the remembered chat tab falls back to My notes and storage still says chat", async () => {
    localStorage.setItem("sidebar.tab", "chat");
    statusFor = () => OFF;
    const { queryClient } = renderShellWithStub();
    await waitFor(() => expect(queryClient.getQueryData(chatKeys.status("u1"))).toEqual(OFF));
    await waitFor(() => expect(screen.getByTestId("status-probe")).toHaveTextContent("ok"));
    expect(tabNames()).toEqual(SIX);
    expect(within(aside()).getByRole("tab", { name: "My notes" })).toHaveAttribute("aria-selected", "true");
    expect(localStorage.getItem("sidebar.tab")).toBe("chat");
  });

  it("chat can't answer and the person has no conversation: no Chat tab, also not the remembered one, until it answers again", async () => {
    localStorage.setItem("sidebar.tab", "chat");
    statusFor = () => ({ ...NO_MODEL, hasConversations: false });
    const { queryClient } = renderShellWithStub();
    await waitFor(() => expect(screen.getByTestId("status-probe")).toHaveTextContent("ok"));
    expect(tabNames()).toEqual(SIX);
    expect(within(aside()).getByRole("tab", { name: "My notes" })).toHaveAttribute("aria-selected", "true");
    act(() => queryClient.setQueryData(chatKeys.status("u1"), ON));
    await waitFor(() => expect(tabNames()).toEqual(SEVEN));
    expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  });

  it.each([
    ["with a conversation", { ...NO_MODEL, hasConversations: true }],
    ["and an older server doesn't say whether there is one", NO_MODEL],
  ])("chat can't answer %s: the Chat tab stays, also while the status is read again", async (_name, status) => {
    localStorage.setItem("sidebar.tab", "chat");
    statusFor = () => status;
    const { queryClient } = renderShellWithStub();
    await waitFor(() => expect(tabNames()).toEqual(SEVEN));
    statusFor = () => "pending";
    act(() => void queryClient.invalidateQueries({ queryKey: chatKeys.status("u1") }));
    expect(tabNames()).toEqual(SEVEN);
    expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  });

  it("status request failed: six tabs and the remembered chat tab falls back", async () => {
    localStorage.setItem("sidebar.tab", "chat");
    statusFor = () => "fail";
    renderShellWithStub();
    await waitFor(() => expect(screen.getByTestId("status-probe")).toHaveTextContent("error"));
    expect(tabNames()).toEqual(SIX);
    expect(within(aside()).getByRole("tab", { name: "My notes" })).toHaveAttribute("aria-selected", "true");
    expect(localStorage.getItem("sidebar.tab")).toBe("chat");
  });

  it("a failed background refetch keeps the chat tab while the last good status is held", async () => {
    localStorage.setItem("sidebar.tab", "chat");
    const { queryClient } = renderShellWithStub();
    await waitFor(() => expect(tabNames()).toEqual(SEVEN));
    statusFor = () => "fail";
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: chatKeys.status("u1") });
    });
    await waitFor(() => expect(screen.getByTestId("status-probe")).toHaveTextContent("error"));
    expect(queryClient.getQueryState(chatKeys.status("u1"))?.status).toBe("error");
    expect(queryClient.getQueryData(chatKeys.status("u1"))).toEqual(ON);
    expect(tabNames()).toEqual(SEVEN);
    expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  });

  it("the status is cached under the user's id: another user gets their own request and their own answer", async () => {
    localStorage.setItem("sidebar.tab", "chat");
    statusFor = (userId) => (userId === "u1" ? ON : OFF);
    const { queryClient } = renderShellWithStub();
    await waitFor(() => expect(tabNames()).toEqual(SEVEN));
    expect(queryClient.getQueryData(chatKeys.status("u1"))).toEqual(ON);
    me = OTHER;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, OTHER));
    await waitFor(() => expect(queryClient.getQueryData(chatKeys.status("u2"))).toEqual(OFF));
    expect(tabNames()).toEqual(SIX);
    expect(within(aside()).getByRole("tab", { name: "My notes" })).toHaveAttribute("aria-selected", "true");
    expect(queryClient.getQueryData(chatKeys.status("u1"))).toEqual(ON);
  });
});

describe("AppShell - the chat holder", () => {
  it("a different user id: a new holder for that user, and the old holder's running answer is stopped once", async () => {
    const { queryClient } = renderShellWithStub();
    await signedIn();
    expect(seenHolders).toHaveLength(1);
    const first = seenHolders[0];
    expect(first.userId).toBe("u1");
    me = OTHER;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, OTHER));
    await waitFor(() => expect(seenHolders).toHaveLength(2));
    expect(seenHolders[1].userId).toBe("u2");
    expect(abortOf(first)).toHaveBeenCalledTimes(1);
    expect(abortOf(seenHolders[1])).not.toHaveBeenCalled();
  });

  it("a new user object with the same id keeps the holder and stops nothing", async () => {
    const { queryClient } = renderShellWithStub();
    await signedIn();
    const renamed = { ...USER, displayName: "Ann Two" };
    me = renamed;
    act(() => queryClient.setQueryData(SESSION_QUERY_KEY, renamed));
    await within(aside()).findByRole("button", { name: "Ann Two" });
    expect(seenHolders).toHaveLength(1);
    expect(abortOf(seenHolders[0])).not.toHaveBeenCalled();
  });

  it("unmounting the shell stops the running answer once", async () => {
    const { unmount } = renderShellWithStub();
    await signedIn();
    const holder = seenHolders[seenHolders.length - 1];
    unmount();
    expect(abortOf(holder)).toHaveBeenCalledTimes(1);
  });
});

describe("AppShell - phone, on the chat tab", () => {
  it("no New note floating button; Search stays", async () => {
    stubLayoutTier("phone");
    localStorage.setItem("sidebar.tab", "chat");
    const { container } = renderShellWithStub();
    await waitFor(() => expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true"));
    const fabs = container.querySelector("[data-phone-list-fabs]") as HTMLElement;
    expect(within(fabs).getByRole("button", { name: "Search notes" })).toBeInTheDocument();
    expect(within(fabs).queryByRole("button", { name: "New note" })).toBeNull();
  });
});

describe("AppShell - the drawer's sidebar", () => {
  it("opening the drawer, the first time or again, sends no status request", async () => {
    stubLayoutTier("overlay");
    const fetchMock = stubFetch();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(SESSION_QUERY_KEY, me);
    render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MemoryRouter initialEntries={["/"]}>
            <ActiveNoteProvider>
              <Routes>
                <Route path="*" element={<AppShell><SidebarDrawerButton /></AppShell>} />
              </Routes>
            </ActiveNoteProvider>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
    const statusCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === "/api/ai/chat/status").length;
    await waitFor(() => expect(queryClient.getQueryData(chatKeys.status("u1"))).toEqual(ON));
    expect(statusCalls()).toBe(1);
    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(await screen.findByRole("button", { name: "Open sidebar" }));
      const drawer = await screen.findByRole("dialog", { name: "Navigation" });
      await within(drawer).findByRole("tab", { name: "Chat" });
      fireEvent.keyDown(drawer, { key: "Escape" });
      await waitFor(() => expect(document.querySelector("[data-sidebar-drawer]")).toBeNull());
    }
    expect(statusCalls()).toBe(1);
  });
});

function renderShellWithStub() {
  stubFetch();
  return renderShell();
}

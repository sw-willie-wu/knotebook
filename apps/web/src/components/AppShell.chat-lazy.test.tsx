import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ChatStatusDto, UserDto } from "@knotebook/shared";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";

// The shell's lazy() keeps the first result of its import for good, so each case loads a fresh copy of the shell.
const CHAT_LAZY = "@/components/chat/ChatLazy";

const CHAT_FLAG = "knotebook:chunk-reload:chat";
const CID = "a1b2c3d4-1111-4111-8111-111111111111";

const USER: UserDto = {
  id: "u-alice",
  email: "alice@example.com",
  handle: "alice",
  displayName: "Alice",
  isAdmin: false,
  mustChangePassword: false,
  hasPassword: true,
  autoVersions: true,
  noteHeaderButtons: ["favorite", "width"],
  avatar: null,
};
const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/auth/me") return json(USER);
      if (url === "/api/groups" && method === "GET") return json([]);
      if (url === "/api/folders") return json(FOLDER_LIST_EMPTY);
      if (url === "/api/notes" && method === "GET") return json([]);
      if (url === "/api/ai/chat/status") return json(ON);
      if (url === "/api/ai/chat/conversations" && method === "GET") {
        return json({ conversations: [{ id: CID, title: "Weekly plan", updatedAt: new Date().toISOString(), unread: false }] });
      }
      return json({ error: { code: "not_found", message: "not stubbed" } }, 404);
    }),
  );
}

async function renderShell() {
  // One at a time: importing these in parallel after a module reset deadlocks on their shared imports.
  const { default: i18n } = await import("@/i18n");
  const { ActiveNoteProvider } = await import("@/lib/active-note");
  const { ThemeProvider } = await import("@/theme");
  const { AppErrorBoundary } = await import("./ErrorBoundary");
  const { AppShell } = await import("./AppShell");
  await i18n.changeLanguage("en");
  const appReload = vi.fn();
  render(
    <AppErrorBoundary reload={appReload}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ThemeProvider>
          <MemoryRouter initialEntries={["/"]}>
            <ActiveNoteProvider>
              <Routes>
                <Route path="/" element={<AppShell>{<div data-testid="page-body">body</div>}</AppShell>} />
              </Routes>
            </ActiveNoteProvider>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>
    </AppErrorBoundary>,
  );
  return { i18n, appReload };
}

const aside = () => document.querySelector("aside") as HTMLElement;

describe("AppShell - the chat tab's lazy content", () => {
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    sessionStorage.clear();
    localStorage.setItem("sidebar.tab", "chat");
    reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    stubFetch();
  });

  afterEach(() => {
    vi.doUnmock(CHAT_LAZY);
    vi.unstubAllGlobals();
    sessionStorage.clear();
    localStorage.clear();
  });

  it("chat on and the chat tab shown: the conversation list loads in the tab", async () => {
    await renderShell();
    const panel = await waitFor(() => within(aside()).getByRole("tabpanel"));
    expect(await within(panel).findByRole("link", { name: /Weekly plan/ })).toBeInTheDocument();
    expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
    expect(reload).not.toHaveBeenCalled();
  });

  it("the chunk fails after the one automatic reload: an error and a retry in the tab, the rest of the shell as usual", async () => {
    // Chromium's message for a failed dynamic import, which the error boundary classes as a chunk error.
    vi.doMock(CHAT_LAZY, () => {
      throw new TypeError("Failed to fetch dynamically imported module: http://localhost/assets/ChatLazy-abc.js");
    });
    sessionStorage.setItem(CHAT_FLAG, "1");
    const { i18n, appReload } = await renderShell();
    await waitFor(() => expect(within(aside()).getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true"));
    const panel = within(aside()).getByRole("tabpanel");
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("app.chunkLoadError"));
    expect(within(alert).getByRole("button", { name: i18n.t("app.retry") })).toBeInTheDocument();
    expect(screen.getByTestId("page-body")).toBeInTheDocument();
    expect(within(aside()).getByRole("tablist", { name: "Sidebar sections" })).toBeInTheDocument();
    expect(appReload).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    fireEvent.click(within(aside()).getByRole("tab", { name: "My notes" }));
    expect(within(aside()).getByRole("button", { name: "New note" })).toBeInTheDocument();
    expect(within(within(aside()).getByRole("tabpanel")).queryByRole("alert")).toBeNull();
  });
});

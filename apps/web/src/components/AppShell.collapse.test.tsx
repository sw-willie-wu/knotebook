import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ActiveNoteProvider } from "@/lib/active-note";
import { stubLayoutTier, type LayoutTier } from "@/test/layout-tier";
import { ThemeProvider } from "@/theme";
import { dismissAllToasts } from "@/components/ui/toast";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { AppShell, SidebarDrawerButton } from "./AppShell";
import { NarrowTopBar } from "./NarrowTopBar";
import { SIDEBAR_COLLAPSED_STORAGE_KEY, writeSidebarCollapsed } from "./sidebar-collapsed";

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

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/groups" && method === "GET") return Promise.resolve(json([]));
      if (url === "/api/auth/me") return Promise.resolve(json(USER));
      if (url === "/api/folders") return Promise.resolve(json(FOLDER_LIST_EMPTY));
      if (url === "/api/notes" && method === "GET") return Promise.resolve(json([]));
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }),
  );
}

function renderShell(tier: LayoutTier, collapsed: boolean) {
  const layout = stubLayoutTier(tier);
  if (collapsed) writeSidebarCollapsed(true);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider>
        <MemoryRouter initialEntries={["/"]}>
          <ActiveNoteProvider>
            <AppShell>
              <SidebarDrawerButton />
              <NarrowTopBar />
            </AppShell>
          </ActiveNoteProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return layout;
}

const press = (init: KeyboardEventInit & { key: string }) => fireEvent.keyDown(window, init);
const staticSidebar = () => screen.queryByRole("complementary");
const drawer = () => screen.queryByRole("dialog", { name: "Navigation" });

beforeEach(async () => {
  await i18n.changeLanguage("en");
  dismissAllToasts();
  window.localStorage.clear();
  writeSidebarCollapsed(false);
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  writeSidebarCollapsed(false);
});

describe("collapsing the sidebar at 1280 px and wider", () => {
  it("the collapse button hides the static sidebar and the choice is stored", async () => {
    renderShell("docked", false);
    const sidebar = await screen.findByRole("complementary");
    expect(sidebar).toBeInTheDocument();

    const collapse = await screen.findByRole("button", { name: "Hide sidebar" });
    expect(collapse).toHaveAttribute("title", expect.stringContaining("Hide sidebar ("));
    fireEvent.click(collapse);

    await waitFor(() => expect(staticSidebar()).not.toBeInTheDocument());
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(screen.queryByRole("button", { name: "Hide sidebar" })).not.toBeInTheDocument();
  });

  it("starts collapsed from storage and has no collapse button in the drawer", async () => {
    renderShell("docked", true);
    await screen.findAllByRole("button", { name: "Show sidebar" });
    expect(staticSidebar()).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Hide sidebar" })).not.toBeInTheDocument();

    press({ key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Navigation" });
    expect(within(dialog).getByRole("textbox", { name: "Search notes" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Hide sidebar" })).not.toBeInTheDocument();
  });

  it("collapsing from inside the sidebar moves focus to the header button, and docking from it moves focus to the collapse button", async () => {
    renderShell("docked", false);
    const collapse = await screen.findByRole("button", { name: "Hide sidebar" });
    collapse.focus();
    fireEvent.click(collapse);
    await waitFor(() => expect(staticSidebar()).not.toBeInTheDocument());
    const [dock] = screen.getAllByRole("button", { name: "Show sidebar" });
    await waitFor(() => expect(dock).toHaveFocus());

    fireEvent.click(dock!);
    const again = await screen.findByRole("button", { name: "Hide sidebar" });
    await waitFor(() => expect(again).toHaveFocus());
  });

  it("Ctrl+\\ moves focus the same way, and leaves focus elsewhere alone", async () => {
    renderShell("docked", false);
    const search = await screen.findByRole("textbox", { name: "Search notes" });
    search.focus();
    press({ key: "\\", ctrlKey: true });
    await waitFor(() => expect(staticSidebar()).not.toBeInTheDocument());
    const [dock] = screen.getAllByRole("button", { name: "Show sidebar" });
    await waitFor(() => expect(dock).toHaveFocus());

    press({ key: "\\", ctrlKey: true });
    const again = await screen.findByRole("button", { name: "Hide sidebar" });
    // Focus was on the header button, so it moves to the collapse button.
    await waitFor(() => expect(again).toHaveFocus());

    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    press({ key: "\\", ctrlKey: true });
    await waitFor(() => expect(staticSidebar()).not.toBeInTheDocument());
    expect(outside).toHaveFocus();
    outside.remove();
  });

  it("while collapsed the header button docks the sidebar back and does not open the drawer", async () => {
    renderShell("docked", true);
    const [button] = await screen.findAllByRole("button", { name: "Show sidebar" });
    expect(button).toHaveClass("h-8");
    expect(button).not.toHaveClass("xl:hidden");

    fireEvent.click(button!);

    await screen.findByRole("complementary");
    expect(drawer()).not.toBeInTheDocument();
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Open sidebar" })[0]).toHaveClass("xl:hidden");
  });

  it("the top bar of pages without a header shows at 1280 px only while collapsed", async () => {
    renderShell("docked", false);
    await screen.findByRole("complementary");
    const bar = () => screen.getByText("Knotebook", { selector: "main span" }).parentElement!;
    expect(bar()).toHaveClass("xl:hidden");
    act(() => writeSidebarCollapsed(true));
    await waitFor(() => expect(bar()).not.toHaveClass("xl:hidden"));
  });

  it("below 1280 px the header button still opens the drawer, even when the stored choice is collapsed", async () => {
    renderShell("overlay", true);
    const [button] = await screen.findAllByRole("button", { name: "Open sidebar" });
    fireEvent.click(button!);
    expect(await screen.findByRole("dialog", { name: "Navigation" })).toBeInTheDocument();
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe("1");
  });

  it("Ctrl+\\ and Cmd+\\ toggle the collapsed state", async () => {
    renderShell("docked", false);
    await screen.findByRole("complementary");

    press({ key: "\\", ctrlKey: true });
    await waitFor(() => expect(staticSidebar()).not.toBeInTheDocument());
    press({ key: "\\", metaKey: true });
    await screen.findByRole("complementary");
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it("Ctrl+\\ is ignored with Shift or Alt, on a repeat, when already handled and while a dialog is open", async () => {
    renderShell("docked", false);
    await screen.findByRole("complementary");

    const unchanged = () => {
      expect(staticSidebar()).toBeInTheDocument();
      expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
    };

    press({ key: "\\", ctrlKey: true, shiftKey: true });
    unchanged();
    press({ key: "\\", ctrlKey: true, altKey: true });
    unchanged();
    press({ key: "\\", ctrlKey: true, repeat: true });
    unchanged();
    press({ key: "\\" });
    unchanged();
    const handled = new KeyboardEvent("keydown", { key: "\\", ctrlKey: true, cancelable: true, bubbles: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    unchanged();
    const host = document.createElement("div");
    host.innerHTML = '<div role="dialog"></div>';
    document.body.appendChild(host);
    press({ key: "\\", ctrlKey: true });
    unchanged();
    host.remove();
  });

  it("Ctrl+\\ below 1280 px toggles the drawer and leaves the collapsed state alone", async () => {
    renderShell("overlay", false);
    await screen.findAllByRole("button", { name: "Open sidebar" });

    press({ key: "\\", ctrlKey: true });
    expect(await screen.findByRole("dialog", { name: "Navigation" })).toBeInTheDocument();
    press({ key: "\\", ctrlKey: true });
    await waitFor(() => expect(drawer()).not.toBeInTheDocument());
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it("Ctrl+\\ does nothing on a phone", async () => {
    renderShell("phone", false);
    await screen.findByRole("complementary");
    press({ key: "\\", ctrlKey: true });
    expect(drawer()).not.toBeInTheDocument();
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it("Ctrl+K while collapsed opens the drawer with the search focused and leaves the sidebar collapsed", async () => {
    renderShell("docked", true);
    await screen.findAllByRole("button", { name: "Show sidebar" });

    press({ key: "k", ctrlKey: true });

    const dialog = await screen.findByRole("dialog", { name: "Navigation" });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Search notes" })).toHaveFocus());
    expect(dialog).toContainElement(screen.getByRole("textbox", { name: "Search notes" }));
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(staticSidebar()).not.toBeInTheDocument();
  });

  it("the drawer stays open when the window grows past 1280 px while collapsed, and Ctrl+\\ docks and closes it", async () => {
    const layout = renderShell("overlay", true);
    press({ key: "k", ctrlKey: true });
    await screen.findByRole("dialog", { name: "Navigation" });

    act(() => layout.setLayoutTier("docked"));
    expect(drawer()).toBeInTheDocument();

    press({ key: "\\", ctrlKey: true });
    await screen.findByRole("complementary");
    await waitFor(() => expect(drawer()).not.toBeInTheDocument());
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it("the drawer closes when the window grows past 1280 px and the sidebar is not collapsed", async () => {
    const layout = renderShell("overlay", false);
    press({ key: "k", ctrlKey: true });
    await screen.findByRole("dialog", { name: "Navigation" });
    act(() => layout.setLayoutTier("docked"));
    await waitFor(() => expect(drawer()).not.toBeInTheDocument());
  });
});

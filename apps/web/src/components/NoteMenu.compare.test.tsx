import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import type { NoteDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { CollabState } from "@/collab/connection";
import { takeTitleFocusAfterOpen } from "@/lib/note-navigation-context";
import { OpenNotePagesContext, type OpenNotePage } from "@/lib/note-page-bridge";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { OWNER_PERMS } from "@/test/fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { NoteOpenerHost } from "@/test/note-opener-host";
import { openNotePage } from "@/test/open-note-page";
import { NoteMenu, SidebarNoteMenu } from "./NoteMenu";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function note(id: string, title: string, slug: string): NoteDto {
  return {
    id, title, ownerId: "u1", role: "owner", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", slug,
    slugIsCustom: true, prevSlug: null, ownerHandle: "alice", lastEdited: null, group: null, groupId: null, folderId: null, permissions: OWNER_PERMS,
  };
}
const NOTE_A = note(ID_A, "Alpha", "alpha");
const NOTE_B = note(ID_B, "Bravo", "bravo");
const NOTE_C = note(ID_C, "Charlie", "charlie");
const CONNECTED: CollabState = { phase: "connected", role: "owner" };

function Probe() {
  const location = useLocation();
  const type = useNavigationType();
  return <output data-testid="loc">{`${type} ${location.pathname}${location.search}${location.hash}`}</output>;
}

function renderMenu(element: ReactNode, { entry = "/n/alice/alpha#b-x", pages = [] as OpenNotePage[], opener = false } = {}) {
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  const setOpen = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SidebarDrawerContext.Provider value={{ setOpen, dock: () => {} }}>
        <MemoryRouter initialEntries={[entry]}>
          <OpenNotePagesContext.Provider value={pages}>
            {opener ? <NoteOpenerHost>{element}</NoteOpenerHost> : element}
            <Probe />
          </OpenNotePagesContext.Provider>
        </MemoryRouter>
      </SidebarDrawerContext.Provider>
    </QueryClientProvider>,
  );
  return { setOpen };
}

async function menuItems(trigger: HTMLElement): Promise<string[]> {
  pressTrigger(trigger);
  return (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
}

const header = (comparePicker?: (onClose: () => void) => ReactNode) => (
  <NoteMenu note={NOTE_A} state={CONNECTED} leavingRef={{ current: false }} onLeave={() => {}} onOpenEdits={() => {}} comparePicker={comparePicker} />
);
const picker = () => <div role="dialog" aria-label="picker stand-in" />;
const where = () => screen.getByTestId("loc").textContent;

function setViewport(width: number, height = 900) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
}

describe("compare view entries in the note menus", () => {
  const initialWidth = window.innerWidth;
  const initialHeight = window.innerHeight;
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    setViewport(1024, 768);
    stubLayoutTier("overlay");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    setViewport(initialWidth, initialHeight);
    takeTitleFocusAfterOpen("");
  });

  it("the header item follows Present and opens the picker it was given", async () => {
    renderMenu(header(picker));
    const items = await menuItems(screen.getByRole("button", { name: "More" }));
    expect(items.indexOf("Compare side by side…")).toBe(items.indexOf("Present") + 1);
    fireEvent.click(screen.getByRole("menuitem", { name: "Compare side by side…" }));
    expect(await screen.findByRole("dialog", { name: "picker stand-in" })).toBeInTheDocument();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the header has no item without a picker, which is how the second note's header is rendered", async () => {
    renderMenu(header());
    expect(await menuItems(screen.getByRole("button", { name: "More" }))).not.toContain("Compare side by side…");
  });

  it("neither entry shows in a window narrower than 640 px, nor on a phone, nor on a phone held sideways", async () => {
    const pages = [openNotePage({ noteId: ID_A })];
    setViewport(639);
    stubLayoutTier("compact");
    renderMenu(<>{header(picker)}<SidebarNoteMenu note={NOTE_B} /></>, { pages });
    expect(await menuItems(screen.getByRole("button", { name: "More" }))).not.toContain("Compare side by side…");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(await menuItems(screen.getByRole("button", { name: "Note actions for Bravo" }))).not.toContain("Open alongside");
    cleanup();

    setViewport(1024);
    stubLayoutTier("phone");
    renderMenu(<SidebarNoteMenu note={NOTE_B} />, { pages });
    const phone = await menuItems(screen.getByRole("button", { name: "Note actions for Bravo" }));
    expect(phone).toContain("Present");
    expect(phone).not.toContain("Open alongside");
    cleanup();

    setViewport(900, 499);
    stubLayoutTier("overlay", (query) => query === "(pointer: coarse)");
    renderMenu(<SidebarNoteMenu note={NOTE_B} />, { pages });
    expect(await menuItems(screen.getByRole("button", { name: "Note actions for Bravo" }))).not.toContain("Open alongside");
  });

  it("the header item shows from exactly 640 px", async () => {
    setViewport(640);
    stubLayoutTier("compact");
    renderMenu(header(picker));
    expect(await menuItems(screen.getByRole("button", { name: "More" }))).toContain("Compare side by side…");
  });

  it("a sidebar row offers Open alongside right after Present when another note is open", async () => {
    renderMenu(<SidebarNoteMenu note={NOTE_B} />, { pages: [openNotePage({ noteId: ID_A, state: CONNECTED })] });
    const items = await menuItems(screen.getByRole("button", { name: "Note actions for Bravo" }));
    expect(items.indexOf("Open alongside")).toBe(items.indexOf("Present") + 1);
  });

  it("no row item for either open note, nor with no note open", async () => {
    const pages = [openNotePage({ noteId: ID_A }), openNotePage({ noteId: ID_B, side: "second" })];
    renderMenu(<><SidebarNoteMenu note={NOTE_A} /><SidebarNoteMenu note={NOTE_B} /></>, { pages, entry: `/n/alice/alpha?pane=${ID_B}` });
    const first = await menuItems(screen.getByRole("button", { name: "Note actions for Alpha" }));
    expect(first).toContain("Present");
    expect(first).not.toContain("Open alongside");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const second = await menuItems(screen.getByRole("button", { name: "Note actions for Bravo" }));
    expect(second).toContain("Present");
    expect(second).not.toContain("Open alongside");
    cleanup();

    renderMenu(<SidebarNoteMenu note={NOTE_B} />, { entry: "/" });
    const home = await menuItems(screen.getByRole("button", { name: "Note actions for Bravo" }));
    expect(home).toContain("Present");
    expect(home).not.toContain("Open alongside");
  });

  it("Open alongside with one note open pushes the second note onto the same address, hash kept, and closes the drawer", async () => {
    const { setOpen } = renderMenu(<SidebarNoteMenu note={NOTE_B} />, { pages: [openNotePage({ noteId: ID_A })] });
    await menuItems(screen.getByRole("button", { name: "Note actions for Bravo" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open alongside" }));
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/alpha?pane=${ID_B}#b-x`));
    expect(setOpen).toHaveBeenCalledWith(false);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // The menu leaves focus for the second note's title, which takes it once that note shows.
    expect(screen.getByRole("button", { name: "Note actions for Bravo" })).not.toHaveFocus();
  });

  it("Open alongside while comparing replaces the second note with a push, the first note's address untouched", async () => {
    const pages = [openNotePage({ noteId: ID_A }), openNotePage({ noteId: ID_B, side: "second" })];
    const { setOpen } = renderMenu(<SidebarNoteMenu note={NOTE_C} />, { pages, entry: `/n/alice/alpha?pane=${ID_B}`, opener: true });
    await menuItems(screen.getByRole("button", { name: "Note actions for Charlie" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open alongside" }));
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/alpha?pane=${ID_C}`));
    expect(setOpen).toHaveBeenCalledWith(false);
  });
});

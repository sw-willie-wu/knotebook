import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { NoteDto } from "@knotebook/shared";
import i18n from "@/i18n";
import type { CollabState } from "@/collab/connection";
import { FavoriteToggle } from "./FavoriteToggle";
import { NoteMenu, SidebarNoteMenu } from "./NoteMenu";
import { NoteWidthMenuItems } from "./NoteWidthMenuItems";
import { NoteWidthToggle } from "./NoteWidthToggle";
import { OutlineMenuContext } from "@/components/outline/outline-menu-context";
import { useVersionsController, VersionsProvider } from "@/lib/versions-context";
import { OWNER_PERMS } from "@/test/fixtures";
import { personalNote } from "@/test/select-fixtures";
import { folderDto } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { mockWidePointer } from "@/test/wide-pointer";
import { pressTrigger } from "@/test/menu-trigger";

const NOTE = personalNote({ id: "11111111-1111-1111-1111-111111111111", title: "My Note" });
const CONNECTED: CollabState = { phase: "connected", role: "owner" };
const LINE = "---";

type Control = "favorite" | "width";

const observers = new Set<{ targets: Set<Element>; notify: () => void }>();
class FakeResizeObserver {
  private readonly entry: { targets: Set<Element>; notify: () => void };
  constructor(callback: () => void) {
    this.entry = { targets: new Set(), notify: callback };
    observers.add(this.entry);
  }
  observe(el: Element) {
    this.entry.targets.add(el);
  }
  unobserve(el: Element) {
    this.entry.targets.delete(el);
  }
  disconnect() {
    observers.delete(this.entry);
  }
}
const headerObservers = () => [...observers].filter((o) => [...o.targets].some((el) => el.tagName === "HEADER"));

/** jsdom has no layout: gives the header's buttons the size they have when the container query shows them, or none. */
function setShown(...shown: Control[]): void {
  for (const control of ["favorite", "width"] as const) {
    const size = shown.includes(control) ? 36 : 0;
    document.querySelector(`[data-header-control="${control}"]`)!.getBoundingClientRect = () => new DOMRect(0, 0, size, size);
  }
}
const resizeHeader = (...shown: Control[]) =>
  act(() => {
    setShown(...shown);
    for (const observer of headerObservers()) observer.notify();
  });

function Host({ shell, note, panels }: { shell: "header" | "sidebar"; note: NoteDto; panels: boolean }) {
  const versions = useVersionsController({ noteId: note.id, enabled: panels });
  if (shell === "sidebar") return <SidebarNoteMenu note={note} />;
  const open = panels ? () => {} : undefined;
  return (
    <VersionsProvider value={versions}>
      <OutlineMenuContext.Provider value={{ available: true, open: () => {} }}>
        <header>
          <FavoriteToggle note={note} />
          <NoteWidthToggle noteId={note.id} />
          <NoteMenu
            note={note}
            state={CONNECTED}
            leavingRef={{ current: false }}
            onLeave={() => {}}
            onOpenEdits={() => {}}
            onAddTag={() => {}}
            widthItems={(control) => <NoteWidthMenuItems noteId={note.id} {...control} />}
            onOpenComments={open}
            onOpenReferences={open}
            onOpenChat={open}
            comparePicker={() => null}
          />
        </header>
      </OutlineMenuContext.Provider>
    </VersionsProvider>
  );
}

function renderHost(shell: "header" | "sidebar", { note = NOTE, panels = true }: { note?: NoteDto; panels?: boolean } = {}): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <Host shell={shell} note={note} panels={panels} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Item names and separators in order; the phone sheet's own line under the title is left out. */
function layout(): string[] {
  const rows = [...screen.getByRole("menu").querySelectorAll('[role="menuitem"], [role="separator"]')].map((el) =>
    el.getAttribute("role") === "separator" ? LINE : el.textContent!,
  );
  return rows[0] === LINE ? rows.slice(1) : rows;
}

/** Opens the menu and waits for the lazy Export item and for the folders that bring in Move to…. */
async function open(shell: "header" | "sidebar"): Promise<void> {
  pressTrigger(screen.getByRole("button", { name: shell === "header" ? "More" : `Note actions for ${NOTE.title}` }));
  await screen.findByTestId("note-menu-move-to");
  await waitFor(() => expect(screen.getByRole("menuitem", { name: "Export" })).not.toHaveAttribute("aria-disabled", "true"));
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  window.localStorage.clear();
  observers.clear();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url === "/api/folders" ? { folders: [folderDto({ id: "f1", name: "A" })] } : url === "/api/notes/export-capabilities" ? { formats: [] } : [];
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const LAST_GROUPS = [LINE, "Move to…", "Copy to…", "Export", LINE, "Delete"];

describe("note menu layout", () => {
  it("wide header: what the header shows is left out, and AI edit history joins the view group", async () => {
    mockWidePointer(true);
    renderHost("header");
    setShown("favorite", "width");
    await open("header");
    expect(layout()).toEqual(["Copy link", "Add tag", LINE, "Present", "Compare side by side…", "AI edit history", ...LAST_GROUPS]);
  });

  it("narrower header: Width is offered once its button is gone, and Add to favorites once the star is", async () => {
    mockWidePointer(true);
    renderHost("header");
    setShown("favorite");
    await open("header");
    expect(layout()).toEqual(["Copy link", "Add tag", LINE, "Present", "Compare side by side…", "Width", "AI edit history", ...LAST_GROUPS]);
    resizeHeader();
    expect(layout().slice(0, 3)).toEqual(["Add to favorites", "Copy link", "Add tag"]);
  });

  it("sidebar row: every item stays, favorites included", async () => {
    mockWidePointer(true);
    renderHost("sidebar");
    await open("sidebar");
    expect(layout()).toEqual(["Add to favorites", "Copy link", LINE, "Present", "AI edit history", ...LAST_GROUPS]);
  });

  it("without delete permission there is no separator at the end", async () => {
    mockWidePointer(true);
    renderHost("header", { note: { ...NOTE, permissions: { ...OWNER_PERMS, delete: false } } });
    await open("header");
    expect(layout().slice(-3)).toEqual(["Move to…", "Copy to…", "Export"]);
  });

  it("phone: the panels are a group of their own, ending with AI edit history", async () => {
    stubLayoutTier("phone");
    renderHost("header");
    setShown("favorite");
    await open("header");
    expect(layout()).toEqual([
      "Copy link", "Add tag", LINE,
      "Present", "Heading outline", LINE,
      "Version history", "Comments", "References", "Chat", "AI edit history",
      ...LAST_GROUPS,
    ]);
  });

  it.each(["header", "sidebar"] as const)("phone without panels (%s): AI edit history joins the view group", async (shell) => {
    stubLayoutTier("phone");
    renderHost(shell, { panels: false });
    await open(shell);
    const rows = layout();
    const at = rows.indexOf("AI edit history");
    expect(rows[at - 1]).not.toBe(LINE);
    expect(rows.slice(at + 1)).toEqual(LAST_GROUPS);
  });

  it.each(["header", "sidebar"] as const)("phone, inside Move to… (%s): only that level is left, without Export or separators", async (shell) => {
    stubLayoutTier("phone");
    renderHost(shell);
    await open(shell);
    fireEvent.click(screen.getByTestId("note-menu-move-to"));
    await waitFor(() => expect(layout()[0]).toBe("Back"));
    const rows = layout();
    expect(rows).not.toContain(LINE);
    expect(rows).not.toContain("Export");
    expect(rows).not.toContain("Delete");
  });

  it("Export has the document-with-arrow icon", async () => {
    mockWidePointer(true);
    renderHost("header");
    await open("header");
    expect(screen.getByRole("menuitem", { name: "Export" }).querySelector("svg")).toHaveAttribute("data-icon", "file-export");
  });
});

describe("header resized while the menu is open", () => {
  it("Width and favorites leave and come back with their header buttons", async () => {
    mockWidePointer(true);
    renderHost("header");
    setShown("favorite", "width");
    await open("header");
    resizeHeader("favorite");
    expect(screen.getByRole("menuitem", { name: "Width" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Add to favorites" })).toBeNull();
    resizeHeader();
    expect(screen.getByRole("menuitem", { name: "Add to favorites" })).toBeInTheDocument();
    resizeHeader("favorite", "width");
    expect(screen.queryByRole("menuitem", { name: "Width" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Add to favorites" })).toBeNull();
  });

  it("an expanded Width that leaves takes its expanded state along: focus stays in the menu and one Esc closes it", async () => {
    mockWidePointer(false);
    renderHost("header");
    setShown("favorite");
    await open("header");
    fireEvent.click(screen.getByRole("menuitem", { name: "Width" }));
    act(() => screen.getAllByRole("menuitemradio")[0]!.focus());
    resizeHeader("favorite", "width");
    expect(screen.queryAllByRole("menuitemradio")).toHaveLength(0);
    const menu = screen.getByRole("menu");
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the header is observed only while the menu is open", async () => {
    mockWidePointer(true);
    renderHost("header");
    expect(headerObservers()).toHaveLength(0);
    await open("header");
    expect(headerObservers().length).toBeGreaterThan(0);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(headerObservers()).toHaveLength(0));
  });

  it("each header answers for its own menu", async () => {
    mockWidePointer(true);
    renderHost("header");
    setShown();
    const other = document.createElement("header");
    other.innerHTML = '<button data-header-control="favorite"></button><button data-header-control="width"></button>';
    for (const el of other.children) el.getBoundingClientRect = () => new DOMRect(0, 0, 36, 36);
    document.body.prepend(other);
    try {
      await open("header");
      expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Width" })).toBeInTheDocument();
      expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Add to favorites" })).toBeInTheDocument();
    } finally {
      other.remove();
    }
  });
});

import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import type { NoteDto, NoteHeaderButton, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import type { CollabState } from "@/collab/connection";
import { Toaster } from "@/components/ui/toast";
import { VIEWER_PERMS } from "@/test/fixtures";
import { folderDto } from "@/test/folder-fixtures";
import { stubLayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { NOTIFICATION_USER } from "@/test/notification-fixtures";
import { personalNote } from "@/test/select-fixtures";
import { mockWidePointer } from "@/test/wide-pointer";
import { CustomizeHeaderButtonsItem, NoteHeaderButtons } from "./NoteHeaderButtons";
import { NoteMenu, SidebarNoteMenu } from "./NoteMenu";
import { NoteWidthMenuItems } from "./NoteWidthMenuItems";

const compare = vi.hoisted(() => ({ offered: true }));
vi.mock("@/lib/compare-offered", () => ({ useCompareOffered: () => compare.offered }));
const present = vi.hoisted(() => vi.fn());
vi.mock("@/present/usePresentEntry", () => ({ usePresentEntry: () => ({ presentHere: present, presentNote: present }) }));

const NOTE = personalNote({ id: "11111111-1111-1111-1111-111111111111", title: "My Note" });
const CONNECTED: CollabState = { phase: "connected", role: "owner" };
const ALL: NoteHeaderButton[] = ["copy_to", "move_to", "export", "ai_edits", "compare", "present", "add_tag", "copy_link", "width", "favorite"];

interface Options {
  note?: NoteDto;
  canTag?: boolean;
  first?: boolean;
  user?: Partial<UserDto>;
}

const onAddTag = vi.fn();
const onOpenEdits = vi.fn();
const Where = () => {
  const location = useLocation();
  return <output>{`${location.pathname} ${(location.state as { backgroundLocation?: { pathname: string } } | null)?.backgroundLocation?.pathname ?? ""}`}</output>;
};

function setup(noteHeaderButtons: NoteHeaderButton[], { note = NOTE, canTag = true, first = true, user = {} }: Options = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, { ...NOTIFICATION_USER, noteHeaderButtons, ...user });
  queryClient.setQueryData(["folders"], [folderDto({ id: "f1", name: "Plans" }), folderDto({ id: "f2", name: "Deep", parentId: "f1" })]);
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/notes/my-note"]}>
        <header>
          <NoteMenu
            note={note}
            state={CONNECTED}
            leavingRef={{ current: false }}
            onLeave={() => {}}
            onOpenEdits={onOpenEdits}
            onAddTag={canTag ? onAddTag : undefined}
            widthItems={(control) => <NoteWidthMenuItems noteId={note.id} {...control} />}
            comparePicker={
              first
                ? (onClose, returnFocusRef) => (
                    <button type="button" onClick={() => { onClose(); returnFocusRef.current?.focus(); }}>
                      close picker
                    </button>
                  )
                : undefined
            }
            leading={(actions) => <NoteHeaderButtons note={note} actions={actions} onOpenEdits={onOpenEdits} />}
            lastItem={<CustomizeHeaderButtonsItem />}
          />
        </header>
        <aside>
          <SidebarNoteMenu note={note} />
        </aside>
        <Where />
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  );
}

const pins = () => [...document.querySelectorAll<HTMLElement>("[data-header-control]")].map((el) => el.dataset.headerControl);
const header = () => within(document.querySelector("header")!);
const pin = (name: string) => header().getByRole("button", { name });
/** jsdom has no layout, so a button counts as visible only once it has a size. */
const giveSizes = () => document.querySelectorAll("[data-header-control]").forEach((el) => (el.getBoundingClientRect = () => new DOMRect(0, 0, 32, 32)));
const items = () => screen.getAllByRole("menuitem").map((el) => el.textContent);

beforeEach(async () => {
  await i18n.changeLanguage("en");
  window.localStorage.clear();
  compare.offered = true;
  present.mockReset();
  onAddTag.mockReset();
  onOpenEdits.mockReset();
  mockWidePointer(true);
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url === "/api/folders" ? { folders: [folderDto({ id: "f1", name: "Plans" }), folderDto({ id: "f2", name: "Deep", parentId: "f1" })] } : url === "/api/notes/export-capabilities" ? { formats: ["pdf"] } : [];
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("which buttons there are", () => {
  it("follows the person's order", async () => {
    setup(ALL);
    await waitFor(() => expect(pins()).toEqual(ALL));
  });

  it("an empty list means none; no list means favorite and width", () => {
    setup([]);
    expect(pins()).toEqual([]);
    document.body.innerHTML = "";
    setup([], { user: { noteHeaderButtons: undefined } });
    expect(pins()).toEqual(["favorite", "width"]);
  });

  it("leaves out what this note or site doesn't offer", async () => {
    compare.offered = false;
    setup(["add_tag", "compare", "move_to", "present"], { canTag: false, note: { ...NOTE, ownerId: "u-bob", role: "viewer", permissions: VIEWER_PERMS } });
    expect(pins()).toEqual(["present"]);
  });

  it("the second note has no Compare", () => {
    setup(["compare", "present"], { first: false });
    expect(pins()).toEqual(["present"]);
  });

  it("a phone shows two, and what it can't show or do doesn't take a place", () => {
    stubLayoutTier("phone");
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(350);
    compare.offered = false;
    setup(["width", "compare", "add_tag", "present", "copy_link", "favorite"], { canTag: false });
    const visible = [...document.querySelectorAll<HTMLElement>("[data-testid=note-header-buttons] > .contents [data-header-control]")];
    expect(visible.map((el) => el.dataset.headerControl)).toEqual(["present", "copy_link"]);
    expect(pin("Favorite").parentElement).toHaveClass("hidden");
  });
});

describe("⋮ beside them", () => {
  it("leaves out every button the header shows and keeps Delete and Customize; the sidebar's ⋮ keeps everything", async () => {
    setup(ALL);
    await waitFor(() => expect(pins()).toEqual(ALL));
    giveSizes();
    pressTrigger(pin("More"));
    expect(items()).toEqual(["Delete", "Customize buttons…"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    pressTrigger(screen.getByRole("button", { name: `Note actions for ${NOTE.title}` }));
    await waitFor(() => expect(items()).toEqual(["Add to favorites", "Copy link", "Present", "AI edit history", "Move to…", "Copy to…", "Export", "Delete"]));
  });

  it("Customize opens the settings page over the note", () => {
    setup([]);
    pressTrigger(pin("More"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Customize buttons…" }));
    expect(screen.getByRole("status")).toHaveTextContent("/settings/header-buttons /notes/my-note");
  });
});

describe("pressing them", () => {
  it("Present starts within the click", () => {
    setup(["present"]);
    fireEvent.click(pin("Present"));
    expect(present).toHaveBeenCalledTimes(1);
  });

  it("Add tag runs within the click and gives focus back to its button", () => {
    setup(["add_tag"]);
    fireEvent.click(pin("Add tag"));
    expect(onAddTag).toHaveBeenCalledTimes(1);
    onAddTag.mock.calls[0]![0]();
    expect(pin("Add tag")).toHaveFocus();
  });

  it("what Add tag shows is there before the click is over, so the keyboard can open", () => {
    let show = () => {};
    const TagBox = () => {
      const [open, setOpen] = useState(false);
      show = () => setOpen(true);
      return open ? <input aria-label="tag box" /> : null;
    };
    render(<TagBox />);
    setup(["add_tag"]);
    onAddTag.mockImplementation(() => show());
    const shownInClick = vi.fn(() => screen.queryByLabelText("tag box") !== null);
    document.addEventListener("click", shownInClick, { once: true });
    fireEvent.click(pin("Add tag"));
    expect(shownInClick).toHaveReturnedWith(true);
  });

  it("Copy link copies and says so; AI edit history opens", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    setup(["copy_link", "ai_edits"]);
    fireEvent.click(pin("Copy link"));
    expect(await screen.findByText("Link copied to clipboard.")).toBeInTheDocument();
    fireEvent.click(pin("AI edit history"));
    expect(onOpenEdits).toHaveBeenCalledExactlyOnceWith(pin("AI edit history"));
  });

  it("Compare opens the picker and gets the focus back", () => {
    setup(["compare"]);
    fireEvent.click(pin("Compare side by side…"));
    fireEvent.click(screen.getByRole("button", { name: "close picker" }));
    expect(pin("Compare side by side…")).toHaveFocus();
  });

  it("Export opens straight on the formats", async () => {
    setup(["export"]);
    pressTrigger(pin("Export"));
    await waitFor(() => expect(items()).toEqual(["Markdown (plain text)", "Markdown (with attachments)", "HTML (standalone)", "PDF"]));
  });

  it("Copy to opens straight on the places and leads to the confirmation", async () => {
    setup(["copy_to"]);
    pressTrigger(pin("Copy to…"));
    expect(items()).not.toContain("Copy to…");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Make a copy" }));
    const dialog = await screen.findByRole("dialog");
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(pin("Copy to…")).toHaveFocus());
  });

  it("without a hovering pointer folders open in place; Escape goes back up before it closes", async () => {
    mockWidePointer(false);
    setup(["move_to"]);
    pressTrigger(pin("Move to…"));
    expect(items()).not.toContain("Back");
    fireEvent.click(screen.getByRole("menuitem", { name: /^Plans/ }));
    expect(items()).toContain("Back");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(items()).not.toContain("Back");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});

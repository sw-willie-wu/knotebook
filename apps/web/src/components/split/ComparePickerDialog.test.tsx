import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import type { NoteDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { takeTitleFocusAfterOpen } from "@/lib/note-navigation-context";
import { OpenNotePagesContext, type OpenNotePage } from "@/lib/note-page-bridge";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { openNotePage } from "@/test/open-note-page";
import { personalNote, sharedNote } from "@/test/select-fixtures";
import { ComparePickerDialog } from "./ComparePickerDialog";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ID_D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const NOTES: NoteDto[] = [
  personalNote({ id: ID_A, title: "Alpha plan", slug: "alpha", ownerHandle: "alice" }),
  personalNote({ id: ID_B, title: "Bravo plan", slug: "bravo", ownerHandle: "alice" }),
  personalNote({ id: ID_C, title: "Charlie notes", slug: "charlie", ownerHandle: "alice" }),
  sharedNote({ id: ID_D, title: "Delta plan", slug: "delta", ownerHandle: "bob" }),
];

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function Probe() {
  const location = useLocation();
  return <output data-testid="loc">{`${useNavigationType()} ${location.pathname}${location.search}${location.hash}`}</output>;
}

function Host({ onClosed }: { onClosed: () => void }) {
  const [open, setOpen] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={triggerRef} type="button">
        More
      </button>
      {open && (
        <ComparePickerDialog
          noteId={ID_A}
          returnFocusRef={triggerRef}
          onClose={() => {
            onClosed();
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function renderPicker({ entry = "/n/alice/alpha#b-1", pages = [openNotePage({ noteId: ID_A })] as OpenNotePage[], notes = NOTES } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/notes") return Promise.resolve(json(notes));
      if (url === "/api/folders") return Promise.resolve(json(FOLDER_LIST_EMPTY));
      if (url === "/api/groups") return Promise.resolve(json([]));
      return new Promise<Response>(() => {});
    }),
  );
  const onClosed = vi.fn();
  const setOpen = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SidebarDrawerContext.Provider value={{ setOpen, dock: () => {} }}>
        <MemoryRouter initialEntries={[entry]}>
          <OpenNotePagesContext.Provider value={pages}>
            <Host onClosed={onClosed} />
            <Probe />
          </OpenNotePagesContext.Provider>
        </MemoryRouter>
      </SidebarDrawerContext.Provider>
    </QueryClientProvider>,
  );
  return { onClosed };
}

const dialog = () => screen.getByRole("dialog", { name: "Compare with…" });
const where = () => screen.getByTestId("loc").textContent;

describe("the compare view's note picker", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    takeTitleFocusAfterOpen("");
  });

  it("lists every other note, never the note itself", async () => {
    renderPicker();
    await within(dialog()).findByRole("button", { name: /Bravo plan/ });
    expect(within(dialog()).queryByRole("button", { name: /Alpha plan/ })).toBeNull();
    expect(within(dialog()).getByRole("button", { name: /Charlie notes/ })).toBeInTheDocument();
    expect(within(dialog()).getByRole("button", { name: /Delta plan/ })).toBeInTheDocument();
  });

  it("leaves out the note it was opened for even when no view has registered that note", async () => {
    renderPicker({ pages: [] });
    await within(dialog()).findByRole("button", { name: /Bravo plan/ });
    expect(within(dialog()).queryByRole("button", { name: /Alpha plan/ })).toBeNull();
  });

  it("leaves out both open notes, and the address's second note before its view has registered", async () => {
    renderPicker({ entry: `/n/alice/alpha?pane=${ID_C}`, pages: [openNotePage({ noteId: ID_A }), openNotePage({ noteId: ID_B, side: "second" })] });
    await within(dialog()).findByRole("button", { name: /Delta plan/ });
    expect(within(dialog()).queryByRole("button", { name: /Bravo plan/ })).toBeNull();
    expect(within(dialog()).queryByRole("button", { name: /Charlie notes/ })).toBeNull();
    expect(within(dialog()).queryByRole("button", { name: /Alpha plan/ })).toBeNull();
  });

  it("the search box narrows the list by title, by the same rules as the search", async () => {
    renderPicker();
    await within(dialog()).findByRole("button", { name: /Bravo plan/ });
    fireEvent.change(within(dialog()).getByRole("searchbox", { name: "Search notes" }), { target: { value: "PLAN -bravo" } });
    expect(within(dialog()).getByRole("button", { name: /Delta plan/ })).toBeInTheDocument();
    expect(within(dialog()).queryByRole("button", { name: /Bravo plan/ })).toBeNull();
    fireEvent.change(within(dialog()).getByRole("searchbox", { name: "Search notes" }), { target: { value: "zulu" } });
    expect(within(dialog()).getByText("No notes match your search.")).toBeInTheDocument();
    fireEvent.change(within(dialog()).getByRole("searchbox", { name: "Search notes" }), { target: { value: "   " } });
    expect(within(dialog()).getByRole("button", { name: /Bravo plan/ })).toBeInTheDocument();
  });

  it("the notes with more of the words come first, and a pasted title finds its note however long it is", async () => {
    const long = "How to set up the CI pipeline for a new repo";
    renderPicker({ notes: [...NOTES, personalNote({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", title: long, slug: "ci", ownerHandle: "alice" })] });
    await within(dialog()).findByRole("button", { name: /Bravo plan/ });
    const box = within(dialog()).getByRole("searchbox", { name: "Search notes" });
    const titles = () => within(within(dialog()).getByRole("list")).getAllByRole("button").map((b) => b.firstElementChild!.textContent);
    fireEvent.change(box, { target: { value: "delta plan" } });
    expect(titles()).toEqual(["Delta plan", "Bravo plan"]);
    fireEvent.change(box, { target: { value: long } });
    expect(titles()).toEqual([long]);
  });

  it("with no other note, says so", async () => {
    renderPicker({ notes: [NOTES[0]!] });
    expect(await within(dialog()).findByText("No other notes to compare with.")).toBeInTheDocument();
  });

  it("each row names the note's location", async () => {
    renderPicker();
    const row = await within(dialog()).findByRole("button", { name: /Bravo plan/ });
    expect(row).toHaveTextContent("My notes");
  });

  it("picking pushes the note as the second one on the same address, closes the picker and asks for that note's title", async () => {
    const { onClosed } = renderPicker();
    fireEvent.click(await within(dialog()).findByRole("button", { name: /Charlie notes/ }));
    await waitFor(() => expect(where()).toBe(`PUSH /n/alice/alpha?pane=${ID_C}#b-1`));
    expect(onClosed).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "More" })).not.toHaveFocus();
    expect(takeTitleFocusAfterOpen(ID_C)).toBe(true);
  });

  it("Cancel closes without navigating and puts focus back on the menu button", async () => {
    const { onClosed } = renderPicker();
    await within(dialog()).findByRole("button", { name: /Bravo plan/ });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(where()).toBe("POP /n/alice/alpha#b-1");
    await waitFor(() => expect(screen.getByRole("button", { name: "More" })).toHaveFocus());
  });

  it("closes, with focus back on the menu button, when the window narrows below 640 while it is open", async () => {
    const width = window.innerWidth;
    const { onClosed } = renderPicker();
    await within(dialog()).findByRole("button", { name: /Bravo plan/ });
    try {
      act(() => {
        Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 639 });
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(onClosed).toHaveBeenCalledTimes(1);
      expect(where()).toBe("POP /n/alice/alpha#b-1");
      await waitFor(() => expect(screen.getByRole("button", { name: "More" })).toHaveFocus());
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    }
  });
});

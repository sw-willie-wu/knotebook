import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import { canonicalNotePath, type NoteDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ActiveNoteProvider, useActiveNote } from "@/lib/active-note";
import { OpenNotePagesContext, type OpenNotePage } from "@/lib/note-page-bridge";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { SidebarTabProvider } from "@/lib/sidebar-tab";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";
import { NoteOpenerHost } from "@/test/note-opener-host";
import { openNotePage } from "@/test/open-note-page";
import { personalNote } from "@/test/select-fixtures";
import { NoteList } from "./NoteList";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOTES: NoteDto[] = [
  personalNote({ id: ID_A, title: "Alpha note", slug: "alpha", ownerHandle: "alice" }),
  personalNote({ id: ID_B, title: "Bravo note", slug: "bravo", ownerHandle: "alice" }),
  personalNote({ id: ID_C, title: "Charlie note", slug: "charlie", ownerHandle: "alice" }),
];

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

function ActiveProbe() {
  return <output data-testid="active">{useActiveNote().activeNoteId ?? ""}</output>;
}

function renderList(entry: string, pages: OpenNotePage[], setOpen = vi.fn(), withOpener = true, shown = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/notes") return Promise.resolve(json(NOTES));
      if (url === "/api/folders") return Promise.resolve(json(FOLDER_LIST_EMPTY));
      if (url === "/api/groups") return Promise.resolve(json([]));
      return new Promise<Response>(() => {});
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[entry]}>
        <SidebarDrawerContext.Provider value={{ setOpen, dock: () => {} }}>
          <ActiveNoteProvider>
            <OpenNotePagesContext.Provider value={pages}>
              <SidebarTabProvider>
                <div role="tabpanel">
                  {withOpener ? (
                    <NoteOpenerHost shown={shown}>
                      <NoteList />
                    </NoteOpenerHost>
                  ) : (
                    <NoteList />
                  )}
                </div>
              </SidebarTabProvider>
              <LocationProbe />
              <ActiveProbe />
              {/* The compare view's second part: its title is where focus lands. */}
              <div data-split-side="second">
                <header>
                  <h1>Second title</h1>
                </header>
              </div>
            </OpenNotePagesContext.Provider>
          </ActiveNoteProvider>
        </SidebarDrawerContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { setOpen };
}

const where = () => screen.getByTestId("where").textContent;
const row = async (title: string) => within(screen.getByRole("tabpanel")).findByRole("link", { name: title });

describe("note list rows while comparing", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    localStorage.setItem("sidebar.tab", "all");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("a row click keeps the second note beside the first", async () => {
    renderList(`${canonicalNotePath(NOTES[0]!)}?pane=${ID_B}`, [openNotePage({ noteId: ID_A }), openNotePage({ noteId: ID_B, side: "second" })]);
    fireEvent.click(await row("Charlie note"));
    await waitFor(() => expect(where()).toBe(`${canonicalNotePath(NOTES[2]!)}?pane=${ID_B}`));
  });

  it("a row click keeps the second note while the compare view's code has not loaded", async () => {
    renderList(`${canonicalNotePath(NOTES[0]!)}?pane=${ID_B}`, [openNotePage({ noteId: ID_A })], vi.fn(), false);
    fireEvent.click(await row("Charlie note"));
    await waitFor(() => expect(where()).toBe(`${canonicalNotePath(NOTES[2]!)}?pane=${ID_B}`));
  });

  it("the row of a second note hidden for lack of room opens it as the first and drops the pane", async () => {
    renderList(`${canonicalNotePath(NOTES[0]!)}?pane=${ID_B}`, [openNotePage({ noteId: ID_A }), openNotePage({ noteId: ID_B, side: "second" })], vi.fn(), true, false);
    fireEvent.click(await row("Bravo note"));
    await waitFor(() => expect(where()).toBe(canonicalNotePath(NOTES[1]!)));
  });

  it("a row click with no second note leaves the address as before", async () => {
    renderList(canonicalNotePath(NOTES[0]!), [openNotePage({ noteId: ID_A })]);
    fireEvent.click(await row("Charlie note"));
    await waitFor(() => expect(where()).toBe(canonicalNotePath(NOTES[2]!)));
  });

  it("the second note's row focuses the second view: no navigation, the highlight stays, the drawer closes", async () => {
    const { setOpen } = renderList(`${canonicalNotePath(NOTES[0]!)}?pane=${ID_B}`, [
      openNotePage({ noteId: ID_A }),
      openNotePage({ noteId: ID_B, side: "second" }),
    ]);
    fireEvent.click(await row("Alpha note"));
    await waitFor(() => expect(screen.getByTestId("active").textContent).toBe(ID_A));
    fireEvent.click(await row("Bravo note"));
    expect(where()).toBe(`${canonicalNotePath(NOTES[0]!)}?pane=${ID_B}`);
    expect(screen.getByTestId("active").textContent).toBe(ID_A);
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Second title" }));
  });

  it("a pane that names the clicked note itself is dropped rather than carried", async () => {
    renderList(`${canonicalNotePath(NOTES[0]!)}?pane=${ID_B}`, [openNotePage({ noteId: ID_A })]);
    fireEvent.click(await row("Bravo note"));
    await waitFor(() => expect(where()).toBe(canonicalNotePath(NOTES[1]!)));
  });
});

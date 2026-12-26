import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, useLocation, useNavigationType } from "react-router";
import type { NoteReferenceDto } from "@knotebook/shared";
import { ChatText } from "@/components/chat/ChatText";
import { ReferenceRow } from "@/components/references/ReferenceRow";
import { useWikilinkActivate } from "@/components/wikilink/useWikilinkClick";
import type { BlockAnchorApi } from "@/hooks/block-anchor-context";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { FIND_STATE_KEY } from "@/hooks/useBlockAnchor";
import i18n from "@/i18n";
import { NoteOpenerHost } from "@/test/note-opener-host";
import { openNotePage } from "@/test/open-note-page";
import { NoteNavigationContext, useNoteNavigation } from "./note-navigation-context";
import { OpenNotePagesContext, type OpenNotePage } from "./note-page-bridge";
import type { SplitSide } from "./note-page-controls";
import { SidebarDrawerContext } from "./sidebar-drawer";
import { readPaneAnchor } from "./split-open-plan";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const START = `/n/alice/alpha?pane=${ID_B}#b-first`;

function anchorsSpy(noteId: string): BlockAnchorApi & { requestAnchor: ReturnType<typeof vi.fn> } {
  return { currentNoteId: noteId, requestAnchor: vi.fn(), scrollToTop: vi.fn() };
}

function Probe() {
  const location = useLocation();
  const type = useNavigationType();
  return (
    <>
      <output data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</output>
      <output data-testid="how">{type}</output>
      <output data-testid="state">{JSON.stringify(location.state)}</output>
    </>
  );
}

function stateOf(): Record<string, unknown> | null {
  return JSON.parse(screen.getByTestId("state").textContent ?? "null") as Record<string, unknown> | null;
}

/** The compare view's two parts, for focus to land in. */
function Parts() {
  return (
    <>
      <div data-split-side="first">
        <header>
          <h1>First title</h1>
        </header>
      </div>
      <div data-split-side="second">
        <header>
          <h1>Second title</h1>
        </header>
      </div>
    </>
  );
}

function renderAt(side: SplitSide, ui: ReactNode, pages: OpenNotePage[], setOpen = vi.fn(), shown = true) {
  render(
    <MemoryRouter initialEntries={[START]}>
      <SidebarDrawerContext.Provider value={{ setOpen, dock: () => {} }}>
        <OpenNotePagesContext.Provider value={pages}>
          <NoteOpenerHost shown={shown}>
            <NoteNavigationContext.Provider value={side}>{ui}</NoteNavigationContext.Provider>
          </NoteOpenerHost>
          <Parts />
          <Probe />
        </OpenNotePagesContext.Provider>
      </SidebarDrawerContext.Provider>
    </MemoryRouter>,
  );
  return { setOpen };
}

const where = () => screen.getByTestId("where").textContent;

let navigation!: ReturnType<typeof useNoteNavigation>;
function Navigator() {
  navigation = useNoteNavigation();
  return null;
}

let activate!: ReturnType<typeof useWikilinkActivate>;
function Activator() {
  activate = useWikilinkActivate();
  return null;
}

describe("opening a note from a view of the compare view", () => {
  const firstAnchors = anchorsSpy(ID_A);
  const secondAnchors = anchorsSpy(ID_B);
  const pages = () => [
    openNotePage({ noteId: ID_A, side: "first", anchors: firstAnchors }),
    openNotePage({ noteId: ID_B, side: "second", anchors: secondAnchors }),
  ];

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    await import("@/i18n/references-strings");
    firstAnchors.requestAnchor.mockClear();
    secondAnchors.requestAnchor.mockClear();
  });
  afterEach(() => cleanup());

  it("the second view replaces the pane with a push, and the first note's address and hash stay", () => {
    renderAt("second", <Navigator />, pages());
    act(() => navigation.open({ href: `/notes/${ID_C}`, noteId: ID_C }));
    expect(where()).toBe(`/n/alice/alpha?pane=${ID_C}#b-first`);
    expect(screen.getByTestId("how").textContent).toBe("PUSH");
  });

  it("the second view names the target by the id in a /notes address when none is given", () => {
    renderAt("second", <Navigator />, pages());
    act(() => navigation.open({ href: `/notes/${ID_C.toUpperCase()}#b-sec` }));
    expect(where()).toBe(`/n/alice/alpha?pane=${ID_C}#b-first`);
  });

  it("the second view hands the section to the note it opens, not the address", () => {
    renderAt("second", <Navigator />, pages());
    act(() => navigation.open({ href: `/notes/${ID_C}`, noteId: ID_C, anchorBlockId: "sec", findText: "needle" }));
    expect(where()).toBe(`/n/alice/alpha?pane=${ID_C}#b-first`);
    expect(readPaneAnchor(stateOf())).toEqual({ noteId: ID_C, blockId: "sec", findText: "needle" });
  });

  it("the second view leaves the compare view for an address that names no note id", () => {
    renderAt("second", <Navigator />, pages());
    act(() => navigation.open({ href: "/n/bob/plan" }));
    expect(where()).toBe("/n/bob/plan");
  });

  it("the second view focuses the first note instead of opening it twice, and asks it to scroll", () => {
    const { setOpen } = renderAt("second", <Navigator />, pages());
    act(() => navigation.open({ href: `/notes/${ID_A}`, noteId: ID_A, anchorBlockId: "sec" }));
    expect(where()).toBe(START);
    expect(firstAnchors.requestAnchor).toHaveBeenCalledWith("sec");
    expect(secondAnchors.requestAnchor).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "First title" }));
    expect(setOpen).toHaveBeenCalledWith(false);
  });

  it("the first view, and the sidebar, change the route and take the pane along", () => {
    renderAt("first", <Navigator />, pages());
    act(() => navigation.open({ href: `/n/alice/charlie#b-sec`, noteId: ID_C }));
    expect(where()).toBe(`/n/alice/charlie?pane=${ID_B}#b-sec`);
  });

  it("an address that is not a note page does not take the pane along", () => {
    renderAt("first", <Navigator />, pages());
    act(() => navigation.open({ href: "/chat" }));
    expect(where()).toBe("/chat");
  });

  it("keeps the pane in the address while the second view is not registered", () => {
    renderAt("first", <Navigator />, [openNotePage({ noteId: ID_A, anchors: firstAnchors })]);
    act(() => navigation.open({ href: "/n/alice/charlie", noteId: ID_C }));
    expect(where()).toBe(`/n/alice/charlie?pane=${ID_B}`);
  });

  it("a link to a second note that is hidden for lack of room opens it as the first note and drops the pane", () => {
    renderAt("first", <Navigator />, pages(), vi.fn(), false);
    act(() => navigation.open({ href: "/n/alice/bravo", noteId: ID_B }));
    expect(where()).toBe("/n/alice/bravo");
    expect(screen.getByTestId("how").textContent).toBe("PUSH");
    expect(secondAnchors.requestAnchor).not.toHaveBeenCalled();
  });

  it("a second view's link to its own note scrolls it and adds no history entry", () => {
    renderAt("second", <Navigator />, pages());
    act(() => navigation.open({ href: `/notes/${ID_B}#b-sec`, noteId: ID_B }));
    expect(where()).toBe(START);
    expect(screen.getByTestId("how").textContent).toBe("POP");
    expect(secondAnchors.requestAnchor).toHaveBeenCalledWith("sec");
  });

  function RowLink({ href, noteId }: { href: string; noteId: string }) {
    const props = useNoteNavigation().link({ href, noteId });
    return (
      <Link to={props.to} state={props.state} onClick={props.onClick}>
        row
      </Link>
    );
  }

  it("a link's address follows the address bar, not a registration from before the last one", () => {
    // The registry still names C as the second note; the address already shows B.
    renderAt("first", <RowLink href="/n/alice/charlie" noteId={ID_C} />, [
      openNotePage({ noteId: ID_A, side: "first", anchors: firstAnchors }),
      openNotePage({ noteId: ID_C, side: "second", anchors: anchorsSpy(ID_C) }),
    ]);
    expect(screen.getByRole("link", { name: "row" })).toHaveAttribute("href", `/n/alice/charlie?pane=${ID_B}`);
  });

  describe("wikilinks", () => {
    function renderWiki(side: SplitSide, own: BlockAnchorApi) {
      return renderAt(
        side,
        <BlockAnchorContext.Provider value={own}>
          <Activator />
        </BlockAnchorContext.Provider>,
        pages(),
      );
    }

    it("a link to another note from the second view pushes ?pane=", () => {
      renderWiki("second", secondAnchors);
      act(() => activate({ href: `/notes/${ID_C}`, targetNoteId: ID_C, anchorBlockId: "", broken: false }));
      expect(where()).toBe(`/n/alice/alpha?pane=${ID_C}#b-first`);
      expect(screen.getByTestId("how").textContent).toBe("PUSH");
    });

    it("a link to a section of another note from the second view hands the section over and keeps the first note's hash", () => {
      renderWiki("second", secondAnchors);
      act(() => activate({ href: `/notes/${ID_C}#b-sec`, targetNoteId: ID_C, anchorBlockId: "sec", broken: false, findText: "needle" }));
      expect(where()).toBe(`/n/alice/alpha?pane=${ID_C}#b-first`);
      expect(readPaneAnchor(stateOf())).toEqual({ noteId: ID_C, blockId: "sec", findText: "needle" });
    });

    it("a same-note anchor in the second view scrolls it and writes no address", () => {
      renderWiki("second", secondAnchors);
      act(() => activate({ href: `/notes/${ID_B}#b-sec`, targetNoteId: ID_B, anchorBlockId: "sec", broken: false }));
      expect(secondAnchors.requestAnchor).toHaveBeenCalledWith("sec");
      expect(where()).toBe(START);
      expect(screen.getByTestId("how").textContent).toBe("POP");
    });

    it("a same-note search hit in the second view scrolls it and leaves the address and state alone", () => {
      renderWiki("second", secondAnchors);
      act(() => activate({ href: `/notes/${ID_B}`, targetNoteId: ID_B, anchorBlockId: "", broken: false, findText: "needle" }));
      expect(secondAnchors.requestAnchor).toHaveBeenCalledWith("_top", "needle");
      expect(where()).toBe(START);
      expect(stateOf()).toBeNull();
    });

    it("a same-note anchor in the first view still writes its hash", () => {
      renderWiki("first", firstAnchors);
      act(() => activate({ href: `/notes/${ID_A}#b-sec`, targetNoteId: ID_A, anchorBlockId: "sec", broken: false }));
      expect(firstAnchors.requestAnchor).toHaveBeenCalledWith("sec");
      expect(where()).toBe(`/n/alice/alpha?pane=${ID_B}#b-sec`);
    });

    it("a search hit in the second note, picked in the sidebar, scrolls the second view and navigates nowhere", () => {
      const { setOpen } = renderWiki("first", firstAnchors);
      act(() => activate({ href: `/notes/${ID_B}#b-sec`, targetNoteId: ID_B, anchorBlockId: "sec", broken: false, findText: "needle" }));
      expect(secondAnchors.requestAnchor).toHaveBeenCalledWith("sec", "needle");
      expect(firstAnchors.requestAnchor).not.toHaveBeenCalled();
      expect(where()).toBe(START);
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Second title" }));
      expect(setOpen).toHaveBeenCalledWith(false);
    });

    it("a hit in the first note from the sidebar still takes the same-note path", () => {
      renderWiki("first", firstAnchors);
      act(() => activate({ href: `/notes/${ID_A}`, targetNoteId: ID_A, anchorBlockId: "", broken: false, findText: "needle" }));
      expect(firstAnchors.requestAnchor).toHaveBeenCalledWith("_top", "needle");
      expect(stateOf()).toEqual({ [FIND_STATE_KEY]: "needle" });
    });

    it("a hit in another note from the sidebar keeps the pane and carries the find text in state", () => {
      renderWiki("first", firstAnchors);
      act(() => activate({ href: `/n/alice/charlie#b-sec`, targetNoteId: ID_C, anchorBlockId: "sec", broken: false, findText: "needle" }));
      expect(where()).toBe(`/n/alice/charlie?pane=${ID_B}#b-sec`);
      expect(stateOf()).toEqual({ [FIND_STATE_KEY]: "needle" });
    });
  });

  describe("a link in an answer", () => {
    const text = `see [Charlie](${window.location.origin}/notes/${ID_C})`;

    it("from the second view pushes ?pane=", () => {
      renderAt("second", <ChatText text={text} />, pages());
      fireEvent.click(screen.getByRole("link"));
      expect(where()).toBe(`/n/alice/alpha?pane=${ID_C}#b-first`);
    });

    it("naming a section from the second view hands the section to the note it opens", () => {
      renderAt("second", <ChatText text={`see [Charlie](${window.location.origin}/notes/${ID_C}#b-sec)`} />, pages());
      fireEvent.click(screen.getByRole("link"));
      expect(readPaneAnchor(stateOf())).toEqual({ noteId: ID_C, blockId: "sec" });
    });

    it("naming a section of the other view's note scrolls that view", () => {
      renderAt("first", <ChatText text={`see [Bravo](${window.location.origin}/notes/${ID_B}#b-sec)`} />, pages());
      fireEvent.click(screen.getByRole("link"));
      expect(secondAnchors.requestAnchor).toHaveBeenCalledWith("sec");
      expect(where()).toBe(START);
    });

    it("from the first view keeps the pane", () => {
      renderAt("first", <ChatText text={text} />, pages());
      fireEvent.click(screen.getByRole("link"));
      expect(where()).toBe(`/notes/${ID_C}?pane=${ID_B}`);
    });
  });

  describe("a note reference", () => {
    const reference: NoteReferenceDto = { id: "r1", kind: "note", accessible: true, noteId: ID_C, title: "Charlie", path: "/n/alice/charlie" };
    const row = (
      <ReferenceRow reference={reference} owner={{ fileHref: () => "", noteLinkState: undefined }} canEdit={false} onRemove={() => {}} removeDisabled={false} />
    );

    it("opened from the second note's panel replaces ?pane= and leaves the first note alone", () => {
      renderAt("second", row, pages());
      fireEvent.click(screen.getByRole("link", { name: i18n.t("references.open") }));
      expect(where()).toBe(`/n/alice/alpha?pane=${ID_C}#b-first`);
    });

    it("opened from the first note's panel changes the route and keeps the pane", () => {
      renderAt("first", row, pages());
      fireEvent.click(screen.getByRole("link", { name: i18n.t("references.open") }));
      expect(where()).toBe(`/n/alice/charlie?pane=${ID_B}`);
    });

    it("the other view's note is focused, not opened", () => {
      renderAt("first", <ReferenceRow reference={{ ...reference, noteId: ID_B }} owner={{ fileHref: () => "", noteLinkState: undefined }} canEdit={false} onRemove={() => {}} removeDisabled={false} />, pages());
      fireEvent.click(screen.getByRole("link", { name: i18n.t("references.open") }));
      expect(where()).toBe(START);
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Second title" }));
    });
  });
});

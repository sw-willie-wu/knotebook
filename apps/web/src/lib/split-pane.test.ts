import { describe, expect, it } from "vitest";
import { paneAnchorState, planNoteOpen, readPaneAnchor } from "./split-open-plan";
import { noteIdOfHref, noteParamsKey, noteRouteParamsKey, readPaneNoteId, withoutPane, withPaneNoteId } from "./split-pane";

const ID = "123e4567-e89b-42d3-a456-426614174000";

describe("split-pane URL helpers", () => {
  it("reads a valid note id and rejects anything else", () => {
    expect(readPaneNoteId(`?pane=${ID}`)).toBe(ID);
    expect(readPaneNoteId("")).toBeNull();
    expect(readPaneNoteId("?pane=../admin")).toBeNull();
  });
  it("sets and clears the pane while preserving other params", () => {
    expect(withPaneNoteId("?q=a", ID)).toBe(`?q=a&pane=${ID}`);
    expect(withPaneNoteId("?pane=other", ID)).toBe(`?pane=${ID}`);
    expect(withoutPane(`?q=a&pane=${ID}`)).toBe("?q=a");
    expect(withoutPane(`?pane=${ID}`)).toBe("");
  });
  it("reads an upper-case id as lower case", () => {
    expect(readPaneNoteId(`?pane=${ID.toUpperCase()}`)).toBe(ID);
  });
});

const OTHER = "223e4567-e89b-42d3-a456-426614174000";
const FIRST = { side: "first", noteId: ID } as const;
const SECOND = { side: "second", noteId: OTHER } as const;

describe("planNoteOpen", () => {
  const base = { open: [FIRST, SECOND], search: `?pane=${OTHER}`, noteId: null } as const;

  it("reads a note id from a /notes address only", () => {
    expect(noteIdOfHref(`/notes/${ID.toUpperCase()}#b-x`)).toBe(ID);
    expect(noteIdOfHref(`/notes/${ID}?q=1`)).toBe(ID);
    expect(noteIdOfHref("/n/alice/plan")).toBeNull();
    expect(noteIdOfHref(`/notes/${ID}/extra`)).toBeNull();
  });

  it("focuses the other view's note, matched without regard to case", () => {
    expect(planNoteOpen({ ...base, side: "first", href: "/n/alice/b", noteId: OTHER.toUpperCase() })).toEqual({ kind: "focus", side: "second" });
    expect(planNoteOpen({ ...base, side: "second", href: `/notes/${ID}` })).toEqual({ kind: "focus", side: "first" });
  });

  it("a second view's link to its own note is a focus, not another history entry", () => {
    expect(planNoteOpen({ ...base, side: "second", href: "/n/alice/b", noteId: OTHER })).toEqual({ kind: "focus", side: "second" });
  });

  it("the first view changes the route and carries the pane to another note page", () => {
    expect(planNoteOpen({ ...base, side: "first", href: "/n/alice/c#b-x", noteId: "c" })).toEqual({
      kind: "route",
      to: { pathname: "/n/alice/c", search: `?pane=${OTHER}`, hash: "#b-x" },
    });
  });

  it("the first view leaves the address as given when there is no pane, the pane is the target, or the page is not a note", () => {
    expect(planNoteOpen({ ...base, side: "first", search: "", href: "/n/alice/c" })).toEqual({ kind: "route", to: "/n/alice/c" });
    expect(planNoteOpen({ ...base, open: [FIRST], side: "first", href: "/n/alice/b", noteId: OTHER })).toEqual({ kind: "route", to: "/n/alice/b" });
    expect(planNoteOpen({ ...base, side: "first", href: "/chat" })).toEqual({ kind: "route", to: "/chat" });
  });

  it("the second view names the pane when it has an id, and changes the route (closing the compare view) when it has none", () => {
    expect(planNoteOpen({ ...base, side: "second", href: "/n/alice/c", noteId: "c" })).toEqual({ kind: "pane", noteId: "c" });
    expect(planNoteOpen({ ...base, side: "second", href: `/notes/${ID.replace("1", "9")}` })).toEqual({ kind: "pane", noteId: ID.replace("1", "9") });
    expect(planNoteOpen({ ...base, side: "second", href: "/n/alice/c" })).toEqual({ kind: "route", to: "/n/alice/c" });
  });
});

describe("pane anchor state", () => {
  it("round-trips, and reads nothing from other state", () => {
    const anchor = { noteId: ID, blockId: "sec", findText: "needle" };
    expect(readPaneAnchor(paneAnchorState(anchor))).toEqual(anchor);
    expect(readPaneAnchor(paneAnchorState({ noteId: ID, blockId: "sec" }))).toEqual({ noteId: ID, blockId: "sec" });
    expect(paneAnchorState(null)).toBeUndefined();
    expect(readPaneAnchor(null)).toBeNull();
    expect(readPaneAnchor({ kbPaneAnchor: { noteId: 1, blockId: "x" } })).toBeNull();
  });
});

describe("note route params key", () => {
  it("names the three route forms as the note page does", () => {
    expect(noteParamsKey({ groupId: "g1", slug: "plan" })).toBe("g:g1/plan");
    expect(noteParamsKey({ handle: "alice", slug: "plan" })).toBe("n:alice/plan");
    expect(noteParamsKey({ ref: "legacy" })).toBe("ref:legacy");
  });
  it("reads the key from a pathname, decoded, and is null off note routes", () => {
    expect(noteRouteParamsKey("/g/g1/plan")).toBe("g:g1/plan");
    expect(noteRouteParamsKey("/n/alice/%E7%AD%86%E8%A8%98")).toBe("n:alice/筆記");
    expect(noteRouteParamsKey(`/notes/${ID}`)).toBe(`ref:${ID}`);
    expect(noteRouteParamsKey("/")).toBeNull();
    expect(noteRouteParamsKey("/chat")).toBeNull();
    expect(noteRouteParamsKey("/n/alice/plan/extra")).toBeNull();
  });
});

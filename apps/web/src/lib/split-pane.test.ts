import { describe, expect, it } from "vitest";
import { noteParamsKey, noteRouteParamsKey, readPaneNoteId, withoutPane, withPaneNoteId } from "./split-pane";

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

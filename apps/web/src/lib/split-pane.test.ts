import { describe, expect, it } from "vitest";
import { isOpenInPaneClick, readPaneNoteId, withoutPane, withPaneNoteId } from "./split-pane";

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
  it("only a plain alt+left-click opens in the pane", () => {
    const base = { button: 0, altKey: true, metaKey: false, ctrlKey: false, shiftKey: false };
    expect(isOpenInPaneClick(base)).toBe(true);
    expect(isOpenInPaneClick({ ...base, altKey: false })).toBe(false);
    expect(isOpenInPaneClick({ ...base, ctrlKey: true })).toBe(false);
    expect(isOpenInPaneClick({ ...base, button: 1 })).toBe(false);
  });
});

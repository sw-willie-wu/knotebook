import { describe, expect, it } from "vitest";
import {
  SPLIT_DIVIDER,
  SPLIT_MIN_VIEWPORT_WIDTH,
  SPLIT_NOTE_MIN_HEIGHT,
  SPLIT_NOTE_MIN_WIDTH,
  SPLIT_PANEL_GAP,
  SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT,
  isCompareOffered,
  notesAreaWidth,
  pickLayout,
  type SplitLayoutInput,
} from "./split-layout";

const ROW_W = 2 * SPLIT_NOTE_MIN_WIDTH + SPLIT_DIVIDER;
const STACK_H = 2 * SPLIT_NOTE_MIN_HEIGHT + SPLIT_DIVIDER;
const PANEL = 320;
const base: SplitLayoutInput = { mainWidth: 5000, mainHeight: 5000, panelOwned: false, panelWidth: PANEL };

describe("pickLayout", () => {
  it.each([
    ["exactly the row threshold", ROW_W, "row"],
    ["one below the row threshold", ROW_W - 1, "stacked"],
    ["one above the row threshold", ROW_W + 1, "row"],
  ] as const)("width, no panel: %s", (_n, mainWidth, expected) => {
    expect(pickLayout({ ...base, mainWidth })).toBe(expected);
  });

  it.each([
    ["exactly the stacking minimum", STACK_H, "stacked"],
    ["one below the stacking minimum", STACK_H - 1, "first-only"],
    ["one above the stacking minimum", STACK_H + 1, "stacked"],
  ] as const)("height when too narrow for a row: %s", (_n, mainHeight, expected) => {
    expect(pickLayout({ ...base, mainWidth: ROW_W - 1, mainHeight })).toBe(expected);
  });

  it("height does not matter while the width fits a row", () => {
    expect(pickLayout({ ...base, mainWidth: ROW_W, mainHeight: 0 })).toBe("row");
  });

  it.each([
    ["exactly", 0, "row"],
    ["one below", -1, "stacked"],
    ["one above", 1, "row"],
  ] as const)("width with an open panel, %s the threshold", (_n, delta, expected) => {
    const mainWidth = ROW_W + PANEL + SPLIT_PANEL_GAP + delta;
    expect(pickLayout({ ...base, mainWidth, panelOwned: true })).toBe(expected);
  });

  it("a panel that is not owned takes nothing off the width, whatever its width", () => {
    expect(pickLayout({ ...base, mainWidth: ROW_W, panelWidth: 560 })).toBe("row");
  });

  it("an owned panel can push straight to first only on a short window", () => {
    const input = { ...base, mainWidth: ROW_W + PANEL + SPLIT_PANEL_GAP - 1, mainHeight: STACK_H - 1, panelOwned: true };
    expect(pickLayout(input)).toBe("first-only");
  });

  it("notes area width subtracts the panel and the gap only while owned", () => {
    expect(notesAreaWidth({ mainWidth: 1000, panelOwned: true, panelWidth: PANEL })).toBe(1000 - PANEL - SPLIT_PANEL_GAP);
    expect(notesAreaWidth({ mainWidth: 1000, panelOwned: false, panelWidth: PANEL })).toBe(1000);
  });

  it("gives the same answer for the same inputs, so a re-flow cannot flap", () => {
    for (const mainWidth of [ROW_W - 1, ROW_W, ROW_W + 1]) {
      const input = { ...base, mainWidth, mainHeight: STACK_H };
      const first = pickLayout(input);
      expect(pickLayout(input)).toBe(first);
      expect(pickLayout({ ...input })).toBe(first);
    }
  });
});

describe("isCompareOffered", () => {
  const tall = SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT + 400;
  it.each([
    ["at the minimum width", SPLIT_MIN_VIEWPORT_WIDTH, true],
    ["one below the minimum width", SPLIT_MIN_VIEWPORT_WIDTH - 1, false],
    ["one above the minimum width", SPLIT_MIN_VIEWPORT_WIDTH + 1, true],
  ] as const)("width: %s", (_n, width, expected) => {
    expect(isCompareOffered({ width, height: tall, coarsePointer: false })).toBe(expected);
  });

  it.each([
    ["coarse pointer, one below the height limit", true, SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT - 1, false],
    ["coarse pointer, exactly at the height limit", true, SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT, true],
    ["coarse pointer, above the height limit (tablet)", true, SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT + 1, true],
    ["fine pointer, short window", false, SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT - 1, true],
    ["fine pointer, very short window", false, 1, true],
  ] as const)("phone held sideways: %s", (_n, coarsePointer, height, expected) => {
    expect(isCompareOffered({ width: 900, height, coarsePointer })).toBe(expected);
  });
});

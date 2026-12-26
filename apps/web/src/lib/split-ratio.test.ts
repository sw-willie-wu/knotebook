import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SPLIT_DIVIDER, SPLIT_NOTE_MIN_HEIGHT, SPLIT_NOTE_MIN_WIDTH } from "./split-layout";
import { SPLIT_NOTE_MIN_SIZE, SPLIT_RATIO_DEFAULT, SPLIT_RATIO_STORAGE_KEYS, clampSplitRatio, readSplitRatio, writeSplitRatio } from "./split-ratio";

const ROW = SPLIT_RATIO_STORAGE_KEYS.row;
const STACKED = SPLIT_RATIO_STORAGE_KEYS.stacked;

beforeEach(() => window.localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("split ratio storage", () => {
  it("uses two different keys", () => {
    expect(ROW).not.toBe(STACKED);
  });

  it("returns the default when nothing is stored", () => {
    expect(readSplitRatio("row")).toBe(SPLIT_RATIO_DEFAULT);
    expect(readSplitRatio("stacked")).toBe(SPLIT_RATIO_DEFAULT);
  });

  it("round-trips a value, rounded to 0.01", () => {
    writeSplitRatio("row", 0.3333);
    expect(window.localStorage.getItem(ROW)).toBe("0.33");
    expect(readSplitRatio("row")).toBe(0.33);
  });

  it("keeps the two orientations independent", () => {
    writeSplitRatio("row", 0.3);
    writeSplitRatio("stacked", 0.7);
    expect(readSplitRatio("row")).toBe(0.3);
    expect(readSplitRatio("stacked")).toBe(0.7);
    writeSplitRatio("row", SPLIT_RATIO_DEFAULT);
    expect(window.localStorage.getItem(ROW)).toBeNull();
    expect(readSplitRatio("stacked")).toBe(0.7);
  });

  it("removes the key when the value rounds to the default", () => {
    writeSplitRatio("stacked", 0.7);
    writeSplitRatio("stacked", 0.501);
    expect(window.localStorage.getItem(STACKED)).toBeNull();
  });

  it.each(["abc", "", " ", "NaN", "Infinity", "0", "1", "-0.2", "1.5", "0x", "[0.3]"])("reads %j as the default", (raw) => {
    window.localStorage.setItem(ROW, raw);
    expect(readSplitRatio("row")).toBe(SPLIT_RATIO_DEFAULT);
  });

  it("does not store a value outside 0..1 or a non-number", () => {
    for (const bad of [0, 1, -1, 2, Number.NaN, Number.POSITIVE_INFINITY]) writeSplitRatio("row", bad);
    expect(window.localStorage.getItem(ROW)).toBeNull();
  });

  it("tolerates unreadable and unwritable storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readSplitRatio("row")).toBe(SPLIT_RATIO_DEFAULT);
    expect(() => writeSplitRatio("row", 0.3)).not.toThrow();
    expect(() => writeSplitRatio("row", SPLIT_RATIO_DEFAULT)).not.toThrow();
  });
});

describe.each(["row", "stacked"] as const)("clampSplitRatio (%s)", (orientation) => {
  const min = SPLIT_NOTE_MIN_SIZE[orientation];
  const content = 4 * min;
  const axis = content + SPLIT_DIVIDER;
  const low = min / content;

  it("leaves a ratio that already fits", () => {
    expect(clampSplitRatio(0.4, axis, orientation)).toBe(0.4);
  });

  it("keeps the first note at the minimum at the low end", () => {
    expect(clampSplitRatio(0, axis, orientation)).toBeCloseTo(low, 10);
    expect(clampSplitRatio(0.01, axis, orientation) * content).toBeCloseTo(min, 6);
  });

  it("keeps the second note at the minimum at the high end", () => {
    expect(clampSplitRatio(1, axis, orientation)).toBeCloseTo(1 - low, 10);
    expect((1 - clampSplitRatio(0.99, axis, orientation)) * content).toBeCloseTo(min, 6);
  });

  it("is exact at the boundary and just inside it", () => {
    expect(clampSplitRatio(low, axis, orientation)).toBeCloseTo(low, 10);
    expect(clampSplitRatio(low + 0.01, axis, orientation)).toBeCloseTo(low + 0.01, 10);
  });

  it("re-clamps a stored ratio after a resize that makes it invalid", () => {
    const stored = 0.2;
    expect(clampSplitRatio(stored, 10 * min + SPLIT_DIVIDER, orientation)).toBe(stored);
    expect(clampSplitRatio(stored, 3 * min + SPLIT_DIVIDER, orientation)).toBeCloseTo(1 / 3, 10);
  });

  it("falls back to the default when both minimums cannot fit", () => {
    const tight = 2 * min + SPLIT_DIVIDER;
    expect(clampSplitRatio(0.3, tight, orientation)).toBe(SPLIT_RATIO_DEFAULT);
    expect(clampSplitRatio(0.3, tight - 1, orientation)).toBe(SPLIT_RATIO_DEFAULT);
    expect(clampSplitRatio(0.3, tight + 100, orientation)).toBeGreaterThanOrEqual(min / (tight + 100 - SPLIT_DIVIDER));
  });

  it("falls back to the default for non-finite input", () => {
    expect(clampSplitRatio(Number.NaN, axis, orientation)).toBe(SPLIT_RATIO_DEFAULT);
    expect(clampSplitRatio(0.4, Number.NaN, orientation)).toBe(SPLIT_RATIO_DEFAULT);
  });
});

describe("clampSplitRatio minimums", () => {
  it("side by side keeps each note as wide as the row layout needs; stacked keeps each as high as stacking needs", () => {
    expect(SPLIT_NOTE_MIN_SIZE).toEqual({ row: SPLIT_NOTE_MIN_WIDTH, stacked: SPLIT_NOTE_MIN_HEIGHT });
    expect(clampSplitRatio(0, 1000 + SPLIT_DIVIDER, "row")).toBeCloseTo(SPLIT_NOTE_MIN_WIDTH / 1000, 10);
    expect(clampSplitRatio(0, 1000 + SPLIT_DIVIDER, "stacked")).toBeCloseTo(SPLIT_NOTE_MIN_HEIGHT / 1000, 10);
  });
});

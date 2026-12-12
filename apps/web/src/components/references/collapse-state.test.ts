import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetCollapseStateForTests, isCategoryCollapsed, setCategoryCollapsed } from "./collapse-state";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  __resetCollapseStateForTests();
});

describe("collapse state", () => {
  it("defaults to expanded and stores each category under its own key", () => {
    expect(isCategoryCollapsed("file")).toBe(false);
    setCategoryCollapsed("file", true);
    expect(window.localStorage.getItem("references.collapsed.file")).toBe("1");
    expect(isCategoryCollapsed("file")).toBe(true);
    expect(isCategoryCollapsed("note")).toBe(false);
    expect(isCategoryCollapsed("link")).toBe(false);
    setCategoryCollapsed("file", false);
    expect(window.localStorage.getItem("references.collapsed.file")).toBeNull();
  });

  it("keeps a toggle in memory when the write fails, and a later successful write takes over", () => {
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    setCategoryCollapsed("link", true);
    expect(isCategoryCollapsed("link")).toBe(true);
    set.mockRestore();
    setCategoryCollapsed("link", false);
    expect(isCategoryCollapsed("link")).toBe(false);
  });

  it("reads as expanded when storage cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(isCategoryCollapsed("note")).toBe(false);
  });
});

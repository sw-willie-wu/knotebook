import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  isSidebarCollapsed,
  readSidebarCollapsed,
  useSidebarCollapsed,
  writeSidebarCollapsed,
} from "./sidebar-collapsed";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  writeSidebarCollapsed(false);
});

describe("sidebar collapsed storage", () => {
  it("defaults to not collapsed", () => {
    expect(readSidebarCollapsed()).toBe(false);
  });

  it("stores true as 1 and removes the key when false", () => {
    writeSidebarCollapsed(true);
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(readSidebarCollapsed()).toBe(true);
    writeSidebarCollapsed(false);
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
    expect(readSidebarCollapsed()).toBe(false);
  });

  it.each(["true", "0", "", "yes", "2"])("reads %j as not collapsed", (raw) => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, raw);
    expect(readSidebarCollapsed()).toBe(false);
  });

  it("falls back to not collapsed when storage throws on read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readSidebarCollapsed()).toBe(false);
  });

  it("keeps the choice for the session when storage throws on write", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    writeSidebarCollapsed(true);
    expect(isSidebarCollapsed()).toBe(true);
  });

  it("notifies hook subscribers when written", () => {
    const { result } = renderHook(() => useSidebarCollapsed());
    expect(result.current).toBe(false);
    act(() => writeSidebarCollapsed(true));
    expect(result.current).toBe(true);
    act(() => writeSidebarCollapsed(false));
    expect(result.current).toBe(false);
  });
});

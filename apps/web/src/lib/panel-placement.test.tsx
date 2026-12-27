import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { stubLayoutTier, type LayoutTier } from "@/test/layout-tier";
import { PanelPlacementContext, usePanelFloats, usePanelPlacementMode, type PanelPlacementMode } from "./panel-placement";

function wrapperFor(mode: PanelPlacementMode) {
  return ({ children }: { children: ReactNode }) => <PanelPlacementContext.Provider value={mode}>{children}</PanelPlacementContext.Provider>;
}

describe("panel placement", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("the default mode, with no provider, is auto", () => {
    stubLayoutTier("docked");
    expect(renderHook(() => usePanelPlacementMode()).result.current).toBe("auto");
  });

  it.each([
    ["phone", true],
    ["compact", true],
    ["overlay", true],
    ["docked", false],
  ] as [LayoutTier, boolean][])("auto at %s: floats = %s (the layout tier decides)", (tier, floats) => {
    stubLayoutTier(tier);
    expect(renderHook(() => usePanelFloats()).result.current).toBe(floats);
    expect(renderHook(() => usePanelFloats(), { wrapper: wrapperFor("auto") }).result.current).toBe(floats);
  });

  it.each(["phone", "compact", "overlay", "docked"] as LayoutTier[])("docked at %s: never floats", (tier) => {
    stubLayoutTier(tier);
    expect(renderHook(() => usePanelFloats(), { wrapper: wrapperFor("docked") }).result.current).toBe(false);
  });
});

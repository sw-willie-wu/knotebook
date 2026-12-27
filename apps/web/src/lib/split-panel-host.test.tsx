import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  VERSIONS_PANEL_WIDTH_CSS_VAR,
  VERSIONS_PANEL_WIDTH_MIN,
  VERSIONS_PANEL_WIDTH_STORAGE_KEY,
  useVersionsPanelWidth,
} from "@/components/versions/versions-panel-width";
import { SPLIT_NOTE_DRAG_MIN, SPLIT_PANEL_GAP } from "./split-layout";
import { useSplitPanelHost } from "./split-panel-host";
import { splitPanelShownWidth, useSplitPanelHostState } from "./split-panel-host-state";

const ROOM = SPLIT_PANEL_GAP + SPLIT_NOTE_DRAG_MIN;

function useHostState(mainWidth: number, element: HTMLElement | null = null) {
  const stored = useVersionsPanelWidth();
  return useSplitPanelHostState({ stored, mainWidth, panelMin: VERSIONS_PANEL_WIDTH_MIN, widthVar: VERSIONS_PANEL_WIDTH_CSS_VAR, element });
}

describe("splitPanelShownWidth", () => {
  it("leaves the notes area exactly one minimum note and the gap", () => {
    expect(splitPanelShownWidth(560, 1000, 240)).toBe(560);
    expect(splitPanelShownWidth(500, 500 + ROOM, 240)).toBe(500);
    expect(splitPanelShownWidth(500, 500 + ROOM - 1, 240)).toBe(499);
    expect(splitPanelShownWidth(560, 640, 240)).toBe(640 - ROOM);
  });

  it("never goes below the panel's own minimum", () => {
    expect(splitPanelShownWidth(320, 300, 240)).toBe(240);
  });

  it("leaves room for the first note's whole header beside the widest panel in the narrowest window", () => {
    // A 640 px window: the compare view's root is 616 px wide.
    expect(616 - SPLIT_PANEL_GAP - splitPanelShownWidth(560, 616, 240)).toBeGreaterThanOrEqual(288);
  });
});

describe("useSplitPanelHostState", () => {
  beforeEach(() => window.localStorage.clear());

  it("the style carries the shown width, not the stored one, and storage is untouched by the cap", () => {
    window.localStorage.setItem(VERSIONS_PANEL_WIDTH_STORAGE_KEY, "560");
    const { result } = renderHook(() => useHostState(640));
    expect(result.current.value.width).toBe(560);
    expect(result.current.value.shownWidth).toBe(640 - ROOM);
    expect((result.current.style as Record<string, string>)[VERSIONS_PANEL_WIDTH_CSS_VAR]).toBe(`${640 - ROOM}px`);
    expect(window.localStorage.getItem(VERSIONS_PANEL_WIDTH_STORAGE_KEY)).toBe("560");
  });

  it("the shown width follows the stored width through the shared setter", () => {
    const { result } = renderHook(() => useHostState(1200));
    act(() => result.current.value.onWidthChange(400, true));
    expect(result.current.value.shownWidth).toBe(400);
    expect(window.localStorage.getItem(VERSIONS_PANEL_WIDTH_STORAGE_KEY)).toBe("400");
  });

  it("claimPanel sets the owner; releasePanel clears it only for the side that holds it", () => {
    const { result } = renderHook(() => useHostState(1200));
    expect(result.current.value.panelOwner).toBeNull();
    act(() => result.current.value.claimPanel("second"));
    expect(result.current.value.panelOwner).toBe("second");
    act(() => result.current.value.releasePanel("first"));
    expect(result.current.value.panelOwner).toBe("second");
    act(() => result.current.value.claimPanel("first"));
    expect(result.current.value.panelOwner).toBe("first");
    act(() => result.current.value.releasePanel("first"));
    expect(result.current.value.panelOwner).toBeNull();
  });

  it("claimPanel closes the other side's panels and leaves the claimer's", () => {
    const { result } = renderHook(() => useHostState(1200));
    const first = { noteId: "a", current: () => null, closeAll: vi.fn(), takeCommentDraft: () => null };
    const second = { noteId: "b", current: () => null, closeAll: vi.fn(), takeCommentDraft: () => null };
    act(() => {
      result.current.value.registerPanels("first", first);
      result.current.value.registerPanels("second", second);
    });
    act(() => result.current.value.claimPanel("second"));
    expect(first.closeAll).toHaveBeenCalledTimes(1);
    expect(second.closeAll).not.toHaveBeenCalled();
  });

  it("adoptPanel claims only while no side owns the panel", () => {
    const { result } = renderHook(() => useHostState(1200));
    act(() => result.current.value.adoptPanel("first"));
    expect(result.current.value.panelOwner).toBe("first");
    act(() => result.current.value.adoptPanel("second"));
    expect(result.current.value.panelOwner).toBe("first");
  });

  it("an unregister leaves a newer registration for the same side alone", () => {
    const { result } = renderHook(() => useHostState(1200));
    const older = { noteId: "a", current: () => null, closeAll: () => {}, takeCommentDraft: () => null };
    const newer = { noteId: "c", current: () => null, closeAll: () => {}, takeCommentDraft: () => null };
    const unregisterOlder = result.current.value.registerPanels("first", older);
    result.current.value.registerPanels("first", newer);
    unregisterOlder();
    expect(result.current.value.panelsOf("first")).toBe(newer);
  });

  it("the value carries the host element it is given", () => {
    const { result, rerender } = renderHook(({ element }) => useHostState(1200, element), {
      initialProps: { element: null as HTMLElement | null },
    });
    expect(result.current.value.element).toBeNull();
    const el = document.createElement("div");
    rerender({ element: el });
    expect(result.current.value.element).toBe(el);
  });
});

describe("useVersionsPanelWidth with two mounted instances", () => {
  beforeEach(() => window.localStorage.clear());

  it("a committed width reaches the other instance; a drag frame does not", () => {
    const a = renderHook(() => useVersionsPanelWidth());
    const b = renderHook(() => useVersionsPanelWidth());
    act(() => a.result.current.onChange(400, false));
    expect(b.result.current.width).toBe(320);
    act(() => a.result.current.onChange(416, true));
    expect(b.result.current.width).toBe(416);
    expect(a.result.current.width).toBe(416);
  });

  it("keeps the same onChange across renders", () => {
    const { result, rerender } = renderHook(() => useVersionsPanelWidth());
    const first = result.current.onChange;
    rerender();
    expect(result.current.onChange).toBe(first);
  });
});

describe("useSplitPanelHost", () => {
  it("is null without a provider", () => {
    expect(renderHook(() => useSplitPanelHost()).result.current).toBeNull();
  });
});

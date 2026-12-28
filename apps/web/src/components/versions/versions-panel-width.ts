import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { usePanelFloats, usePanelPlacementMode } from "@/lib/panel-placement";
import { useSplitPanelHost } from "@/lib/split-panel-host";

/** Structure as `components/sidebar-width.ts`. Range 240–560, default 320 (the pre-change `md:w-80`). The key is separate from the sidebar's (`sidebar.width`). Phones (< 640) use the full page and ignore it. */
export const VERSIONS_PANEL_WIDTH_DEFAULT = 320;
export const VERSIONS_PANEL_WIDTH_MIN = 240;
export const VERSIONS_PANEL_WIDTH_MAX = 560;
export const VERSIONS_PANEL_WIDTH_STEP = 16;
export const VERSIONS_PANEL_WIDTH_STORAGE_KEY = "versions.panelWidth";

/** Width flows down as this CSS variable, set once by NoteEditor's row container; the panel and the error frame (`VERSIONS_ERROR_FRAME.panel`) share the positioning classes below, so they can't drift apart. */
export const VERSIONS_PANEL_WIDTH_CSS_VAR = "--versions-panel-width";

/**
 * Positioning and width of the panel and error frame (full literals for Tailwind's static scan): 640–1279 `absolute` at the row container's right, from below the header (`--note-header-h`, set by NoteEditor from the header wrapper) to the row's bottom; from 1280 (`xl:`) back to the third column in the row container (`relative`, fixed setting width, no shadow).
 * 640–1279 width = setting but at most card width − (3rem + 36px): the corner bubbles (3rem wide) move to the panel's left with 18px on each side, so they always fit inside the card. The three literals below must keep the same `min(…)`.
 */
export const VERSIONS_PANEL_PLACEMENT =
  "absolute right-0 bottom-0 top-[var(--note-header-h,0px)] z-20 w-[min(var(--versions-panel-width),calc(100%_-_3rem_-_36px))] shadow-lg " +
  "xl:relative xl:inset-auto xl:z-30 xl:w-[var(--versions-panel-width)] xl:shadow-none";
/** Docked placement: beside the note at any width, in the row like the 1280+ segment above. */
export const VERSIONS_PANEL_PLACEMENT_DOCKED = "relative z-30 w-[var(--versions-panel-width)]";
export const FLOATING_PANEL_PREVIEW_MARGIN = "max-xl:mr-[min(var(--versions-panel-width),calc(100%_-_3rem_-_36px))]";
export const CORNER_STACK_BESIDE_PANEL = "max-xl:right-[calc(min(var(--versions-panel-width),calc(100%_-_3rem_-_36px))_+_18px)]";
/** For a row at the card's bottom while the panel floats: it ends before the corner stack beside the panel (18px + 3rem), but keeps 13rem when a wide panel leaves less. */
export const FLOATING_PANEL_BOTTOM_ROW = "pr-[min(calc(var(--versions-panel-width)_+_3rem_+_18px),calc(100%_-_13rem))]";

/** Placement classes for the panel (and its error frame) under the current placement mode. */
export function useVersionsPanelPlacement(): string {
  return usePanelPlacementMode() === "docked" ? VERSIONS_PANEL_PLACEMENT_DOCKED : VERSIONS_PANEL_PLACEMENT;
}

export function clampVersionsPanelWidth(px: number): number {
  return Math.min(VERSIONS_PANEL_WIDTH_MAX, Math.max(VERSIONS_PANEL_WIDTH_MIN, Math.round(px)));
}

/** Missing key, non-integer, out of range, or blocked storage → default (no clamp: a bad value returning the default is least surprising, as the sidebar). */
export function readVersionsPanelWidth(): number {
  try {
    const raw = window.localStorage.getItem(VERSIONS_PANEL_WIDTH_STORAGE_KEY);
    if (raw === null) return VERSIONS_PANEL_WIDTH_DEFAULT;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < VERSIONS_PANEL_WIDTH_MIN || value > VERSIONS_PANEL_WIDTH_MAX) {
      return VERSIONS_PANEL_WIDTH_DEFAULT;
    }
    return value;
  } catch {
    return VERSIONS_PANEL_WIDTH_DEFAULT;
  }
}

export function writeVersionsPanelWidth(px: number): void {
  try {
    if (px === VERSIONS_PANEL_WIDTH_DEFAULT) window.localStorage.removeItem(VERSIONS_PANEL_WIDTH_STORAGE_KEY);
    else window.localStorage.setItem(VERSIONS_PANEL_WIDTH_STORAGE_KEY, String(px));
  } catch {
    // If it can't be written, it lives only in this session's state.
  }
}

// A note's own row and the compare view's host each hold an instance while both are mounted: a committed width must reach the other, or entering or leaving the compare view shows a stale width.
const committedWidthListeners = new Set<(px: number) => void>();

/** `onChange(px, commit)`: during a drag `commit=false` changes state only; release/keyboard/double-click writes localStorage. `style` goes on a common ancestor of the panel and error frame. */
export function useVersionsPanelWidth() {
  const [width, setWidth] = useState(readVersionsPanelWidth);
  useEffect(() => {
    committedWidthListeners.add(setWidth);
    return () => {
      committedWidthListeners.delete(setWidth);
    };
  }, []);
  // Stable, so a provider that puts it in a context value doesn't hand every consumer a new value on each render.
  const onChange = useCallback((px: number, commit: boolean) => {
    setWidth(px);
    if (!commit) return;
    writeVersionsPanelWidth(px);
    for (const listener of committedWidthListeners) listener(px);
  }, []);
  const style = { [VERSIONS_PANEL_WIDTH_CSS_VAR]: `${width}px` } as CSSProperties;
  return { width, onChange, style };
}

/**
 * The floating segment's real width can be clamped by CSS to leave room for the corner bubbles (smaller than the setting in narrow windows): `shownWidth` is the real width for aria-valuenow and drag start.
 * The fixed segment is never clamped: it uses the setting directly (the measured value lags one frame and gives a stale width on key repeat).
 * Under a split panel host the cap is the host's shown width, known from state rather than measured, so it applies at once.
 * When the floating segment is clamped narrow, the handle counts from the real width: moving wider but not past the setting writes nothing, or the setting would be lowered.
 */
export function useSharedPanelWidth(width: number, onWidthChange: (px: number, commit: boolean) => void) {
  const asideRef = useRef<HTMLElement>(null);
  const [renderedWidth, setRenderedWidth] = useState(0);
  useEffect(() => {
    const el = asideRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setRenderedWidth(Math.round(el.getBoundingClientRect().width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const floats = usePanelFloats();
  const hostShown = useSplitPanelHost()?.shownWidth;
  const shownWidth = hostShown !== undefined ? hostShown : floats && renderedWidth > 0 ? Math.min(width, renderedWidth) : width;
  const handleWidthChange = (px: number, commit: boolean) => {
    if (px >= shownWidth && px < width) return; // only a clamped panel (floating, or capped by the host) can have shownWidth < width
    onWidthChange(px, commit);
  };
  return { asideRef, shownWidth, handleWidthChange };
}

import { createContext, useCallback, useContext, useMemo, useState, type CSSProperties } from "react";
import type { SplitSide } from "@/lib/note-page-controls";
import type { useVersionsPanelWidth } from "@/components/versions/versions-panel-width";
import { SPLIT_NOTE_DRAG_MIN, SPLIT_PANEL_GAP } from "@/lib/split-layout";

/** The setting and its drag callback, as `useVersionsPanelWidth` returns them (a type import only: the width module reads this one). */
export type StoredPanelWidth = Pick<ReturnType<typeof useVersionsPanelWidth>, "width" | "onChange">;

export interface SplitPanelHost {
  /** Where `NoteEditor` portals its panels; null until the element is mounted, and the panels stay inline until then. */
  element: HTMLElement | null;
  /** The stored setting, shared by whichever panel is open. */
  width: number;
  onWidthChange: (px: number, commit: boolean) => void;
  /** The setting capped so the notes area keeps its minimum; what the panel and its handle show. Never written to storage. */
  shownWidth: number;
  /** Which note's view owns the open panel; kept while that view is hidden. */
  panelOwner: SplitSide | null;
  claimPanel: (side: SplitSide) => void;
  /** Clears the owner only if `side` still holds it. */
  releasePanel: (side: SplitSide) => void;
}

/** Null outside the compare view: the panels render inside the note's own row. */
export const SplitPanelHostContext = createContext<SplitPanelHost | null>(null);

export function useSplitPanelHost(): SplitPanelHost | null {
  return useContext(SplitPanelHostContext);
}

/** Widest the panel may show: the notes area keeps one note at its minimum beside the gap. Never below the panel's own minimum, so a handle's range stays valid. */
export function splitPanelShownWidth(stored: number, mainWidth: number, panelMin: number): number {
  return Math.max(panelMin, Math.min(stored, mainWidth - SPLIT_PANEL_GAP - SPLIT_NOTE_DRAG_MIN));
}

/** State for the compare view: owns the host element, the owner and the shown width. `style` and `ref` go on the host element, which must not clip horizontal overflow (the panel's resize handle sticks out past its left edge). */
export function useSplitPanelHostState({
  stored,
  mainWidth,
  panelMin,
  widthVar,
}: {
  stored: StoredPanelWidth;
  mainWidth: number;
  panelMin: number;
  widthVar: string;
}) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [panelOwner, setPanelOwner] = useState<SplitSide | null>(null);
  const claimPanel = useCallback((side: SplitSide) => setPanelOwner(side), []);
  const releasePanel = useCallback((side: SplitSide) => setPanelOwner((owner) => (owner === side ? null : owner)), []);
  const shownWidth = splitPanelShownWidth(stored.width, mainWidth, panelMin);
  const { width, onChange } = stored;
  const value = useMemo<SplitPanelHost>(
    () => ({ element, width, onWidthChange: onChange, shownWidth, panelOwner, claimPanel, releasePanel }),
    [element, width, onChange, shownWidth, panelOwner, claimPanel, releasePanel],
  );
  const style = { [widthVar]: `${shownWidth}px` } as CSSProperties;
  return { value, ref: setElement, style };
}

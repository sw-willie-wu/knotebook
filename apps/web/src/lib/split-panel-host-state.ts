import { useCallback, useMemo, useRef, useState, type CSSProperties } from "react";
import type { useVersionsPanelWidth } from "@/components/versions/versions-panel-width";
import type { SplitSide } from "@/lib/note-page-controls";
import { SPLIT_NOTE_DRAG_MIN, SPLIT_PANEL_GAP } from "@/lib/split-layout";
import type { NotePanels, SplitPanelHost } from "@/lib/split-panel-host";

/** The setting and its drag callback, as `useVersionsPanelWidth` returns them. */
export type StoredPanelWidth = Pick<ReturnType<typeof useVersionsPanelWidth>, "width" | "onChange">;

/** Widest the panel may show: the notes area keeps one note at its minimum beside the gap. Never below the panel's own minimum, so a handle's range stays valid. */
export function splitPanelShownWidth(stored: number, mainWidth: number, panelMin: number): number {
  return Math.max(panelMin, Math.min(stored, mainWidth - SPLIT_PANEL_GAP - SPLIT_NOTE_DRAG_MIN));
}

/** State for the compare view: the owner and the shown width. `style` goes on `element`, which must not clip horizontal overflow (the panel's resize handle sticks out past its left edge). */
export function useSplitPanelHostState({
  stored,
  mainWidth,
  panelMin,
  widthVar,
  element,
}: {
  stored: StoredPanelWidth;
  mainWidth: number;
  panelMin: number;
  widthVar: string;
  element: HTMLElement | null;
}) {
  const [panelOwner, setPanelOwner] = useState<SplitSide | null>(null);
  const panelsRef = useRef(new Map<SplitSide, NotePanels>());
  const claimPanel = useCallback((side: SplitSide) => {
    setPanelOwner(side);
    panelsRef.current.get(side === "first" ? "second" : "first")?.closeAll();
  }, []);
  const adoptPanel = useCallback((side: SplitSide) => setPanelOwner((owner) => owner ?? side), []);
  const releasePanel = useCallback((side: SplitSide) => setPanelOwner((owner) => (owner === side ? null : owner)), []);
  const registerPanels = useCallback((side: SplitSide, panels: NotePanels) => {
    panelsRef.current.set(side, panels);
    return () => {
      if (panelsRef.current.get(side) === panels) panelsRef.current.delete(side);
    };
  }, []);
  const panelsOf = useCallback((side: SplitSide) => panelsRef.current.get(side), []);
  const shownWidth = splitPanelShownWidth(stored.width, mainWidth, panelMin);
  const { width, onChange } = stored;
  const value = useMemo<SplitPanelHost>(
    () => ({ element, width, onWidthChange: onChange, shownWidth, panelOwner, claimPanel, adoptPanel, releasePanel, registerPanels, panelsOf }),
    [element, width, onChange, shownWidth, panelOwner, claimPanel, adoptPanel, releasePanel, registerPanels, panelsOf],
  );
  const style = useMemo(() => ({ [widthVar]: `${shownWidth}px` }) as CSSProperties, [widthVar, shownWidth]);
  return { value, style };
}

import { createContext, useContext } from "react";
import type { SplitSide } from "@/lib/note-page-controls";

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

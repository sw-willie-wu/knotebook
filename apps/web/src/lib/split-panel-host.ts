import { createContext, useContext } from "react";
import type { SplitSide } from "@/lib/note-page-controls";
import type { CommentDraft, CommentDraftAnchor } from "@/lib/comments-context";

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
  /** Also closes the other side's panels: the value the views read lags a render behind, so they can't judge that themselves. */
  claimPanel: (side: SplitSide) => void;
  /** Claims only while no side owns the panel: for a panel that was open before the compare view opened. */
  adoptPanel: (side: SplitSide) => void;
  /** Clears the owner only if `side` still holds it. */
  releasePanel: (side: SplitSide) => void;
  /** Returns the unregister, which leaves a newer registration for the side alone. */
  registerPanels: (side: SplitSide, panels: NotePanels) => () => void;
  panelsOf: (side: SplitSide) => NotePanels | undefined;
}

export type NotePanelKind = "versions" | "comments" | "references" | "chat";

export interface OpenNotePanel {
  kind: NotePanelKind;
  /** The chat panel's conversation; null for its list and for the other panels. */
  conversationId: string | null;
}

/** An unsent comment, taken out of the view that showed the note. */
export interface CarriedCommentDraft {
  draft: CommentDraft;
  anchor: CommentDraftAnchor | null;
}

/** One view's panels, as the compare view moves them with their note. */
export interface NotePanels {
  /** Null while the view is between notes: it stays registered, so a claim from the other view still closes its panels. */
  noteId: string | null;
  current: () => OpenNotePanel | null;
  closeAll: () => void;
  /** The draft lives in the view's controller, not the note: a panel moving to the other view takes it along. Null when there is none. */
  takeCommentDraft: () => CarriedCommentDraft | null;
}

/** Null outside the compare view: the panels render inside the note's own row. */
export const SplitPanelHostContext = createContext<SplitPanelHost | null>(null);

export function useSplitPanelHost(): SplitPanelHost | null {
  return useContext(SplitPanelHostContext);
}

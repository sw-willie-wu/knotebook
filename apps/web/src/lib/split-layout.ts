/** Narrowest viewport that offers the compare view; below it the pane parameter is dropped. */
export const SPLIT_MIN_VIEWPORT_WIDTH = 640;
/** A coarse primary pointer under this height is a phone held sideways. */
export const SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT = 500;
/** Narrowest width at which a note's header still fits; provisional until measured against the real second header. */
export const SPLIT_NOTE_MIN_WIDTH = 400;
/** Shortest height of one stacked note. */
export const SPLIT_NOTE_MIN_HEIGHT = 240;
/** The divider's own thickness, counted on both axes so the inputs don't depend on the orientation. */
export const SPLIT_DIVIDER = 12;
/** Gap between the notes area and a docked panel. */
export const SPLIT_PANEL_GAP = 12;
/** Smallest size of one note along the divider's axis. */
export const SPLIT_NOTE_DRAG_MIN = 240;

export type SplitLayout = "row" | "stacked" | "first-only";

export interface SplitLayoutInput {
  /** `<main>` content width. */
  mainWidth: number;
  /** Height of the notes area. */
  mainHeight: number;
  /** Whether a panel owner is set, kept while its note is hidden or between notes. Never derived from the DOM. */
  panelOwned: boolean;
  /** Shown width of the panel; only read while `panelOwned`. */
  panelWidth: number;
}

/** Width of the notes area: the panel and its gap come out only while an owner is set. */
export function notesAreaWidth({ mainWidth, panelOwned, panelWidth }: Pick<SplitLayoutInput, "mainWidth" | "panelOwned" | "panelWidth">): number {
  return panelOwned ? mainWidth - (panelWidth + SPLIT_PANEL_GAP) : mainWidth;
}

export function pickLayout(input: SplitLayoutInput): SplitLayout {
  if (notesAreaWidth(input) >= 2 * SPLIT_NOTE_MIN_WIDTH + SPLIT_DIVIDER) return "row";
  if (input.mainHeight >= 2 * SPLIT_NOTE_MIN_HEIGHT + SPLIT_DIVIDER) return "stacked";
  return "first-only";
}

/** Whether the compare view may be shown at all; the pointer type plus height rule keeps tablets and short desktop windows in. */
export function isCompareOffered(viewport: { width: number; height: number; coarsePointer: boolean }): boolean {
  if (viewport.width < SPLIT_MIN_VIEWPORT_WIDTH) return false;
  return !(viewport.coarsePointer && viewport.height < SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT);
}

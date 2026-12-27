// The offer rule lives apart so the entry bundle doesn't carry the layout code.
export { isCompareOffered, SPLIT_MIN_VIEWPORT_WIDTH, SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT } from "./split-offer";

/**
 * Narrowest note whose header fits without overflow in the drawer layout (sidebar button, two presence slots, the close button),
 * rounded up to 16 px. The header's text labels are visually hidden at this width, so it holds in every language.
 */
export const SPLIT_NOTE_MIN_WIDTH = 400;
/** Shortest height of one stacked note. */
export const SPLIT_NOTE_MIN_HEIGHT = 240;
/** The divider's own thickness, counted on both axes so the inputs don't depend on the orientation. */
export const SPLIT_DIVIDER = 12;
/** Gap between the notes area and a docked panel. */
export const SPLIT_PANEL_GAP = 12;
/** Width of notes area a capped panel always leaves beside it: in a narrower note the first header, which also holds the sidebar button below 1280 px, cuts off its close button. */
export const SPLIT_NOTE_DRAG_MIN = 288;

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

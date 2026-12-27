/** Narrowest viewport that offers the compare view; below it the pane parameter is dropped. */
export const SPLIT_MIN_VIEWPORT_WIDTH = 640;
/** A coarse primary pointer under this height is a phone held sideways. */
export const SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT = 500;

/** Whether the compare view may be shown at all; the pointer type plus height rule keeps tablets and short desktop windows in. */
export function isCompareOffered(viewport: { width: number; height: number; coarsePointer: boolean }): boolean {
  if (viewport.width < SPLIT_MIN_VIEWPORT_WIDTH) return false;
  return !(viewport.coarsePointer && viewport.height < SPLIT_PHONE_LANDSCAPE_MAX_HEIGHT);
}

/** Start rendering 600px before a diagram scrolls into view; vertical only, because notes scroll vertically. */
export const MERMAID_ROOT_MARGIN = "600px 0px";

/**
 * Required as the IntersectionObserver root: the note page scrolls an inner `overflow-y-auto` container, so with
 * the default root (the viewport) the target is clipped by that container first and the 600px `rootMargin`
 * never applies: a diagram renders only once actually visible. On phones (< 640px) that container is
 * `overflow-y: visible` and the document scrolls, no ancestor matches, and `null` (the viewport) is correct.
 * The search starts outside `.bn-editor` because BlockNote columns set `overflow-x:auto`, which makes
 * their overflowY compute to `auto` although they never scroll vertically; stopping at a column would
 * report every diagram inside it as near, i.e. render on mount. Editor internals (columns, table wrappers)
 * are never the note's scroll container. Outside an editor the search starts at the parent.
 */
export function scrollRootOf(el: Element): Element | null {
  const start = el.closest(".bn-editor")?.parentElement ?? el.parentElement;
  for (let parent = start; parent !== null; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return parent;
  }
  return null;
}

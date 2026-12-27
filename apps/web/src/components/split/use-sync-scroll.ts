import { useEffect, type RefObject } from "react";

/** NoteEditor's scroll container is the one around the article flow; tables and code blocks inside it scroll on their own. */
function noteBody(part: Element): HTMLElement | null {
  return part.querySelector("[data-article-flow]")?.parentElement ?? null;
}

function scrollRange(el: HTMLElement): number {
  return el.scrollHeight - el.clientHeight;
}

/**
 * By share of each body's range, not pixels, so notes of different lengths stay in step. `inside` is an element directly in
 * the notes area, beside the two notes.
 */
export function useSyncScroll(inside: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const area = inside.current?.parentElement;
    const first = area?.querySelector(':scope > [data-split-side="first"]');
    const second = area?.querySelector(':scope > [data-split-side="second"]');
    if (!enabled || !first || !second) return;
    // The position last written to each body. The scroll event that write causes is not the person scrolling: following it back
    // would move the note the person is scrolling, by the rounding of the write or to where it was a frame ago.
    const written = new WeakMap<Element, number>();
    const follow = (event: Event, from: Element, to: Element) => {
      const source = noteBody(from);
      if (source === null || event.target !== source) return;
      const echo = written.get(source);
      written.delete(source);
      if (echo !== undefined && Math.abs(source.scrollTop - echo) < 1) return;
      const target = noteBody(to);
      const sourceRange = scrollRange(source);
      // A body hidden by a version preview, or too short to scroll, has no range.
      if (target === null || sourceRange <= 0 || scrollRange(target) <= 0) return;
      const top = (source.scrollTop / sourceRange) * scrollRange(target);
      if (Math.abs(target.scrollTop - top) < 1) return;
      target.scrollTop = top;
      written.set(target, target.scrollTop);
    };
    const onFirst = (event: Event) => follow(event, first, second);
    const onSecond = (event: Event) => follow(event, second, first);
    // Capture: scroll events don't bubble.
    first.addEventListener("scroll", onFirst, true);
    second.addEventListener("scroll", onSecond, true);
    return () => {
      first.removeEventListener("scroll", onFirst, true);
      second.removeEventListener("scroll", onSecond, true);
    };
  }, [inside, enabled]);
}

import { useEffect, type RefObject } from "react";

/** Longer than the pause between two scroll events of a smooth scroll that is still running, on a busy page too. */
export const GLIDE_SETTLE_MS = 150;

/** What the browser would scroll for a vertical wheel over `target`: the innermost area that still has room that way. */
function scrollerFor(target: Node, column: Element, deltaY: number): Element | null {
  for (let el = target instanceof Element ? target : target.parentElement; el !== null && column.contains(el); el = el.parentElement) {
    const room = deltaY < 0 ? el.scrollTop : el.scrollHeight - el.clientHeight - el.scrollTop;
    if (room >= 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

function watch(from: Element, to: Element): () => void {
  let wheeledAt = -Infinity;
  let movedAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const take = (event: Event) => {
    const wheel = event as WheelEvent;
    // Not cancelable: a gesture the browser has already given to a scroll area, touchpad inertia among them.
    if (!wheel.cancelable || wheel.defaultPrevented) return;
    // Windows set to scroll one screen per notch: the delta counts pages.
    if (wheel.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return;
    // Zoom and sideways scrolling stay the browser's.
    if (wheel.ctrlKey || wheel.metaKey || wheel.shiftKey || wheel.deltaY === 0 || Math.abs(wheel.deltaX) > Math.abs(wheel.deltaY)) return;
    wheel.preventDefault();
    const scroller = scrollerFor(wheel.target as Node, to, wheel.deltaY);
    if (scroller !== null) scroller.scrollTop += wheel.deltaY;
  };
  const disarm = () => {
    const left = movedAt + GLIDE_SETTLE_MS - performance.now();
    if (left > 0) {
      timer = setTimeout(disarm, left);
      return;
    }
    timer = undefined;
    to.removeEventListener("wheel", take);
  };
  const onWheel = () => {
    wheeledAt = performance.now();
  };
  const onScroll = () => {
    const now = performance.now();
    if (timer === undefined) {
      // A note also scrolls when it follows the cursor or keeps its place: only a wheel holds the browser to it.
      if (now - wheeledAt >= GLIDE_SETTLE_MS) return;
      // Only during a glide: with a listener that can cancel, every wheel gesture waits for the page before it scrolls.
      to.addEventListener("wheel", take, { passive: false });
      timer = setTimeout(disarm, GLIDE_SETTLE_MS);
    }
    movedAt = now;
  };
  from.addEventListener("wheel", onWheel, { capture: true, passive: true });
  // Capture: scroll events don't bubble.
  from.addEventListener("scroll", onScroll, { capture: true, passive: true });
  return () => {
    from.removeEventListener("wheel", onWheel, { capture: true });
    from.removeEventListener("scroll", onScroll, { capture: true });
    clearTimeout(timer);
    to.removeEventListener("wheel", take);
  };
}

/**
 * A wheel over one note scrolls that note while the other is still gliding. Chromium keeps every new wheel gesture on an area
 * whose smooth scroll hasn't ended, wherever the pointer is, and each notch prolongs that scroll. Cancelling the wheel events
 * over the other note until the glide ends (scrolling it by hand meanwhile) makes the browser choose again. Moving or
 * freezing the gliding note from script doesn't: the gesture stays on it. `inside` is an element directly in the notes area.
 */
export function useWheelHandoff(inside: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const area = inside.current?.parentElement;
    const first = area?.querySelector(':scope > [data-split-side="first"]');
    const second = area?.querySelector(':scope > [data-split-side="second"]');
    // Chromium only: the others scroll what is under the pointer anyway, and in Firefox a touchpad swipe loses its inertia once
    // a page has cancelled one of its events.
    if (!enabled || navigator.vendor !== "Google Inc." || !first || !second) return;
    const stops = [watch(first, second), watch(second, first)];
    return () => stops.forEach((stop) => stop());
  }, [inside, enabled]);
}

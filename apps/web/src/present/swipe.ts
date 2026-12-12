import { SLIDE_ID_ATTR } from "./deck";

/**
 * Horizontal swipes on a slide that overflows vertically. Such a slide carries data-prevent-swipe, so reveal ignores every touch on it
 * (present.css leaves it `touch-action: pan-y pinch-zoom`: vertical movement scrolls, two-finger zoom works). Here a one-finger gesture
 * that is mainly horizontal pages to the previous / next slide. Content that scrolls horizontally (wide `<pre>`, table wrapper) and
 * media players keep their own horizontal swipes.
 */
export const SWIPE_THRESHOLD = 40; // same as reveal's touch threshold

export type SwipeDirection = "prev" | "next";

/** Dominant axis wins; a short or diagonal movement gives null. */
export function classifySwipe(dx: number, dy: number, threshold = SWIPE_THRESHOLD): SwipeDirection | null {
  if (Math.abs(dx) < threshold || Math.abs(dx) <= Math.abs(dy)) return null;
  return dx < 0 ? "next" : "prev";
}

function takesHorizontalSwipe(target: Element, section: Element): boolean {
  for (let el: Element | null = target; el && el !== section; el = el.parentElement) {
    if (el.matches("video, audio, input, select, textarea")) return true;
    if (el instanceof HTMLElement && el.hasAttribute("data-prevent-swipe") && el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

export function watchSlideSwipe(slidesEl: HTMLElement, step: (direction: SwipeDirection) => void): () => void {
  let start: { x: number; y: number } | null = null;
  const onStart = (event: TouchEvent) => {
    start = null;
    if (event.touches.length !== 1 || !(event.target instanceof Element)) return;
    const section = event.target.closest(`section[${SLIDE_ID_ATTR}]`);
    if (!section?.hasAttribute("data-prevent-swipe") || takesHorizontalSwipe(event.target, section)) return;
    start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
  };
  const onMove = (event: TouchEvent) => {
    if (event.touches.length > 1) start = null; // a second finger is a pinch
  };
  const onEnd = (event: TouchEvent) => {
    const from = start;
    start = null;
    const touch = event.changedTouches[0];
    if (!from || !touch || event.touches.length > 0) return;
    const direction = classifySwipe(touch.clientX - from.x, touch.clientY - from.y);
    if (direction) step(direction);
  };
  const cancel = () => {
    start = null;
  };
  slidesEl.addEventListener("touchstart", onStart, { passive: true });
  slidesEl.addEventListener("touchmove", onMove, { passive: true });
  slidesEl.addEventListener("touchend", onEnd, { passive: true });
  slidesEl.addEventListener("touchcancel", cancel, { passive: true });
  return () => {
    slidesEl.removeEventListener("touchstart", onStart);
    slidesEl.removeEventListener("touchmove", onMove);
    slidesEl.removeEventListener("touchend", onEnd);
    slidesEl.removeEventListener("touchcancel", cancel);
  };
}

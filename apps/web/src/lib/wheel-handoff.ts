/** Longer than the pause between two scroll events of a smooth scroll that is still running, on a busy page too. */
export const GLIDE_SETTLE_MS = 150;
/** Chromium ends a wheel gesture 500 ms after its last wheel. */
export const WHEEL_GESTURE_MS = 550;
/** Three frames: an area a script keeps in step moves within a frame of the one it follows. */
const IN_STEP_MS = 50;

const rootScroller = () => document.scrollingElement ?? document.documentElement;

/** The innermost area around `target` that can scroll up or down, or, with `deltaY`, that still has room that way. */
function scrollerAt(target: EventTarget | null, deltaY?: number): HTMLElement | null {
  for (let el = target instanceof Element ? target : null; el !== null; el = el.parentElement) {
    const range = el.scrollHeight - el.clientHeight;
    const room = deltaY === undefined ? range : deltaY < 0 ? el.scrollTop : range - el.scrollTop;
    if (room < 1) continue;
    const { overflowY } = getComputedStyle(el);
    if (el === rootScroller() ? overflowY !== "hidden" : /auto|scroll/.test(overflowY)) return el as HTMLElement;
  }
  return null;
}

/**
 * After a press in another scroll area, the wheel scrolls that area at once, also while the one before is still gliding.
 * Chromium keeps every new wheel gesture on an area whose smooth scroll hasn't ended, wherever the pointer is, and each notch
 * prolongs that scroll. Until the glide ends, wheels over the pressed area are cancelled and scroll it by hand, so that the
 * browser chooses again. Without a press nothing is touched.
 */
export function installWheelHandoff(): () => void {
  // The others scroll what is under the pointer anyway, and in Firefox a touchpad swipe loses its inertia once a page has
  // cancelled one of its events.
  if (navigator.vendor !== "Google Inc.") return () => {};

  let wheeledAt = -Infinity;
  let wheeledOver: Node | null = null;
  let glider: HTMLElement | null = null;
  let movedAt = -Infinity;
  /** Another area that moved while the glider did. */
  let follower: HTMLElement | null = null;
  let followedAt = -Infinity;
  /** Null while not armed. `area` is null when nothing under the press scrolls. */
  let press: { target: Node; area: HTMLElement | null } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let thaw: (() => void) | null = null;
  /** Where the last wheel handed over left its area. */
  let handed: { area: HTMLElement; top: number } | null = null;

  const gliding = () => performance.now() - movedAt < GLIDE_SETTLE_MS;

  /** The page can't cancel a wheel gesture the browser has already given to the gliding area, only leave that nothing to scroll. */
  const freeze = () => {
    if (glider === null || thaw !== null) return;
    const { style } = glider;
    const before = [style.overflowY, style.scrollbarGutter];
    // Without the gutter, content would widen into the scrollbar's place.
    const width = glider === rootScroller() ? window.innerWidth : glider.offsetWidth - glider.clientLeft * 2;
    if (width > glider.clientWidth) style.scrollbarGutter = "stable";
    style.overflowY = "hidden";
    thaw = () => {
      [style.overflowY, style.scrollbarGutter] = before as [string, string];
      thaw = null;
    };
  };

  const disarm = () => {
    clearTimeout(timer);
    thaw?.();
    press = null;
    handed = null;
    window.removeEventListener("wheel", take);
    window.removeEventListener("pointermove", onMove, true);
  };
  const settle = () => {
    const left = thaw !== null ? wheeledAt + WHEEL_GESTURE_MS - performance.now() : movedAt + GLIDE_SETTLE_MS - performance.now();
    if (left > 0) timer = setTimeout(settle, left);
    else disarm();
  };

  /** Once the pressed area is gone (a link opened another note, a menu closed), whatever has taken its place counts. */
  const inPressedArea = (target: EventTarget | null) => {
    if (press === null || !(target instanceof Node)) return false;
    if (press.area?.isConnected) return press.area.contains(target);
    return !press.target.isConnected && !glider?.contains(target);
  };
  const onMove = (event: Event) => {
    // The next wheel may be meant for the frozen area, and must find it scrollable.
    if (!inPressedArea(event.target)) thaw?.();
  };
  const take = (event: WheelEvent) => {
    if (event.defaultPrevented || !inPressedArea(event.target)) return;
    // Windows set to scroll one screen per notch: the delta counts pages.
    if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return;
    // Zoom and sideways scrolling stay the browser's.
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    if (event.cancelable) {
      event.preventDefault();
      thaw?.();
    } else {
      freeze();
    }
    const area = scrollerAt(event.target, event.deltaY);
    if (area === null || area === glider) return;
    area.scrollTop += event.deltaY;
    handed = { area, top: area.scrollTop };
  };

  const onWheel = (event: WheelEvent) => {
    if (performance.now() - wheeledAt >= WHEEL_GESTURE_MS && !gliding()) glider = null;
    wheeledAt = performance.now();
    wheeledOver = event.target as Node;
  };
  const onScroll = (event: Event) => {
    const area = event.target === document ? rootScroller() : event.target;
    if (!(area instanceof HTMLElement)) return;
    // The browser scrolls the pressed area itself: that gesture began there just before the press.
    if (handed?.area === area && Math.abs(area.scrollTop - handed.top) >= 1) {
      disarm();
      glider = area;
      movedAt = performance.now();
      return;
    }
    if (gliding()) {
      if (area === glider) {
        movedAt = performance.now();
        return;
      }
      follower = area;
      followedAt = performance.now();
    }
    // An area also scrolls when it follows the cursor or keeps its place: only a wheel over it holds the browser to it.
    if (press !== null || performance.now() - wheeledAt >= GLIDE_SETTLE_MS || !area.contains(wheeledOver)) return;
    glider = area;
    movedAt = performance.now();
  };
  const onPress = (event: Event) => {
    disarm();
    if (glider === null) return;
    const area = scrollerAt(event.target);
    if (area === glider) return;
    // Notes scrolled in sync: both move whichever of them the wheel reaches.
    if (area === follower && movedAt - followedAt < IN_STEP_MS) return;
    press = { target: event.target as Node, area };
    // Only from here on: with a listener that can cancel, every wheel gesture waits for the page before it scrolls.
    window.addEventListener("wheel", take, { passive: false });
    window.addEventListener("pointermove", onMove, { capture: true, passive: true });
    // Wheels already turned here belong to a gesture that a press doesn't end. The browser keeps it on the other area also
    // after that has come to its end and stands still.
    if (area?.contains(wheeledOver) && !glider.contains(wheeledOver)) freeze();
    // Lets go at once when nothing glides and no gesture is running.
    settle();
  };

  const passive = { capture: true, passive: true };
  window.addEventListener("wheel", onWheel, passive);
  window.addEventListener("scroll", onScroll, passive);
  window.addEventListener("pointerdown", onPress, passive);
  return () => {
    disarm();
    window.removeEventListener("wheel", onWheel, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("pointerdown", onPress, true);
  };
}

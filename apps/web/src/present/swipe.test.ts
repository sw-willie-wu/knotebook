import { describe, expect, it, vi } from "vitest";
import { SLIDE_ID_ATTR } from "./deck";
import { classifySwipe, watchSlideSwipe } from "./swipe";

describe("classifySwipe", () => {
  it("needs the threshold and a dominant horizontal axis", () => {
    expect(classifySwipe(-60, 5)).toBe("next");
    expect(classifySwipe(60, -5)).toBe("prev");
    expect(classifySwipe(30, 0)).toBeNull();
    expect(classifySwipe(60, 80)).toBeNull();
    expect(classifySwipe(60, 60)).toBeNull();
  });
});

describe("watchSlideSwipe", () => {
  function setup(overflowing = true) {
    const slides = document.createElement("div");
    const section = document.createElement("section");
    section.setAttribute(SLIDE_ID_ATTR, "s");
    if (overflowing) section.setAttribute("data-prevent-swipe", "");
    const p = document.createElement("p");
    section.append(p);
    slides.append(section);
    const step = vi.fn();
    watchSlideSwipe(slides, step);
    return { section, p, step };
  }
  function touch(el: Element, type: string, x: number, y: number, count = 1) {
    const point = { clientX: x, clientY: y };
    const event = new Event(type, { bubbles: true }) as unknown as Record<string, unknown>;
    event.touches = type === "touchend" ? [] : Array.from({ length: count }, () => point);
    event.changedTouches = [point];
    el.dispatchEvent(event as unknown as Event);
  }
  function swipe(el: Element, dx: number, dy = 0) {
    touch(el, "touchstart", 200, 200);
    touch(el, "touchmove", 200 + dx, 200 + dy);
    touch(el, "touchend", 200 + dx, 200 + dy);
  }

  it("a horizontal swipe on an overflowing slide steps", () => {
    const { p, step } = setup();
    swipe(p, -80);
    swipe(p, 80);
    expect(step.mock.calls).toEqual([["next"], ["prev"]]);
  });

  it("vertical, short, non-overflowing and two-finger gestures do nothing", () => {
    const a = setup();
    swipe(a.p, 5, -120);
    swipe(a.p, -20);
    touch(a.p, "touchstart", 200, 200);
    touch(a.p, "touchmove", 100, 200, 2);
    touch(a.p, "touchend", 100, 200);
    expect(a.step).not.toHaveBeenCalled();
    const b = setup(false);
    swipe(b.p, -80);
    expect(b.step).not.toHaveBeenCalled();
  });

  it.each([["pre"], ["div"]])("an element marked data-prevent-swipe (%s) keeps its swipe, wide or not", (tag) => {
    const { section, step } = setup();
    const el = document.createElement(tag);
    el.setAttribute("data-prevent-swipe", "");
    section.append(el);
    swipe(el, -80);
    expect(step).not.toHaveBeenCalled();
  });

  it.each([["video"], ["audio"], ["input"], ["select"], ["textarea"]])("a swipe on a %s keeps its own handling", (tag) => {
    const { section, step } = setup();
    const el = document.createElement(tag);
    section.append(el);
    swipe(el, -80);
    expect(step).not.toHaveBeenCalled();
  });

  it("touchcancel drops the gesture", () => {
    const { p, step } = setup();
    touch(p, "touchstart", 200, 200);
    touch(p, "touchcancel", 200, 200);
    touch(p, "touchend", 100, 200);
    expect(step).not.toHaveBeenCalled();
  });
});

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLIDE_SETTLE_MS, useWheelHandoff } from "./use-wheel-handoff";

const NOTCH = 120;
const FRAME = 16;

let area: HTMLElement;
let divider: HTMLElement;

/** jsdom has no layout: give the element a scroll range and the overflow that makes it a scroll area. */
function scrollable<T extends HTMLElement>(el: T, range: number): T {
  let top = 0;
  el.style.overflowY = "auto";
  Object.defineProperties(el, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 100 + range },
    scrollTop: { get: () => top, set: (value: number) => (top = Math.min(range, Math.max(0, value))) },
  });
  return el;
}

const side = (name: "first" | "second") => area.querySelector<HTMLElement>(`[data-split-side="${name}"]`)!;
const part = (name: "first" | "second", what: "body" | "text" | "list" | "header") => side(name).querySelector<HTMLElement>(`[data-part="${what}"]`)!;

beforeEach(() => {
  vi.spyOn(navigator, "vendor", "get").mockReturnValue("Google Inc.");
  vi.useFakeTimers();
  // The first glide must not start at the clock's zero.
  vi.advanceTimersByTime(10_000);
  area = document.createElement("div");
  const note = (name: string) =>
    `<div data-split-side="${name}"><div data-part="header"></div><div data-part="body"><p data-part="text">text</p><div data-part="list"></div></div></div>`;
  area.innerHTML = `${note("first")}<div id="divider"></div>${note("second")}`;
  document.body.append(area);
  divider = area.querySelector<HTMLElement>("#divider")!;
  for (const name of ["first", "second"] as const) {
    scrollable(part(name, "body"), 5_000);
    scrollable(part(name, "list"), 200);
  }
});

afterEach(() => {
  area.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mount(enabled = true) {
  return renderHook((props: { enabled: boolean }) => useWheelHandoff({ current: divider }, props.enabled), { initialProps: { enabled } });
}

function wheel(target: Element, init: WheelEventInit = {}): WheelEvent {
  const event = new WheelEvent("wheel", { deltaY: NOTCH, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function scrolls(el: Element): void {
  el.dispatchEvent(new Event("scroll"));
}

/** A notch over the note's text, and the first frame of the smooth scroll it starts. */
function glide(name: "first" | "second"): void {
  wheel(part(name, "text"));
  vi.advanceTimersByTime(FRAME);
  scrolls(part(name, "body"));
}

describe("useWheelHandoff", () => {
  it.each([
    ["first", "second"],
    ["second", "first"],
  ] as const)("while the %s note glides, a wheel over the %s one is taken from the browser and scrolls that note", (from, to) => {
    mount();
    glide(from);
    expect(wheel(part(to, "text")).defaultPrevented).toBe(true);
    expect(part(to, "body").scrollTop).toBe(NOTCH);
    expect(part(from, "body").scrollTop).toBe(0);
  });

  it("goes on for as long as the glide does, then the browser scrolls again", () => {
    mount();
    glide("first");
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(FRAME);
      scrolls(part("first", "body"));
    }
    vi.advanceTimersByTime(GLIDE_SETTLE_MS - 1);
    expect(wheel(part("second", "text")).defaultPrevented).toBe(true);
    vi.advanceTimersByTime(1);
    expect(wheel(part("second", "text")).defaultPrevented).toBe(false);
    expect(part("second", "body").scrollTop).toBe(NOTCH);
  });

  it("the note that is gliding keeps the browser's own scrolling", () => {
    mount();
    glide("first");
    expect(wheel(part("first", "text")).defaultPrevented).toBe(false);
  });

  it("a note that moves without a wheel, as when it follows the cursor, holds nothing", () => {
    mount();
    scrolls(part("first", "body"));
    expect(wheel(part("second", "text")).defaultPrevented).toBe(false);
  });

  it("nor does one that moves by itself some time after its last wheel", () => {
    mount();
    glide("first");
    vi.advanceTimersByTime(GLIDE_SETTLE_MS);
    scrolls(part("first", "body"));
    expect(wheel(part("second", "text")).defaultPrevented).toBe(false);
  });

  it.each<[string, WheelEventInit]>([
    ["Ctrl (zoom)", { ctrlKey: true }],
    ["⌘", { metaKey: true }],
    ["Shift (sideways)", { shiftKey: true }],
    ["a sideways wheel", { deltaX: NOTCH, deltaY: 0 }],
    ["a mostly sideways swipe", { deltaX: 30, deltaY: 4 }],
    ["a wheel that counts pages", { deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: 1 }],
    ["a gesture the browser no longer lets a page cancel", { cancelable: false }],
  ])("leaves %s to the browser", (_name, init) => {
    mount();
    glide("first");
    expect(wheel(part("second", "text"), init).defaultPrevented).toBe(false);
    expect(part("second", "body").scrollTop).toBe(0);
  });

  it("an area inside the note scrolls first, and the note once that area has reached its end", () => {
    mount();
    glide("first");
    const list = part("second", "list");
    wheel(list);
    expect([list.scrollTop, part("second", "body").scrollTop]).toEqual([NOTCH, 0]);
    list.scrollTop = 200;
    wheel(list);
    expect([list.scrollTop, part("second", "body").scrollTop]).toEqual([200, NOTCH]);
    wheel(list, { deltaY: -NOTCH });
    expect([list.scrollTop, part("second", "body").scrollTop]).toEqual([200 - NOTCH, NOTCH]);
  });

  it("an area that only cuts off its content is passed over", () => {
    mount();
    glide("first");
    const list = part("second", "list");
    list.style.overflowY = "hidden";
    wheel(list);
    expect([list.scrollTop, part("second", "body").scrollTop]).toEqual([0, NOTCH]);
  });

  it("over a part of the note that doesn't scroll, neither note moves", () => {
    mount();
    glide("first");
    expect(wheel(part("second", "header")).defaultPrevented).toBe(true);
    expect([part("first", "body").scrollTop, part("second", "body").scrollTop]).toEqual([0, 0]);
  });

  it("a wheel something inside the note has handled isn't scrolled a second time", () => {
    mount();
    glide("first");
    part("second", "text").addEventListener("wheel", (event) => event.preventDefault());
    wheel(part("second", "text"));
    expect(part("second", "body").scrollTop).toBe(0);
  });

  it("can cancel wheels only during a glide: otherwise every gesture would wait for the page", () => {
    const add = vi.spyOn(side("second"), "addEventListener");
    const remove = vi.spyOn(side("second"), "removeEventListener");
    mount();
    const blocking = () => add.mock.calls.filter(([type, , options]) => type === "wheel" && (options as AddEventListenerOptions).passive !== true).length;
    expect(blocking()).toBe(0);
    glide("first");
    scrolls(part("first", "body"));
    expect(blocking()).toBe(1);
    expect(remove).not.toHaveBeenCalled();
    vi.advanceTimersByTime(GLIDE_SETTLE_MS);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("does nothing in a browser that isn't Chromium", () => {
    vi.spyOn(navigator, "vendor", "get").mockReturnValue("");
    mount();
    glide("first");
    expect(wheel(part("second", "text")).defaultPrevented).toBe(false);
  });

  it("does nothing while off, and stops when turned off during a glide", () => {
    const { rerender } = mount(false);
    glide("first");
    expect(wheel(part("second", "text")).defaultPrevented).toBe(false);
    act(() => rerender({ enabled: true }));
    glide("first");
    act(() => rerender({ enabled: false }));
    expect(wheel(part("second", "text")).defaultPrevented).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLIDE_SETTLE_MS, installWheelHandoff, WHEEL_GESTURE_MS } from "./wheel-handoff";

const NOTCH = 120;
const FRAME = 16;

let stop: () => void;
let vendor: { mockReturnValue(value: string): unknown };

/** jsdom has no layout: give the element a scroll range and the overflow that makes it a scroll area. */
function scrollable(id: string, range: number): void {
  const el = byId(id);
  let top = 0;
  el.style.overflowY = "auto";
  Object.defineProperties(el, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 100 + range },
    scrollTop: { get: () => top, set: (value: number) => (top = Math.min(range, Math.max(0, value))) },
  });
}

const byId = (id: string) => document.getElementById(id)!;
const top = (id: string) => byId(id).scrollTop;

beforeEach(() => {
  vendor = vi.spyOn(navigator, "vendor", "get").mockReturnValue("Google Inc.");
  vi.useFakeTimers();
  // The first glide must not start at the clock's zero.
  vi.advanceTimersByTime(10_000);
  document.body.innerHTML = `
    <div id="list"><p id="row">row</p></div>
    <header id="header"></header>
    <div id="note"><p id="text">text</p><div id="code"><p id="line">line</p></div></div>`;
  scrollable("list", 5_000);
  scrollable("note", 5_000);
  scrollable("code", 200);
  stop = installWheelHandoff();
});

afterEach(() => {
  stop();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function wheel(id: string, init: WheelEventInit = {}): WheelEvent {
  const event = new WheelEvent("wheel", { deltaY: NOTCH, bubbles: true, cancelable: true, ...init });
  byId(id).dispatchEvent(event);
  return event;
}

const scrolls = (id: string) => byId(id).dispatchEvent(new Event("scroll"));
const press = (id: string) => byId(id).dispatchEvent(new Event("pointerdown", { bubbles: true }));
const moves = (id: string) => byId(id).dispatchEvent(new Event("pointermove", { bubbles: true }));

/** A notch over `id`, and the first frame of the smooth scroll it starts in `area`. */
function glide(area = "list", id = "row"): void {
  wheel(id);
  vi.advanceTimersByTime(FRAME);
  scrolls(area);
}

describe("installWheelHandoff", () => {
  it.each([
    ["list", "row", "note", "text"],
    ["note", "text", "list", "row"],
  ])("while the %s glides, a press elsewhere hands the wheel over at once", (from, over, to, target) => {
    glide(from, over);
    press(target);
    expect(wheel(target).defaultPrevented).toBe(true);
    expect([top(from), top(to)]).toEqual([0, NOTCH]);
  });

  it("without a press the wheel stays the browser's", () => {
    glide();
    moves("text");
    expect(wheel("text").defaultPrevented).toBe(false);
    expect(top("note")).toBe(0);
  });

  it("a press before the glide changes nothing", () => {
    press("text");
    glide();
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  it("nor does one once the glide is over", () => {
    glide();
    vi.advanceTimersByTime(GLIDE_SETTLE_MS);
    press("text");
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  it("a press inside the gliding area changes nothing", () => {
    glide("note", "text");
    press("text");
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  it("a press back in the gliding area gives the wheel back to the browser", () => {
    glide();
    press("text");
    press("row");
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  it("an area inside the gliding one can be pressed too", () => {
    glide("note", "text");
    press("line");
    wheel("line");
    expect([top("code"), top("note")]).toEqual([NOTCH, 0]);
  });

  it("lasts as long as the glide does", () => {
    glide();
    press("text");
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(FRAME);
      scrolls("list");
    }
    vi.advanceTimersByTime(GLIDE_SETTLE_MS - 1);
    expect(wheel("text").defaultPrevented).toBe(true);
    scrolls("note");
    vi.advanceTimersByTime(1);
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  it("only over the pressed area", () => {
    glide();
    press("text");
    expect(wheel("header").defaultPrevented).toBe(false);
    expect(wheel("row").defaultPrevented).toBe(false);
  });

  it("chooses the innermost area with room that way for each wheel", () => {
    glide();
    press("text");
    wheel("line");
    expect([top("code"), top("note")]).toEqual([NOTCH, 0]);
    byId("code").scrollTop = 200;
    wheel("line");
    expect([top("code"), top("note")]).toEqual([200, NOTCH]);
    wheel("line", { deltaY: -NOTCH });
    expect([top("code"), top("note")]).toEqual([200 - NOTCH, NOTCH]);
    byId("code").style.overflowY = "hidden";
    wheel("line");
    expect([top("code"), top("note")]).toEqual([200 - NOTCH, 2 * NOTCH]);
  });

  it("when the press replaces what is under the pointer, what comes in its place scrolls", () => {
    glide();
    press("line");
    byId("code").remove();
    expect(wheel("text").defaultPrevented).toBe(true);
    expect(top("note")).toBe(NOTCH);
    expect(wheel("row").defaultPrevented).toBe(false);
  });

  it("a pressed area at its end doesn't pass the wheel on to the gliding one around it", () => {
    glide("note", "text");
    press("line");
    byId("code").scrollTop = 200;
    wheel("line");
    expect([top("code"), top("note")]).toEqual([200, 0]);
  });

  describe("where the document itself scrolls, as in a narrow window", () => {
    const root = document.documentElement;
    let rootTop = 0;

    beforeEach(() => {
      rootTop = 0;
      Object.defineProperties(root, {
        clientHeight: { configurable: true, value: 100 },
        clientWidth: { configurable: true, value: window.innerWidth - 15 },
        scrollHeight: { configurable: true, value: 5_100 },
        scrollTop: { configurable: true, get: () => rootTop, set: (value: number) => (rootTop = value) },
      });
    });
    afterEach(() => {
      root.removeAttribute("style");
      for (const name of ["clientHeight", "clientWidth", "scrollHeight", "scrollTop"]) Reflect.deleteProperty(root, name);
    });

    it("a press in an area hands the wheel over from the document, which keeps its width while held", () => {
      wheel("header");
      document.dispatchEvent(new Event("scroll"));
      const gutter = vi.spyOn(root.style, "scrollbarGutter", "set");
      press("text");
      wheel("text", { cancelable: false });
      expect(root.style.overflowY).toBe("hidden");
      expect(gutter).toHaveBeenCalledWith("stable");
      expect([rootTop, top("note")]).toEqual([0, NOTCH]);
    });

    it("a press outside every area hands it over to the document, unless that is locked", () => {
      glide();
      press("header");
      wheel("header");
      expect(rootTop).toBe(NOTCH);
      root.style.overflowY = "hidden";
      press("header");
      wheel("header");
      expect(rootTop).toBe(NOTCH);
    });
  });

  it("a press on something that doesn't scroll and stays hands nothing over", () => {
    glide();
    press("header");
    expect(wheel("header").defaultPrevented).toBe(false);
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  it.each<[string, WheelEventInit]>([
    ["Ctrl (zoom)", { ctrlKey: true }],
    ["⌘", { metaKey: true }],
    ["Shift (sideways)", { shiftKey: true }],
    ["a sideways wheel", { deltaX: NOTCH, deltaY: 0 }],
    ["a mostly sideways swipe", { deltaX: 30, deltaY: 4 }],
    ["a wheel that counts pages", { deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: 1 }],
  ])("leaves %s to the browser", (_name, init) => {
    glide();
    press("text");
    expect(wheel("text", init).defaultPrevented).toBe(false);
    expect(top("note")).toBe(0);
  });

  it("a wheel the page has handled itself isn't scrolled a second time", () => {
    glide();
    press("text");
    byId("text").addEventListener("wheel", (event) => event.preventDefault());
    wheel("text");
    expect(top("note")).toBe(0);
  });

  it("an area that moves without a wheel over it, as when a note follows the cursor, isn't taken for a glide", () => {
    scrolls("list");
    press("text");
    expect(wheel("text").defaultPrevented).toBe(false);
    vi.advanceTimersByTime(WHEEL_GESTURE_MS);
    wheel("text");
    scrolls("list");
    press("text");
    expect(wheel("text").defaultPrevented).toBe(false);
    vi.advanceTimersByTime(GLIDE_SETTLE_MS);
    scrolls("note");
    press("row");
    expect(wheel("row").defaultPrevented).toBe(false);
  });

  it("an area kept in step with the gliding one, as with notes scrolled in sync, is left to the browser", () => {
    glide();
    scrolls("note");
    vi.advanceTimersByTime(FRAME);
    scrolls("list");
    press("text");
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  it("but not one that moved just once meanwhile", () => {
    glide();
    scrolls("note");
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(FRAME);
      scrolls("list");
    }
    press("text");
    expect(wheel("text").defaultPrevented).toBe(true);
  });

  it("the same with the wheel already over the area kept in step", () => {
    glide();
    wheel("text");
    scrolls("note");
    press("text");
    expect(wheel("text").defaultPrevented).toBe(false);
  });

  describe("when the wheel was already turning over the pressed area, in a gesture a page can't cancel", () => {
    const list = () => byId("list").style;

    function pressMidGesture(): void {
      glide();
      wheel("text", { cancelable: false });
      press("text");
    }

    it("the gliding area is held still and the pressed one scrolls", () => {
      pressMidGesture();
      expect(list().overflowY).toBe("hidden");
      wheel("text", { cancelable: false });
      expect(top("note")).toBe(NOTCH);
    });

    it("also when the gliding area has come to its end and stands still", () => {
      glide();
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(GLIDE_SETTLE_MS);
        wheel("text", { cancelable: false });
      }
      press("text");
      wheel("text", { cancelable: false });
      expect(top("note")).toBe(NOTCH);
    });

    it("but nothing is held once the wheel has paused", () => {
      glide();
      vi.advanceTimersByTime(WHEEL_GESTURE_MS);
      wheel("text", { cancelable: false });
      press("text");
      expect(list().overflowY).toBe("auto");
      wheel("text", { cancelable: false });
      expect(top("note")).toBe(0);
    });

    it("not when the last wheel was over the gliding area itself or somewhere else: the next gesture can be cancelled", () => {
      glide();
      wheel("header");
      press("text");
      expect(list().overflowY).toBe("auto");
      vi.advanceTimersByTime(WHEEL_GESTURE_MS);
      glide("code", "line");
      press("text");
      expect(byId("code").style.overflowY).toBe("auto");
    });

    it("until the gesture has ended", () => {
      pressMidGesture();
      for (let i = 0; i < 5; i++) {
        vi.advanceTimersByTime(WHEEL_GESTURE_MS - 1);
        wheel("text", { cancelable: false });
      }
      expect(top("note")).toBe(5 * NOTCH);
      expect(list().overflowY).toBe("hidden");
      vi.advanceTimersByTime(WHEEL_GESTURE_MS);
      expect(list().overflowY).toBe("auto");
      wheel("text", { cancelable: false });
      expect(top("note")).toBe(5 * NOTCH);
    });

    it("or a new one starts, which can be cancelled", () => {
      pressMidGesture();
      expect(wheel("text").defaultPrevented).toBe(true);
      expect(list().overflowY).toBe("auto");
      expect(top("note")).toBe(NOTCH);
    });

    it("or the pointer leaves the pressed area", () => {
      pressMidGesture();
      moves("text");
      expect(list().overflowY).toBe("hidden");
      moves("row");
      expect(list().overflowY).toBe("auto");
    });

    it("also when that shows only after the press", () => {
      glide();
      press("text");
      expect(list().overflowY).toBe("auto");
      wheel("text", { cancelable: false });
      expect(list().overflowY).toBe("hidden");
    });

    it("a scrollbar keeps its place, so nothing inside changes width", () => {
      Object.defineProperties(byId("list"), { offsetWidth: { value: 110 }, clientWidth: { value: 100 } });
      const set = vi.spyOn(list(), "scrollbarGutter", "set");
      pressMidGesture();
      expect(set).toHaveBeenCalledWith("stable");
      vi.advanceTimersByTime(WHEEL_GESTURE_MS);
      expect(list().scrollbarGutter).toBe("");
    });

    it("without a scrollbar no place is kept for one", () => {
      Object.defineProperties(byId("list"), { offsetWidth: { value: 102 }, clientLeft: { value: 1 }, clientWidth: { value: 100 } });
      pressMidGesture();
      expect(list().scrollbarGutter).toBe("");
    });

    it("the steps made by hand aren't taken for the browser's own scrolling", () => {
      pressMidGesture();
      for (let i = 0; i < 3; i++) {
        wheel("text", { cancelable: false });
        scrolls("note");
      }
      expect(list().overflowY).toBe("hidden");
      expect(top("note")).toBe(3 * NOTCH);
    });

    it("but not when the pressed area turns out to scroll by itself: the gesture is its own", () => {
      pressMidGesture();
      wheel("text", { cancelable: false });
      byId("note").scrollTop += NOTCH;
      scrolls("note");
      expect(list().overflowY).toBe("auto");
      wheel("text", { cancelable: false });
      expect(top("note")).toBe(2 * NOTCH);
    });
  });

  it("can cancel wheels only after a press: otherwise every gesture would wait for the page", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const blocking = () => add.mock.calls.filter(([type, , options]) => type === "wheel" && (options as AddEventListenerOptions).passive !== true).length;
    stop();
    stop = installWheelHandoff();
    glide();
    expect(blocking()).toBe(0);
    press("text");
    expect(blocking()).toBe(1);
    remove.mockClear();
    vi.advanceTimersByTime(GLIDE_SETTLE_MS);
    expect(remove.mock.calls.map(([type]) => type)).toContain("wheel");
  });

  it("does nothing in a browser that isn't Chromium", () => {
    stop();
    vendor.mockReturnValue("");
    stop = installWheelHandoff();
    glide();
    press("text");
    expect(wheel("text").defaultPrevented).toBe(false);
  });
});

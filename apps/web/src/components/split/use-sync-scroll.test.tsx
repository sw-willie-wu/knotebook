import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { AppShellLayout } from "@/components/AppShellLayout";
import i18n from "@/i18n";
import "@/i18n/split-strings";
import { NOTE_ROUTE_PATTERNS } from "@/lib/phone-list";
import { SPLIT_DIVIDER, SPLIT_NOTE_MIN_HEIGHT, SPLIT_NOTE_MIN_WIDTH } from "@/lib/split-layout";
import { NoteView } from "@/pages/note-view/NoteView";
import { stubLayoutTier } from "@/test/layout-tier";

vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-testid="shell">{children}</div>,
}));

// The root's size, as the browser would measure it; any other element measures 0.
const size = vi.hoisted(() => ({ width: 0, height: 0, listeners: new Set<() => void>() }));
vi.mock("@/components/split/use-element-size", async () => {
  const React = await import("react");
  const subscribe = (listener: () => void) => {
    size.listeners.add(listener);
    return () => size.listeners.delete(listener);
  };
  return {
    useElementSize: (el: HTMLElement | null) => {
      const snapshot = React.useSyncExternalStore(subscribe, () => `${size.width}x${size.height}`);
      const [width, height] = snapshot.split("x").map(Number);
      return el?.querySelector(':scope > div > [data-split-side="first"]') ? { width, height } : { width: 0, height: 0 };
    },
  };
});

// The note body's scroll container wraps the article flow, as in NoteEditor; a table inside it scrolls on its own.
vi.mock("@/pages/note-view/NoteView", () => ({
  NoteView: ({ side, noteId }: { side: "first" | "second"; noteId: string | undefined }) => (
    <div>
      <input data-note-title-input="" aria-label={`${side} title`} value={noteId ?? ""} readOnly />
      <div data-testid={`${side} body`}>
        <div data-article-flow="">
          <div data-testid={`${side} table`} />
        </div>
      </div>
    </div>
  ),
}));

const B = "bbbbbbbb-2222-4222-8222-222222222222";
const ROW_W = 2 * SPLIT_NOTE_MIN_WIDTH + SPLIT_DIVIDER;
const STACK_H = 2 * SPLIT_NOTE_MIN_HEIGHT + SPLIT_DIVIDER;

function FirstPage() {
  return (
    <NoteView
      side="first"
      noteId="aaaaaaaa-1111-4111-8111-111111111111"
      paramsKey="n:alice/a"
      resolveError={null}
      resolveRef={undefined}
      presenting={false}
      isNavigatingAway={() => false}
      leavingRef={{ current: false }}
    />
  );
}

const nav: { go: (to: string) => void } = { go: () => {} };
function NavHandle() {
  const location = useLocation();
  const navigate = useNavigate();
  nav.go = (to) => void navigate(to);
  return <p data-testid="url">{`${location.pathname}${location.search}`}</p>;
}

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<AppShellLayout />}>
          {NOTE_ROUTE_PATTERNS.map((path) => (
            <Route key={path} path={path} element={<FirstPage />} />
          ))}
        </Route>
      </Routes>
      <NavHandle />
    </MemoryRouter>,
  );
}

function setSize(width: number, height: number) {
  act(() => {
    size.width = width;
    size.height = height;
    for (const listener of [...size.listeners]) listener();
  });
}

interface Scroller {
  el: HTMLElement;
  /** Every value written to `scrollTop`, by anyone but the person scrolling. */
  writes: number[];
  top(): number;
  /** The person scrolls it: the position changes, then the browser fires `scroll`. */
  scrollTo(top: number): void;
  /** The `scroll` event the browser fires after a script moved it. */
  fireScroll(): void;
}

/** jsdom has no layout: give the element a scroll range, and round written positions to whole pixels as browsers do. */
function scrollable(el: HTMLElement, scrollHeight: number, clientHeight: number): Scroller {
  let top = 0;
  const writes: number[] = [];
  const max = scrollHeight - clientHeight;
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      writes.push(value);
      top = Math.round(Math.min(max, Math.max(0, value)));
    },
  });
  return {
    el,
    writes,
    top: () => top,
    scrollTo(next) {
      top = next;
      fireEvent.scroll(el);
    },
    fireScroll() {
      fireEvent.scroll(el);
    },
  };
}

/** The first note scrolls 1000 px, the second 333 px: a share moved by pixels would land elsewhere. */
function bodies() {
  return {
    first: scrollable(screen.getByTestId("first body"), 1600, 600),
    second: scrollable(screen.getByTestId("second body"), 733, 400),
  };
}

const syncButton = () => screen.getByRole("button", { name: "Sync scrolling" });

async function openBoth() {
  renderAt(`/n/alice/a?pane=${B}`);
  await screen.findByLabelText("second title");
}

describe("sync scrolling in the compare view", () => {
  beforeEach(() => {
    stubLayoutTier("docked");
    size.width = 1440;
    size.height = 900;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is off by default: a toggle beside the swap button, and each note scrolls on its own", async () => {
    await openBoth();
    expect(syncButton()).toHaveAttribute("aria-pressed", "false");
    expect(syncButton().parentElement).toBe(screen.getByRole("button", { name: "Swap" }).parentElement);
    const { first, second } = bodies();
    first.scrollTo(500);
    expect(second.writes).toEqual([]);
    second.scrollTo(100);
    expect(first.writes).toEqual([]);
  });

  it("side by side: scrolling the first to half its range moves the second to half of its own, and the other way round", async () => {
    await openBoth();
    expect(document.querySelector("[data-split-layout]")).toHaveAttribute("data-split-layout", "row");
    fireEvent.click(syncButton());
    expect(syncButton()).toHaveAttribute("aria-pressed", "true");
    const { first, second } = bodies();

    first.scrollTo(500);
    expect(second.writes).toEqual([166.5]);
    expect(second.top()).toBe(167);

    second.fireScroll();
    second.scrollTo(333);
    expect(first.top()).toBe(1000);
  });

  it("stacked: the same proportional sync", async () => {
    size.width = ROW_W - 1;
    size.height = STACK_H + 100;
    await openBoth();
    expect(document.querySelector("[data-split-layout]")).toHaveAttribute("data-split-layout", "stacked");
    fireEvent.click(syncButton());
    const { first, second } = bodies();

    first.scrollTo(500);
    expect(second.top()).toBe(167);
    second.fireScroll();
    second.scrollTo(0);
    expect(first.top()).toBe(0);
  });

  it("the scroll its own move causes doesn't drive back: no loop, and the first note stays where the person put it", async () => {
    await openBoth();
    fireEvent.click(syncButton());
    const { first, second } = bodies();

    first.scrollTo(500);
    expect(second.writes).toHaveLength(1);
    // Rounded to 167 px, which is 50.15 % of the second note's range: following it back would move the first to 501.5.
    second.fireScroll();
    expect(first.writes).toEqual([]);
    expect(first.top()).toBe(500);

    // Two moves of the first in one frame: the browser fires one scroll event on the second, after both.
    first.scrollTo(600);
    first.scrollTo(700);
    expect(second.top()).toBe(233);
    second.fireScroll();
    expect(first.writes).toEqual([]);
    expect(first.top()).toBe(700);
  });

  it("the person scrolling the other note before its echo arrives is followed, not taken for the echo", async () => {
    await openBoth();
    fireEvent.click(syncButton());
    const { first, second } = bodies();
    first.scrollTo(500);
    expect(second.top()).toBe(167);
    second.scrollTo(333);
    expect(first.top()).toBe(1000);
  });

  it("a scroll inside a note other than its body, such as a wide table, moves nothing", async () => {
    await openBoth();
    const { first, second } = bodies();
    // Out of step before sync is on, so a scroll taken for the body's would move the second.
    first.scrollTo(500);
    fireEvent.click(syncButton());
    const table = scrollable(screen.getByTestId("first table"), 900, 300);
    table.scrollTo(300);
    expect(second.writes).toEqual([]);
  });

  it("turning it off stops it", async () => {
    await openBoth();
    fireEvent.click(syncButton());
    fireEvent.click(syncButton());
    expect(syncButton()).toHaveAttribute("aria-pressed", "false");
    const { first, second } = bodies();
    first.scrollTo(500);
    expect(second.writes).toEqual([]);
  });

  it("is off again after the compare view closes and reopens", async () => {
    await openBoth();
    fireEvent.click(syncButton());
    act(() => nav.go("/n/alice/a"));
    expect(screen.queryByLabelText("second title")).not.toBeInTheDocument();
    act(() => nav.go(`/n/alice/a?pane=${B}`));
    await screen.findByLabelText("second title");
    expect(syncButton()).toHaveAttribute("aria-pressed", "false");
    const { first, second } = bodies();
    first.scrollTo(500);
    expect(second.writes).toEqual([]);
  });

  it("moves nothing while the second note is hidden for lack of room", async () => {
    await openBoth();
    fireEvent.click(syncButton());
    setSize(ROW_W - 1, STACK_H - 1);
    expect(document.querySelector("[data-split-layout]")).toBeNull();
    const { first, second } = bodies();
    first.scrollTo(500);
    expect(second.writes).toEqual([]);
  });

  it("a wheel over one note while the other still glides is handed over with sync off, and left to the browser with it on", async () => {
    const vendor = vi.spyOn(navigator, "vendor", "get").mockReturnValue("Google Inc.");
    onTestFinished(() => vendor.mockRestore());
    await openBoth();
    const { first, second } = bodies();
    // False when the event was cancelled.
    const wheelOverSecondDuringGlide = () => {
      fireEvent.wheel(first.el, { deltaY: 120 });
      first.scrollTo(first.top() + 20);
      return fireEvent.wheel(second.el, { deltaY: 120 });
    };
    expect(wheelOverSecondDuringGlide()).toBe(false);
    fireEvent.click(syncButton());
    expect(wheelOverSecondDuringGlide()).toBe(true);
  });

  it("is labelled in both languages", () => {
    expect(i18n.getFixedT("en")("split.syncScroll")).toBe("Sync scrolling");
    expect(i18n.getFixedT("zh-TW")("split.syncScroll")).toBe("同步捲動");
  });
});

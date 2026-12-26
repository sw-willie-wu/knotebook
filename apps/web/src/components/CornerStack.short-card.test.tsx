import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useRef, type ReactNode } from "react";
import i18n from "@/i18n";
import { CommentsProvider, NOOP_COMMENTS } from "@/lib/comments-context";
import { ReferencesProvider, NOOP_REFERENCES } from "@/lib/references-context";
import { VersionsProvider, NOOP_VERSIONS } from "@/lib/versions-context";
import { SplitViewContext, type SplitViewValue } from "@/components/split/split-view-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { CornerStack, useCornerStackBubbles, useCornerStackFit } from "./CornerStack";
import { CORNER_STACK_COLLAPSED_STORAGE_KEY, __resetCornerStackForTests } from "./corner-stack-state";
import { cornerStackFootprint } from "./corner-stack-geometry";

const HEADER_BOTTOM = 60;
// Three bubbles and the toggle.
const FULL = cornerStackFootprint(4);

// Each card's room is what lies between its header and its stack's anchor, as the browser would lay them out.
function stubRects() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const card = this.closest<HTMLElement>("[data-room]");
    if (card === null) return new DOMRect(0, 0, 0, 0);
    if (this.hasAttribute("data-card-header")) return new DOMRect(0, 0, 400, HEADER_BOTTOM);
    if (this.getAttribute("data-testid") === "corner-anchor") return new DOMRect(0, HEADER_BOTTOM + Number(card.dataset.room), 400, 0);
    return new DOMRect(0, 0, 0, 0);
  });
}

function Card({ name, room }: { name: string; room: number }) {
  const headerRef = useRef<HTMLDivElement>(null);
  const fit = useCornerStackFit(headerRef);
  const count = useCornerStackBubbles(fit).count;
  return (
    <section data-testid={name} data-room={room}>
      <div ref={headerRef} data-card-header="" />
      <span data-testid="count">{count}</span>
      <CornerStack fit={fit} />
    </section>
  );
}

function Panels({ children }: { children: ReactNode }) {
  return (
    <VersionsProvider value={{ ...NOOP_VERSIONS, enabled: true }}>
      <CommentsProvider value={{ ...NOOP_COMMENTS, enabled: true }}>
        <ReferencesProvider value={{ ...NOOP_REFERENCES, enabled: true }}>{children}</ReferencesProvider>
      </CommentsProvider>
    </VersionsProvider>
  );
}

const COMPARING: SplitViewValue = { secondShown: true, activeSide: "first" };

function renderCards(split: SplitViewValue | null, rooms: { short: number; tall: number }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (value: SplitViewValue | null) => (
    <QueryClientProvider client={queryClient}>
      <SplitViewContext.Provider value={value}>
        <Panels>
          <Card name="short" room={rooms.short} />
          <Card name="tall" room={rooms.tall} />
        </Panels>
      </SplitViewContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(split));
  return { rerender: (value: SplitViewValue | null) => view.rerender(tree(value)) };
}

const card = (name: string) => screen.getByTestId(name);
const toggleOf = (name: string) => within(card(name)).getByTestId("corner-toggle");
const bubblesOf = (name: string) => within(card(name)).queryByTestId("corner-bubbles");
const countOf = (name: string) => within(card(name)).getByTestId("count").textContent;

describe("CornerStack in a card too short for it (#579)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    window.localStorage.clear();
    __resetCornerStackForTests();
    stubLayoutTier("docked");
    stubRects();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("a card shorter than its header plus the whole stack shows only the toggle; one exactly that tall shows the bubbles; the stored preference stays unset", () => {
    renderCards(COMPARING, { short: FULL - 1, tall: FULL });
    expect(bubblesOf("short")).toBeNull();
    expect(toggleOf("short")).toHaveAttribute("aria-expanded", "false");
    expect(countOf("short")).toBe("1");
    expect(bubblesOf("tall")).not.toBeNull();
    expect(toggleOf("tall")).toHaveAttribute("aria-expanded", "true");
    expect(countOf("tall")).toBe("4");
    expect(window.localStorage.getItem(CORNER_STACK_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it("the toggle in a short card expands only that card's stack, for now: the other note's stack and the stored preference don't change", () => {
    renderCards(COMPARING, { short: FULL - 1, tall: 2 * FULL });
    fireEvent.click(toggleOf("short"));
    expect(bubblesOf("short")).not.toBeNull();
    expect(toggleOf("short")).toHaveAttribute("aria-expanded", "true");
    expect(countOf("short")).toBe("4");
    expect(bubblesOf("tall")).not.toBeNull();
    expect(window.localStorage.getItem(CORNER_STACK_COLLAPSED_STORAGE_KEY)).toBeNull();
    fireEvent.click(toggleOf("short"));
    expect(bubblesOf("short")).toBeNull();
    expect(bubblesOf("tall")).not.toBeNull();
    expect(window.localStorage.getItem(CORNER_STACK_COLLAPSED_STORAGE_KEY)).toBeNull();
  });

  it("the toggle of a card with room still writes the stored preference, which a short card doesn't follow", () => {
    renderCards(COMPARING, { short: FULL - 1, tall: 2 * FULL });
    fireEvent.click(toggleOf("tall"));
    expect(bubblesOf("tall")).toBeNull();
    expect(window.localStorage.getItem(CORNER_STACK_COLLAPSED_STORAGE_KEY)).toBe("1");
    fireEvent.click(toggleOf("short"));
    expect(bubblesOf("short")).not.toBeNull();
    expect(bubblesOf("tall")).toBeNull();
    expect(window.localStorage.getItem(CORNER_STACK_COLLAPSED_STORAGE_KEY)).toBe("1");
  });

  it("the expansion lasts only while the card is short: after the compare view gives it room and takes it back, the stack is collapsed again", () => {
    const view = renderCards(COMPARING, { short: FULL - 1, tall: 2 * FULL });
    fireEvent.click(toggleOf("short"));
    expect(bubblesOf("short")).not.toBeNull();
    view.rerender({ secondShown: false, activeSide: "first" });
    expect(bubblesOf("short")).not.toBeNull();
    view.rerender(COMPARING);
    expect(bubblesOf("short")).toBeNull();
  });

  it("when the local expansion ends under a collapsed stored preference, the focus on one of its bubbles moves to its toggle", () => {
    const view = renderCards(COMPARING, { short: FULL - 1, tall: 2 * FULL });
    fireEvent.click(toggleOf("tall"));
    fireEvent.click(toggleOf("short"));
    within(card("short")).getByTestId("comments-bubble").focus();
    view.rerender({ secondShown: false, activeSide: "first" });
    expect(bubblesOf("short")).toBeNull();
    expect(toggleOf("short")).toHaveFocus();
  });

  it("a card that the layout makes short after it mounted collapses its stack when its size changes", () => {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          observers.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    renderCards(COMPARING, { short: FULL - 1, tall: FULL });
    expect(bubblesOf("tall")).not.toBeNull();
    card("tall").dataset.room = String(FULL - 1);
    act(() => {
      for (const callback of observers) callback([], {} as ResizeObserver);
    });
    expect(bubblesOf("tall")).toBeNull();
    expect(toggleOf("tall")).toHaveAttribute("aria-expanded", "false");
  });

  it("with the compare view closed, the same short card shows the stack as stored", () => {
    renderCards(null, { short: FULL - 1, tall: FULL });
    expect(bubblesOf("short")).not.toBeNull();
    expect(countOf("short")).toBe("4");
    fireEvent.click(toggleOf("short"));
    expect(bubblesOf("short")).toBeNull();
    expect(bubblesOf("tall")).toBeNull();
    expect(window.localStorage.getItem(CORNER_STACK_COLLAPSED_STORAGE_KEY)).toBe("1");
  });
});

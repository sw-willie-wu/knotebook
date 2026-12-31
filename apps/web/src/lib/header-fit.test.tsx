import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { useRef } from "react";
import type { NoteHeaderButton } from "@knotebook/shared";
import { fitHeaderButtons, knownHeaderButtons, phoneHeaderButtons, useHeaderRoom } from "./header-fit";

const FIVE: NoteHeaderButton[] = ["favorite", "width", "copy_link", "present", "export"];

describe("fitHeaderButtons", () => {
  it.each<[number, NoteHeaderButton[]]>([
    [9, FIVE],
    [5, FIVE],
    [4, ["favorite", "copy_link", "present", "export"]],
    [3, ["favorite", "copy_link", "present"]],
    [1, ["favorite"]],
    [0, []],
  ])("room for %i: width goes first, then from the end", (count, shown) => {
    expect(fitHeaderButtons(FIVE, { count, width: true })).toEqual(shown);
  });

  it("without room for the width button the others keep their places", () => {
    expect(fitHeaderButtons(FIVE, { count: 9, width: false })).toEqual(["favorite", "copy_link", "present", "export"]);
    expect(fitHeaderButtons(["width"], { count: 0, width: true })).toEqual([]);
  });
});

it("a phone takes the first two of what a phone can have", () => {
  expect(phoneHeaderButtons(["width", "compare", "export", "favorite", "present"])).toEqual(["export", "favorite"]);
  expect(phoneHeaderButtons([])).toEqual([]);
});

it("names this version doesn't know are passed over", () => {
  expect(knownHeaderButtons(["later_thing" as NoteHeaderButton, "export"])).toEqual(["export"]);
});

describe("useHeaderRoom", () => {
  let inner = 0;
  const sizes = new Set<() => void>();
  function Header({ phone, others }: { phone: boolean; others: number[] }) {
    const ref = useRef<HTMLDivElement>(null);
    const room = useHeaderRoom(ref, phone);
    return (
      <header style={{ paddingLeft: 20, paddingRight: 20, columnGap: 12 }}>
        <input />
        {others.map((width, i) => (
          <i key={i} data-w={width} />
        ))}
        <b data-w={500} style={{ position: "absolute" }} />
        <b data-w={500} style={{ display: "none" }} />
        <span data-testid="last-edited" data-w={300} />
        <div ref={ref} />
        <output>{`${room.count} ${room.width}`}</output>
      </header>
    );
  }
  const setup = (width: number, phone = false, others = [32, 32]) => {
    inner = width;
    return render(<Header phone={phone} others={others} />);
  };
  const room = () => screen.getByRole("status").textContent;

  beforeEach(() => {
    sizes.clear();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => (inner === 0 ? 0 : inner + 40));
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return new DOMRect(0, 0, Number((this as HTMLElement).dataset.w ?? 0), 32);
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly notify: () => void) {
          sizes.add(notify);
        }
        observe() {}
        disconnect() {
          sizes.add(this.notify);
        }
      },
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Taken: 160 for the title, 2 × 44, 12 each for the label and the output; each button is 44.
  it.each<[number, string]>([
    [696, "9 true"],
    [695, "9 false"],
    [448, "4 false"],
    [447, "3 false"],
    // The first button stays down to 288, as long as the title keeps its smallest width.
    [290, "1 false"],
    [288, "1 false"],
    [287, "0 false"],
  ])("inner width %i -> %s", (width, expected) => {
    setup(width);
    expect(room()).toBe(expected);
  });

  it("no layout: everything has room", () => {
    setup(0);
    expect(room()).toBe("Infinity true");
  });

  it("phone: two places and no width button, or none where even one would push Share out", () => {
    setup(350, true);
    expect(room()).toBe("2 false");
    act(() => {
      inner = 280;
      for (const notify of sizes) notify();
    });
    expect(room()).toBe("0 false");
  });

  it("counts again when someone joins, though the header keeps its size", async () => {
    const view = setup(448);
    expect(room()).toBe("4 false");
    await act(async () => view.rerender(<Header phone={false} others={[32, 32, 24]} />));
    expect(room()).toBe("3 false");
  });
});

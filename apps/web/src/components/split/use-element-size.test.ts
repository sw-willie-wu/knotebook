import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useElementSize } from "./use-element-size";

type Callback = (entries: { contentRect: { width: number; height: number } }[]) => void;
const observers: Callback[] = [];
class FakeResizeObserver {
  constructor(callback: Callback) {
    observers.push(callback);
  }
  observe() {}
  disconnect() {}
}

function element(width: number, height: number): HTMLElement {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientWidth", { value: width });
  Object.defineProperty(el, "clientHeight", { value: height });
  return el;
}

describe("useElementSize", () => {
  afterEach(() => {
    observers.length = 0;
    vi.unstubAllGlobals();
  });

  it("reads the client size first, keeps the same object for an equal reading, and follows a changed content box", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const el = element(800, 600);
    const { result } = renderHook(() => useElementSize(el));
    expect(result.current).toEqual({ width: 800, height: 600 });
    const first = result.current;
    act(() => observers[0]!([{ contentRect: { width: 800, height: 600 } }]));
    expect(result.current).toBe(first);
    act(() => observers[0]!([{ contentRect: { width: 700, height: 600 } }]));
    expect(result.current).toEqual({ width: 700, height: 600 });
  });
});

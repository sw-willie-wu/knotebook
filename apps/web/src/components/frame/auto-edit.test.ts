import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeFrameEdit, peekFrameEdit, requestFrameEdit } from "./auto-edit";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  consumeFrameEdit("a");
  consumeFrameEdit("b");
  vi.useRealTimers();
});

describe("frame auto-edit request", () => {
  it("is visible to every read until it is consumed", () => {
    requestFrameEdit("a");
    expect(peekFrameEdit("a")).toBe(true);
    expect(peekFrameEdit("a")).toBe(true);
    consumeFrameEdit("a");
    expect(peekFrameEdit("a")).toBe(false);
  });

  it("is for one block only", () => {
    requestFrameEdit("a");
    expect(peekFrameEdit("b")).toBe(false);
  });

  it("expires by itself when the block never mounts", () => {
    requestFrameEdit("a");
    vi.advanceTimersByTime(1999);
    expect(peekFrameEdit("a")).toBe(true);
    vi.advanceTimersByTime(2);
    expect(peekFrameEdit("a")).toBe(false);
  });

  it("a stale request is dropped when the next one is made", () => {
    requestFrameEdit("a");
    vi.advanceTimersByTime(2001);
    requestFrameEdit("b");
    expect(peekFrameEdit("a")).toBe(false);
    expect(peekFrameEdit("b")).toBe(true);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { measureNaturalWidth } from "./natural-width";

const file = () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("measureNaturalWidth", () => {
  it("NW1 returns the decoded width and closes the bitmap", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(() => Promise.resolve({ width: 80, close })));
    await expect(measureNaturalWidth(file())).resolves.toBe(80);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("NW2 a decode that throws or rejects gives undefined", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(() => {
      throw new TypeError("not decodable");
    }));
    await expect(measureNaturalWidth(file())).resolves.toBeUndefined();
    vi.stubGlobal("createImageBitmap", vi.fn(() => Promise.reject(new DOMException("bad", "InvalidStateError"))));
    await expect(measureNaturalWidth(file())).resolves.toBeUndefined();
  });

  it("NW3 a decode slower than one second gives undefined; the bitmap is still closed when it arrives", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    let finish!: (bitmap: { width: number; close: () => void }) => void;
    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise((resolve) => (finish = resolve))));
    const measured = measureNaturalWidth(file());
    let settled: number | undefined | "pending" = "pending";
    void measured.then((w) => (settled = w));
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeUndefined();
    finish({ width: 80, close });
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("NW4 a browser without createImageBitmap gives undefined", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    await expect(measureNaturalWidth(file())).resolves.toBeUndefined();
  });
});

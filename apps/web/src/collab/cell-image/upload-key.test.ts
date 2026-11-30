import { afterEach, describe, expect, it, vi } from "vitest";
import { newUploadKey } from "./upload-key";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("newUploadKey", () => {
  it("UK1 works without crypto.randomUUID and gives 32 lowercase hex characters, different on each call", () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    expect("randomUUID" in globalThis.crypto).toBe(false);
    const a = newUploadKey();
    const b = newUploadKey();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it("UK2 each byte is written as two hex digits, so small bytes keep their leading zero", () => {
    vi.stubGlobal("crypto", { getRandomValues: (a: Uint8Array) => a.fill(10) });
    expect(newUploadKey()).toBe("0a".repeat(16));
  });
});

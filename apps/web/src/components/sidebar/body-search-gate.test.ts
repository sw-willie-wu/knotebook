import { describe, expect, it } from "vitest";
import { bodySearchGate } from "./body-search-gate";

describe("bodySearchGate (needs at least 2 characters)", () => {
  it.each([
    ["", "off"],
    ["  ", "off"],
    ["a", "tooShort"],
    ["中", "tooShort"],
    [" a ", "tooShort"],
    ["😀", "tooShort"], // 1 code point, 2 code units
    ["ab", "search"],
    ["中文", "search"],
    [" ab ", "search"],
  ] as const)("%j -> %s", (raw, gate) => {
    expect(bodySearchGate(raw)).toBe(gate);
  });
});

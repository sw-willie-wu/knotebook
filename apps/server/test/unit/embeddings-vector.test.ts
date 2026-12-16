import { describe, expect, it } from "vitest";
import { TopK, cosine, decodeVector, dot, encodeVector, normalize } from "../../src/embeddings/vector.js";

describe("normalize", () => {
  it("scales to unit length", () => {
    const v = normalize([3, 4])!;
    expect(v[0]).toBeCloseTo(0.6);
    expect(v[1]).toBeCloseTo(0.8);
  });
  it("returns null for a zero or non-finite vector", () => {
    expect(normalize([0, 0])).toBeNull();
    expect(normalize([1, Number.NaN])).toBeNull();
    expect(normalize([Number.POSITIVE_INFINITY, 1])).toBeNull();
  });
});

describe("cosine", () => {
  it("is 1 for the same direction, 0 for orthogonal, -1 for opposite, regardless of length", () => {
    expect(cosine([1, 2], [2, 4])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 5])).toBeCloseTo(0);
    expect(cosine([1, 1], [-3, -3])).toBeCloseTo(-1);
  });
  it("is 0 when a vector has no direction", () => {
    expect(cosine([0, 0], [1, 1])).toBe(0);
  });
  it("dot rejects a length mismatch", () => {
    expect(() => dot(new Float32Array(2), new Float32Array(3))).toThrow(RangeError);
  });
});

describe("encode/decode", () => {
  it("round-trips Float32 values through little-endian bytes", () => {
    const v = new Float32Array([0.25, -1.5, 3]);
    const buf = encodeVector(v);
    expect(buf.length).toBe(12);
    expect(buf.readFloatLE(0)).toBe(0.25);
    expect(Array.from(decodeVector(buf))).toEqual([0.25, -1.5, 3]);
  });
});

describe("TopK", () => {
  it("keeps the highest scores in descending order, earlier item first on a tie", () => {
    const t = new TopK<string>(3);
    for (const [k, s] of [["a", 0.1], ["b", 0.9], ["c", 0.5], ["d", 0.5], ["e", 0.7], ["f", 0.2]] as const) t.push(k, s);
    expect(t.result().map(r => r.item)).toEqual(["b", "e", "c"]);
  });
  it("limit 0 keeps nothing", () => {
    const t = new TopK<string>(0);
    t.push("a", 1);
    expect(t.result()).toEqual([]);
  });
});

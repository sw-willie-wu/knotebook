import { describe, expect, it } from "vitest";
import { chatBudget, measure } from "../../src/ai/chat/budget.js";
import { chatUsageDto, readStoredUsage, type StoredUsage } from "../../src/ai/chat/stored-usage.js";

// The default limits.
const limits = { questionChars: 4_000, historyChars: 12_000, toolResultChars: 40_000 };

describe("chatBudget", () => {
  it("without a context size the total is the fixed text plus the three limits, in characters", () => {
    expect(chatBudget({ contextTokens: null, fixedChars: 15_001, limits })).toEqual({ unit: "char", limit: 71_001, sendMax: 71_001, condenseAt: 56_800, readMin: 40_000 });
  });

  it.each([
    [16_384, 13_107, 13_107],
    [65_536, 57_344, 52_428],
    [262_144, 235_929, 209_715],
  ])("a context of %i tokens sends at most %i and condenses at %i, whatever the character limits are", (contextTokens, sendMax, condenseAt) => {
    const expected = { unit: "token", limit: contextTokens, sendMax, condenseAt, readMin: 0 };
    expect(chatBudget({ contextTokens, fixedChars: 15_000, limits })).toEqual(expected);
    expect(chatBudget({ contextTokens, fixedChars: 1, limits: { questionChars: 1, historyChars: 1, toolResultChars: 1 } })).toEqual(expected);
  });

  it("never condenses above what a request may reach", () => {
    for (const contextTokens of [16_384, 20_000, 40_000, 40_960, 41_000, 50_000, 10_000_000]) {
      const budget = chatBudget({ contextTokens, fixedChars: 0, limits });
      expect(budget.condenseAt).toBeLessThanOrEqual(budget.sendMax);
    }
  });
});

describe("measure", () => {
  it("counts characters as the string's length", () => {
    expect([measure("char", ""), measure("char", "abc"), measure("char", "中文😀")]).toEqual([0, 3, 4]);
  });

  it("estimates tokens by kind of character, rounding up", () => {
    expect(measure("token", "")).toBe(0);
    expect(measure("token", "a")).toBe(1);
    expect(measure("token", "a".repeat(100))).toBe(32);
    expect(measure("token", "中".repeat(10))).toBe(9);
    expect(measure("token", "，。「」あアー한".repeat(10))).toBe(72);
    expect(measure("token", "中文ab")).toBe(3);
    // One character each, though two code units.
    expect(measure("token", "😀".repeat(100))).toBe(32);
    expect(measure("token", "𠀋".repeat(100))).toBe(90);
  });
});

const usage: StoredUsage = { unit: "token", limit: 65_536, total: 1_000, reported: true, parts: { fixed: 500, memory: 100, question: 100, read: 100 }, modelId: "m" };
const sum = (parts: Record<string, number>) => Object.values(parts).reduce((a, b) => a + b, 0);

describe("chatUsageDto", () => {
  it("scales the estimates to the total and puts what rounding leaves over on the largest part", () => {
    expect(chatUsageDto(usage, { condense: "ready" })).toEqual({ unit: "token", limit: 65_536, total: 1_000, reported: true, parts: { fixed: 625, memory: 125, question: 125, read: 125 }, condense: "ready" });
    // Each rounds to 333, which leaves one over.
    expect(chatUsageDto({ ...usage, parts: { fixed: 100, memory: 100, question: 100, read: 0 } }, { condense: "ready" }).parts).toEqual({ fixed: 334, memory: 333, question: 333, read: 0 });
  });

  it("adds up to the total for any estimates", () => {
    for (const total of [0, 7, 999, 1_000, 1_001, 40_003]) {
      for (const parts of [usage.parts, { fixed: 1, memory: 1, question: 1, read: 4 }, { fixed: 3_333, memory: 3_333, question: 3_333, read: 0 }]) {
        expect(sum({ ...chatUsageDto({ ...usage, total, parts }, { condense: "done" }).parts })).toBe(total);
      }
    }
    expect(chatUsageDto({ ...usage, total: 0, parts: { fixed: 0, memory: 0, question: 0, read: 0 } }, { condense: "single" }).parts).toEqual({ fixed: 0, memory: 0, question: 0, read: 0 });
  });

  it("marks a summary and an estimate after condensing, and keeps the rest of the record to the server", () => {
    const dto = chatUsageDto({ ...usage, summary: true, omittedThroughSeq: 2, condenseFailed: true, readCut: "room" }, { condense: "done", estimatedAfterCondensing: true });
    expect(dto).toMatchObject({ summary: true, estimatedAfterCondensing: true, condense: "done" });
    expect(Object.keys(dto).sort()).toEqual(["condense", "estimatedAfterCondensing", "limit", "parts", "reported", "summary", "total", "unit"]);
  });
});

describe("readStoredUsage", () => {
  it("returns what was stored, without fields it doesn't know", () => {
    const full: StoredUsage = { ...usage, summary: true, omittedThroughSeq: 4, condenseFailed: true, readCut: "calls" };
    expect(readStoredUsage({ ...full, added: 1 })).toEqual(full);
  });

  it("without a reason for the cut it doesn't know, which a later release may have stored, and with the rest", () => {
    expect(readStoredUsage({ ...usage, readCut: "time" })).toEqual({ ...usage, readCut: "time" });
    expect(readStoredUsage({ ...usage, summary: true, readCut: "later" })).toEqual({ ...usage, summary: true });
  });

  it.each([
    null,
    undefined,
    "usage",
    [],
    {},
    { ...usage, unit: "word" },
    { ...usage, total: "1000" },
    { ...usage, limit: 0 },
    { ...usage, parts: { fixed: 1 } },
    { ...usage, parts: { ...usage.parts, read: -1 } },
  ])("is null for %j, without throwing", value => {
    expect(readStoredUsage(value)).toBeNull();
  });
});

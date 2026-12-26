import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/split-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import splitEn from "./split.en.json";
import splitZhTW from "./split.zh-TW.json";

// The main-JSON parity test (`index.test.ts`) does not cover the lazy split pack, so placement, parity and literals are pinned here.

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

const mainEn = JSON.parse(enRaw) as Record<string, Record<string, unknown> | undefined>;
const mainZhTW = JSON.parse(zhTWRaw) as Record<string, Record<string, unknown> | undefined>;

describe("split bundle placement", () => {
  it("the pack holds only split keys, the same in both languages", () => {
    expect(Object.keys(splitEn)).toEqual(["split"]);
    expect(Object.keys(splitZhTW)).toEqual(["split"]);
    expect(flattenKeys(splitZhTW).sort()).toEqual(flattenKeys(splitEn).sort());
  });

  it("main JSON keeps only the region label the entry shell reads, and none of the pack's keys", () => {
    expect(Object.keys(mainEn.split ?? {})).toEqual(["firstLabel"]);
    expect(Object.keys(mainZhTW.split ?? {})).toEqual(["firstLabel"]);
    for (const key of Object.keys(splitEn.split)) expect(mainEn.split?.[key]).toBeUndefined();
    expect(mainEn.splitPane).toBeUndefined();
    expect(mainZhTW.splitPane).toBeUndefined();
  });
});

describe("split copy literals", () => {
  it("resolves in both locales once the pack is registered", () => {
    const en = i18n.getFixedT("en");
    const zh = i18n.getFixedT("zh-TW");
    expect(en("split.close")).toBe("Close this note");
    expect(zh("split.close")).toBe("關閉這一篇");
    expect(en("split.firstLabel")).toBe("First note");
    expect(zh("split.firstLabel")).toBe("第一篇筆記");
    expect(en("split.secondLabel")).toBe("Second note");
    expect(zh("split.secondLabel")).toBe("第二篇筆記");
    expect(en("split.swap")).toBe("Swap");
    expect(zh("split.swap")).toBe("對調");
    expect(en("split.resize")).toBe("Resize the two notes");
    expect(zh("split.resize")).toBe("調整兩篇的大小");
  });
});

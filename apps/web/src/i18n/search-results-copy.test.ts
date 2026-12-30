import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSearchQuery } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/search-results-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import packEn from "./search-results.en.json";
import packZhTW from "./search-results.zh-TW.json";
import helpEn from "./search-help.en.json";
import helpZhTW from "./search-help.zh-TW.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
}

const lookup = (obj: unknown, key: string): unknown => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], obj);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("search syntax lazy bundle", () => {
  it("has the same keys in both locales, none empty, and is not in the main files", () => {
    const keys = flattenKeys(helpEn).sort();
    expect(flattenKeys(helpZhTW).sort()).toEqual(keys);
    for (const pack of [helpEn, helpZhTW]) for (const key of keys) expect((lookup(pack, key) as string).trim(), key).not.toBe("");
    for (const raw of [enRaw, zhTWRaw]) expect((JSON.parse(raw) as { searchHelp?: unknown }).searchHelp).toBeUndefined();
  });

  it("every example is a search the parser takes", () => {
    for (const pack of [helpEn, helpZhTW]) {
      const examples = Object.values(pack.searchHelp).flatMap((row) => (typeof row === "string" ? [] : [row.example]));
      expect(examples).toHaveLength(8);
      for (const example of examples) expect(parseSearchQuery(example).ok, example).toBe(true);
    }
  });
});

describe("search results lazy bundle", () => {
  it("has the same keys and placeholders in both locales, none empty", () => {
    const keys = flattenKeys(packEn).sort();
    expect(flattenKeys(packZhTW).sort()).toEqual(keys);
    for (const key of keys) {
      expect((lookup(packEn, key) as string).trim(), key).not.toBe("");
      expect((lookup(packZhTW, key) as string).trim(), key).not.toBe("");
      expect(placeholders(lookup(packZhTW, key) as string), key).toEqual(placeholders(lookup(packEn, key) as string));
    }
  });

  it("is not in the main files", () => {
    for (const raw of [enRaw, zhTWRaw]) expect((JSON.parse(raw) as { searchResults?: unknown }).searchResults).toBeUndefined();
  });

  it("resolves after registration with the agreed wording", () => {
    const en = (key: string, options: Record<string, unknown> = {}) => i18n.t(`searchResults.${key}`, { lng: "en", ...options });
    const zh = (key: string, options: Record<string, unknown> = {}) => i18n.t(`searchResults.${key}`, { lng: "zh-TW", ...options });
    expect(["note", "attachment", "library"].map((k) => zh(`kind.${k}`))).toEqual(["筆記內文", "筆記附件", "參考資料"]);
    expect(["note", "attachment", "library"].map((k) => en(`kind.${k}`))).toEqual(["Note text", "Attachments", "References"]);
    expect(zh("partial")).toBe("內容沒有搜完，請用更長的詞，或在詞前加 +。");
    expect(zh("moreNotes", { count: 70 })).toBe("還有 70 篇筆記");
    expect(en("moreFiles", { count: 1 })).toBe("1 more file");
    expect(en("morePlaces", { count: 2 })).toBe("2 more places");
  });

  it("is imported only by the module that lazy code takes it from", () => {
    const root = join(process.cwd(), "src");
    const importers = sourceFiles(root)
      .filter((path) => readFileSync(path, "utf8").includes("search-results-strings"))
      .map((path) => relative(root, path).split(sep).join("/"));
    expect(importers).toEqual(["lib/search-problem-text.ts"]);
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/search-results-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import packEn from "./search-results.en.json";
import packZhTW from "./search-results.zh-TW.json";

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
    const en = (key: string, options: Record<string, unknown> = {}) => i18n.t(key, { lng: "en", ...options });
    const zh = (key: string, options: Record<string, unknown> = {}) => i18n.t(key, { lng: "zh-TW", ...options });
    expect(en("searchResults.attachmentPage", { name: "a.pdf", number: 2 })).toBe("In attachment “a.pdf”, page 2");
    expect(en("searchResults.attachmentSlide", { name: "a.pptx", number: 3 })).toBe("In attachment “a.pptx”, slide 3");
    expect(en("searchResults.attachmentSheet", { name: "a.xlsx", label: "Budget" })).toBe("In attachment “a.xlsx”, sheet “Budget”");
    expect(en("searchResults.attachmentSheetNumber", { name: "a.xlsx", number: 1 })).toBe("In attachment “a.xlsx”, sheet 1");
    expect(en("searchResults.attachmentSection", { name: "a.docx", number: 4 })).toBe("In attachment “a.docx”, section 4");
    expect(en("searchResults.machineRecognized")).toBe("Machine-recognised");
    expect(en("searchResults.reference", { name: "b.txt" })).toBe("Referenced file “b.txt”");
    expect(zh("searchResults.attachmentPage", { name: "a.pdf", number: 2 })).toBe("在附件「a.pdf」第 2 頁");
    expect(zh("searchResults.attachmentSlide", { name: "a.pptx", number: 3 })).toBe("在附件「a.pptx」第 3 張投影片");
    expect(zh("searchResults.attachmentSheet", { name: "a.xlsx", label: "Budget" })).toBe("在附件「a.xlsx」工作表「Budget」");
    expect(zh("searchResults.attachmentSheetNumber", { name: "a.xlsx", number: 1 })).toBe("在附件「a.xlsx」第 1 個工作表");
    expect(zh("searchResults.attachmentSection", { name: "a.docx", number: 4 })).toBe("在附件「a.docx」第 4 段");
    expect(zh("searchResults.machineRecognized")).toBe("機器辨識");
    expect(zh("searchResults.reference", { name: "b.txt" })).toBe("參考資料「b.txt」");
  });

  it("is imported only by the body search results", () => {
    const root = join(process.cwd(), "src");
    const importers = sourceFiles(root)
      .filter((path) => readFileSync(path, "utf8").includes("search-results-strings"))
      .map((path) => relative(root, path).split(sep).join("/"));
    expect(importers).toEqual(["components/sidebar/BodySearchResults.tsx"]);
  });
});

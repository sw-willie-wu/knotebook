import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/file-text-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import packEn from "./file-text.en.json";
import packZhTW from "./file-text.zh-TW.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

const placeholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
const lookup = (obj: unknown, key: string) => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], obj) as string;

describe("file text string pack", () => {
  it("has the same keys and placeholders in both languages, none empty", () => {
    const keys = flattenKeys(packEn).sort();
    expect(flattenKeys(packZhTW).sort()).toEqual(keys);
    for (const key of keys) {
      expect(lookup(packEn, key).trim(), key).not.toBe("");
      expect(lookup(packZhTW, key).trim(), key).not.toBe("");
      expect(placeholders(lookup(packZhTW, key)), key).toEqual(placeholders(lookup(packEn, key)));
    }
  });

  it("is not in the main files", () => {
    for (const raw of [enRaw, zhTWRaw]) expect((JSON.parse(raw) as { fileText?: unknown }).fileText).toBeUndefined();
  });

  it("resolves in both languages once registered", () => {
    expect(i18n.t("fileText.pending", { lng: "en" })).toBe("Reading the text in this file. You can search it once this is done.");
    expect(i18n.t("fileText.pending", { lng: "zh-TW" })).toBe("正在讀取內文，完成後可以搜尋。");
  });

  it("the reasons are read in one place, and every file that reads a key imports the pack", () => {
    const sources = readdirSync(`${process.cwd()}/src`, { recursive: true, encoding: "utf8" })
      .map((path) => path.replace(/\\/g, "/"))
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
      .map((path) => ({ path, code: readFileSync(`${process.cwd()}/src/${path}`, "utf8") }));
    const readers = (key: RegExp) => sources.filter(({ code }) => key.test(code));
    expect(readers(/fileText\.(failed|partial)/).map(({ path }) => path)).toEqual(["components/file-text/file-text-copy.ts"]);
    const users = readers(/["'`]fileText\./);
    expect(users.map(({ path }) => path).sort()).toEqual([
      "components/file-preview/FilePreviewDialog.tsx",
      "components/file-text/FileTextWatch.tsx",
      "components/file-text/file-text-copy.ts",
      "settings/SpaceLibrarySection.tsx",
    ]);
    for (const { path, code } of users) expect(code, path).toMatch(/^import "@\/i18n\/file-text-strings";/m);
  });
});

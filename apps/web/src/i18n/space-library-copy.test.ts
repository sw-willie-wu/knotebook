import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/space-library-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import libEn from "./space-library.en.json";
import libZhTW from "./space-library.zh-TW.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

// Chinese has one plural form, so English `_one` keys have no counterpart.
const withoutOne = (keys: string[]) => keys.filter((k) => !k.endsWith("_one"));

describe("space library lazy bundle", () => {
  it("has the same key set in both locales", () => {
    expect(flattenKeys(libZhTW).sort()).toEqual(withoutOne(flattenKeys(libEn)).sort());
  });

  it("keeps only the two navigation labels in the main files", () => {
    for (const raw of [enRaw, zhTWRaw]) {
      const main = JSON.parse(raw) as Record<string, unknown>;
      expect(Object.keys(main)).not.toContain("spaceLibrary");
      expect(flattenKeys(main).filter((k) => k.endsWith(".nav.references")).sort()).toEqual(["groups.nav.references", "settings.nav.references"]);
    }
  });

  it("resolves after registration", () => {
    expect(i18n.t("spaceLibrary.tabs.files", { lng: "en" })).toBe("Files");
    expect(i18n.t("spaceLibrary.item.trashBadge", { lng: "zh-TW" })).toBe("垃圾桶");
    expect(i18n.t("settings.nav.references", { lng: "zh-TW" })).toBe("參考資料");
    expect(i18n.t("spaceLibrary.item.hidden", { lng: "en", count: 1 })).toBe("1 more note you can't access");
    expect(i18n.t("spaceLibrary.item.hidden", { lng: "zh-TW", count: 3 })).toBe("另有 3 篇無法存取");
  });

  it("is imported by the page that renders it", () => {
    expect(readFileSync(`${process.cwd()}/src/settings/SpaceLibrarySection.tsx`, "utf8")).toMatch(/import\s+["']@\/i18n\/space-library-strings["']/);
  });
});

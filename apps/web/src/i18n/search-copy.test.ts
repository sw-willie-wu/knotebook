import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import zhTW from "./zh-TW.json";
import en from "./en.json";

/**
 * #93 sidebar content-search copy (zh-TW literals). Changing these strings changes product copy: confirm with the maintainer first.
 */
const SPEC_COPY: Record<string, string> = {
  "sidebar.titleMatches_one": "標題符合 · {{count}} 篇",
  "sidebar.titleMatches_other": "標題符合 · {{count}} 篇",
  "sidebar.resultsRegion": "搜尋結果",
  "sidebar.bodySearchTooShort": "再多打一個字就會搜尋筆記內文、筆記附件與參考資料。",
  "sidebar.noMatch": "沒有符合搜尋的筆記。",
};

function get(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

describe("sidebar search copy = string table (zh-TW)", () => {
  for (const [key, text] of Object.entries(SPEC_COPY)) {
    it(key, () => expect(get(zhTW, key)).toBe(text));
  }

  it("titleMatches plural (count=3)", () => {
    expect(i18n.t("sidebar.titleMatches", { count: 3, lng: "zh-TW" })).toBe("標題符合 · 3 篇");
    expect(i18n.t("sidebar.titleMatches", { count: 1, lng: "en" })).toBe("1 title match");
    expect(i18n.t("sidebar.titleMatches", { count: 3, lng: "en" })).toBe("3 title matches");
  });
});

describe("en has the same keys", () => {
  for (const key of Object.keys(SPEC_COPY)) {
    it(key, () => expect(typeof get(en, key)).toBe("string"));
  }
  it("the whole 'show N more / collapse' set is removed", () => {
    for (const key of ["sidebar.moreSnippets_one", "sidebar.moreSnippets_other", "sidebar.lessSnippets"]) {
      expect(get(en, key)).toBeUndefined();
      expect(get(zhTW, key)).toBeUndefined();
    }
  });
});

describe("old searchResults removed (renamed to 'title matches')", () => {
  for (const key of ["sidebar.searchResults_one", "sidebar.searchResults_other", "sidebar.bodyMatchesHeading", "sidebar.bodyMatchesCount_one", "sidebar.bodyMatchesCount_other"]) {
    it(key, () => {
      expect(get(en, key)).toBeUndefined();
      expect(get(zhTW, key)).toBeUndefined();
    });
  }
});

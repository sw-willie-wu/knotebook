import { describe, expect, it } from "vitest";
import { LINK_TITLE_MAX, LINK_URL_MAX, MAX_NOTE_REFERENCES, MAX_SPACE_LINKS } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/references-strings";
import "@/i18n/space-library-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import referencesEn from "./references.en.json";
import referencesZhTW from "./references.zh-TW.json";
import libraryEn from "./space-library.en.json";
import libraryZhTW from "./space-library.zh-TW.json";

// The references panel's strings live in a lazy bundle; only `note.menu.references` (⋮ item and bubble name) is in the main files.

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
}

const lookup = (obj: unknown, key: string): unknown => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], obj);

describe("references lazy bundle", () => {
  it("has the same keys and placeholders in both locales", () => {
    const keys = flattenKeys(referencesEn).sort();
    expect(flattenKeys(referencesZhTW).sort()).toEqual(keys);
    for (const key of keys) expect(placeholders(lookup(referencesZhTW, key) as string), key).toEqual(placeholders(lookup(referencesEn, key) as string));
  });

  it("does not overlap the main files, which keep only the menu label", () => {
    for (const raw of [enRaw, zhTWRaw]) {
      const main = JSON.parse(raw) as { references?: unknown; note: { menu: Record<string, string> } };
      expect(main.references).toBeUndefined();
      expect(typeof main.note.menu.references).toBe("string");
    }
  });

  it("resolves after registration, with the specified zh-TW wording", () => {
    expect(i18n.t("references.title", { lng: "zh-TW" })).toBe("參考資料");
    expect(i18n.t("note.menu.references", { lng: "zh-TW" })).toBe("參考資料");
    expect(i18n.t("references.removeOnlyHint", { lng: "zh-TW" })).toBe("移除只拿掉這篇的參考，不會刪除空間裡的筆記、檔案和連結。");
    expect(i18n.t("references.changeLog", { lng: "zh-TW" })).toBe("變更紀錄");
    expect(i18n.t("references.title", { lng: "en" })).toBe("References");
    expect(i18n.t("note.menu.references", { lng: "en" })).toBe("References");
  });
});

describe("limits in the reference and library copy", () => {
  const cases: Array<[string, string, number]> = [
    ["errors.reference_limit_reached", "maxNoteReferences", MAX_NOTE_REFERENCES],
    ["errors.cannot_restore", "maxNoteReferences", MAX_NOTE_REFERENCES],
    ["errors.link_limit_reached", "maxSpaceLinks", MAX_SPACE_LINKS],
    ["errors.invalid_url", "linkUrlMax", LINK_URL_MAX],
    ["errors.invalid_title", "linkTitleMax", LINK_TITLE_MAX],
    ["references.addLinkForm.tooLong", "linkUrlMax", LINK_URL_MAX],
    ["references.addLinkForm.titleInvalid", "linkTitleMax", LINK_TITLE_MAX],
    ["spaceLibrary.links.tooLong", "linkUrlMax", LINK_URL_MAX],
    ["spaceLibrary.links.titleInvalid", "linkTitleMax", LINK_TITLE_MAX],
  ];
  const bundles = {
    en: [JSON.parse(enRaw), referencesEn, libraryEn],
    "zh-TW": [JSON.parse(zhTWRaw), referencesZhTW, libraryZhTW],
  };

  it.each(cases)("%s writes no number of its own and shows {{%s}} from the shared constant", (key, variable, value) => {
    for (const [lng, sources] of Object.entries(bundles)) {
      const raw = sources.map((b) => lookup(b, key)).find((v) => typeof v === "string") as string;
      expect(raw, `${lng} ${key}`).toContain(`{{${variable}}}`);
      expect(raw, `${lng} ${key}`).not.toMatch(/\d/);
      expect(i18n.t(key, { lng }), `${lng} ${key}`).toContain(value.toLocaleString("en-US"));
    }
  });
});

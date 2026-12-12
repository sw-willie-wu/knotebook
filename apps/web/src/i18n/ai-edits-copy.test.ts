import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/ai-edits-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import aiEditsEn from "./ai-edits.en.json";
import aiEditsZhTW from "./ai-edits.zh-TW.json";
import referencesEn from "./references.en.json";
import referencesZhTW from "./references.zh-TW.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
}

const lookup = (obj: unknown, key: string): string => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], obj) as string;
const leafNames = (value: unknown): Set<string> => new Set(flattenKeys(value).map((k) => k.split(".").pop()!));

describe("AI edits string pack", () => {
  it("has the same keys and placeholders in both locales", () => {
    const keys = flattenKeys(aiEditsEn).sort();
    expect(flattenKeys(aiEditsZhTW).sort()).toEqual(keys);
    for (const key of keys) expect(placeholders(lookup(aiEditsZhTW, key)), key).toEqual(placeholders(lookup(aiEditsEn, key)));
  });

  it("does not overlap the main files, which keep only the menu label", () => {
    for (const raw of [enRaw, zhTWRaw]) {
      const main = JSON.parse(raw) as { aiEdits?: unknown; note: { menu: Record<string, string> } };
      expect(main.aiEdits).toBeUndefined();
      expect(typeof main.note.menu.aiEdits).toBe("string");
    }
  });

  it("names the target labels differently from the references pack, whose marker is a key name", () => {
    const references = leafNames(referencesEn.references);
    expect([...leafNames(aiEditsEn.aiEdits.target)].filter((k) => references.has(k))).toEqual([]);
  });

  it("words targets as the references panel does", () => {
    for (const [pack, refs] of [
      [aiEditsEn, referencesEn],
      [aiEditsZhTW, referencesZhTW],
    ] as const) {
      expect(pack.aiEdits.target.hiddenNote).toBe(refs.references.inaccessibleNote);
      expect(pack.aiEdits.target.hiddenFile).toBe(refs.references.inaccessibleFile);
      expect(pack.aiEdits.target.hiddenLink).toBe(refs.references.inaccessibleLink);
      expect(pack.aiEdits.target.deleted).toBe(refs.references.log.deletedItem);
    }
  });

  it("resolves after registration, with the specified zh-TW wording", () => {
    expect(i18n.t("aiEdits.title", { lng: "zh-TW" })).toBe("這篇筆記的 AI 修改");
    expect(i18n.t("aiEdits.referenceGone", { lng: "zh-TW" })).toBe("參考已被移除");
    expect(i18n.t("aiEdits.cannotRestore", { lng: "zh-TW" })).toBe("無法加回（已刪除、在垃圾桶或其他空間、沒有權限、已參考或已達上限）");
    expect(i18n.t("aiEdits.retentionNote", { lng: "zh-TW", count: 100, referenceCount: 500 })).toBe("內容修改保留最近 100 筆，參考資料變更保留最近 500 筆");
    expect(i18n.t("aiEdits.target.deleted", { lng: "zh-TW" })).toBe("已刪除的項目");
    expect(i18n.t("aiEdits.title", { lng: "en" })).toBe("AI edits on this note");
    expect(i18n.t("note.menu.aiEdits", { lng: "zh-TW" })).toBe("AI 修改紀錄");
  });
});

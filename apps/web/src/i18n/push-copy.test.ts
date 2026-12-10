import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/notifications-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import notificationsEn from "./notifications.en.json";
import notificationsZhTW from "./notifications.zh-TW.json";
import pushEn from "./push.en.json";
import pushZhTW from "./push.zh-TW.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
}

const lookup = (obj: unknown, key: string): string => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], obj) as string;

describe("push lazy bundle", () => {
  it("has the same keys and placeholders in both locales", () => {
    const keys = flattenKeys(pushEn).sort();
    expect(flattenKeys(pushZhTW).sort()).toEqual(keys);
    for (const key of keys) expect(placeholders(lookup(pushZhTW, key)), key).toEqual(placeholders(lookup(pushEn, key)));
  });

  it("does not overlap the main files", () => {
    for (const raw of [enRaw, zhTWRaw]) expect((JSON.parse(raw) as { push?: unknown }).push).toBeUndefined();
  });

  it("keeps the service worker's words equal to the app's", () => {
    for (const [push, main, notifications, separator] of [
      [pushEn, JSON.parse(enRaw), notificationsEn, ": "],
      [pushZhTW, JSON.parse(zhTWRaw), notificationsZhTW, "："],
    ] as const) {
      expect(push.push.sw.untitled).toBe((main as { note: { titlePlaceholder: string } }).note.titlePlaceholder);
      const added = notifications.notifications.uploadAdded;
      expect(added.startsWith(separator)).toBe(true);
      expect(push.push.sw.uploadBody).toBe(added.slice(separator.length));
    }
  });

  it("registers the bundle and resolves a key in Taiwan usage for zh-TW", async () => {
    await import("./push-strings");
    expect(i18n.t("push.prompt.enable", { lng: "en" })).toBe("Turn on");
    expect(i18n.t("push.prompt.enable", { lng: "zh-TW" })).toBe("開啟");
    expect(i18n.t("push.sw.summary", { lng: "zh-TW", count: 2 })).toBe("2 則新通知");
  });
});

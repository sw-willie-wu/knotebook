import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/authorize-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import authorizeEn from "./authorize.en.json";
import authorizeZhTW from "./authorize.zh-TW.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
}

const lookup = (obj: unknown, key: string): unknown => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], obj);

describe("authorize lazy bundle", () => {
  it("has the same keys and placeholders in both locales, under authorize only", () => {
    expect(Object.keys(authorizeEn)).toEqual(["authorize"]);
    const keys = flattenKeys(authorizeEn).sort();
    expect(flattenKeys(authorizeZhTW).sort()).toEqual(keys);
    for (const key of keys) expect(placeholders(lookup(authorizeZhTW, key) as string), key).toEqual(placeholders(lookup(authorizeEn, key) as string));
  });

  it("is absent from the main files", () => {
    for (const raw of [enRaw, zhTWRaw]) expect((JSON.parse(raw) as { authorize?: unknown }).authorize).toBeUndefined();
  });

  it("resolves after registration", () => {
    expect(i18n.t("authorize.allow", { lng: "en" })).toBe(lookup(authorizeEn, "authorize.allow"));
    expect(i18n.t("authorize.allow", { lng: "zh-TW" })).toBe(lookup(authorizeZhTW, "authorize.allow"));
  });

  it("is imported by every module that renders an authorize key", () => {
    for (const path of ["src/pages/AuthorizePage.tsx", "src/settings/McpConnectGuide.tsx", "src/settings/ScopeChecksField.tsx"]) {
      const src = readFileSync(join(process.cwd(), path), "utf8");
      expect(src, path).toMatch(/\bt\(\s*["'`]authorize\./);
      expect(src, path).toMatch(/import\s+["']@\/i18n\/authorize-strings["']/);
    }
  });
});

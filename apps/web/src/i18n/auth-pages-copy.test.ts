import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/auth-pages-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import pagesEn from "./auth-pages.en.json";
import pagesZhTW from "./auth-pages.zh-TW.json";

const TOP_LEVEL = ["register", "resetPassword", "linkAccount"];

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function placeholders(s: string): string[] {
  return [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
}

const lookup = (obj: unknown, key: string): unknown => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], obj);

describe("auth pages lazy bundle", () => {
  it("has the same keys and placeholders in both locales, under register, resetPassword and linkAccount only", () => {
    expect(Object.keys(pagesEn).sort()).toEqual([...TOP_LEVEL].sort());
    const keys = flattenKeys(pagesEn).sort();
    expect(flattenKeys(pagesZhTW).sort()).toEqual(keys);
    for (const key of keys) expect(placeholders(lookup(pagesZhTW, key) as string), key).toEqual(placeholders(lookup(pagesEn, key) as string));
  });

  it("is absent from the main files", () => {
    for (const raw of [enRaw, zhTWRaw]) {
      const main = JSON.parse(raw) as Record<string, unknown>;
      for (const key of TOP_LEVEL) expect(main[key], key).toBeUndefined();
    }
  });

  it("resolves after registration", () => {
    for (const key of ["register.title", "resetPassword.title", "linkAccount.title"]) {
      expect(i18n.t(key, { lng: "en" })).toBe(lookup(pagesEn, key));
      expect(i18n.t(key, { lng: "zh-TW" })).toBe(lookup(pagesZhTW, key));
    }
  });

  it("is imported by every page that renders one of its keys", () => {
    for (const path of ["src/pages/RegisterPage.tsx", "src/pages/ResetPasswordPage.tsx", "src/pages/LinkAccountPage.tsx"]) {
      const src = readFileSync(join(process.cwd(), path), "utf8");
      expect(src, path).toMatch(/\bt\(\s*["'`](register|resetPassword|linkAccount)\./);
      expect(src, path).toMatch(/import\s+["']@\/i18n\/auth-pages-strings["']/);
    }
  });
});

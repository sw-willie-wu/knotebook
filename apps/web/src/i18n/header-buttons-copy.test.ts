import { describe, expect, it } from "vitest";
import { NOTE_HEADER_BUTTONS } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/header-buttons-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import en from "./header-buttons.en.json";
import zhTW from "./header-buttons.zh-TW.json";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

describe("header buttons strings", () => {
  it("hold only their own key, the same in both languages, and stay out of the main JSON", () => {
    expect(Object.keys(en)).toEqual(["headerButtons"]);
    expect(flattenKeys(zhTW).sort()).toEqual(flattenKeys(en).sort());
    for (const raw of [enRaw, zhTWRaw]) expect(JSON.parse(raw)).not.toHaveProperty("headerButtons");
  });

  it("every button has a name", () => {
    expect(Object.keys(en.headerButtons.names).sort()).toEqual([...NOTE_HEADER_BUTTONS].sort());
  });

  it("the navigation and menu labels are in the main JSON", () => {
    expect(i18n.getFixedT("en")("settings.nav.headerButtons")).toBe("Header buttons");
    expect(i18n.getFixedT("zh-TW")("settings.nav.headerButtons")).toBe("頁首按鈕");
    expect(i18n.getFixedT("en")("note.menu.customizeButtons")).toBe("Customize buttons…");
    expect(i18n.getFixedT("zh-TW")("note.menu.customizeButtons")).toBe("自訂按鈕…");
  });
});

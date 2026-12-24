import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/frame-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import frameEn from "./frame.en.json";
import frameZhTW from "./frame.zh-TW.json";

// The main-JSON parity test (`index.test.ts`) does not cover the lazy frame pack, so placement, parity and literals are pinned here.

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

describe("frame bundle placement", () => {
  it("note.frame lives only in the frame pack", () => {
    expect(Object.keys(frameEn)).toEqual(["note"]);
    expect(Object.keys((frameEn as { note: object }).note)).toEqual(["frame"]);
    expect(Object.keys(frameZhTW)).toEqual(["note"]);
    expect(Object.keys((frameZhTW as { note: object }).note)).toEqual(["frame"]);
  });

  it("en and zh-TW have the same keys", () => {
    expect(flattenKeys(frameZhTW).sort()).toEqual(flattenKeys(frameEn).sort());
  });

  it("main en.json has no note.frame", () => {
    expect((JSON.parse(enRaw) as { note: Record<string, unknown> }).note.frame).toBeUndefined();
    expect((JSON.parse(zhTWRaw) as { note: Record<string, unknown> }).note.frame).toBeUndefined();
  });
});

describe("frame copy literals", () => {
  it("resolves in both locales once the pack is registered", () => {
    const en = i18n.getFixedT("en");
    const zh = i18n.getFixedT("zh-TW");
    expect(en("note.frame.frameTitleNoRun")).toBe("HTML frame — scripts don't run here");
    expect(zh("note.frame.frameTitleNoRun")).toBe("HTML 區塊（程式在這裡不會執行）");
    expect(en("note.frame.scriptsOff")).toBe("Scripts off");
    expect(zh("note.frame.scriptsOff")).toBe("不執行程式");
    expect(en("note.frame.scriptsOffHint")).toBe("Scripts in this frame don't run here.");
    expect(zh("note.frame.slashTitle")).toBe("HTML 區塊");
    expect(en("note.frame.tooLargeEdit", { limit: "128 KB", size: "130 KB" })).toBe("Over the 128 KB limit (130 KB). Shorten it to save.");
    expect(zh("note.frame.tooLargeEdit", { limit: "128 KB", size: "130 KB" })).toBe("超過 128 KB 的上限（目前 130 KB），縮短後才能儲存。");
  });
});

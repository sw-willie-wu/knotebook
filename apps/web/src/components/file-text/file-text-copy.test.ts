import { afterEach, describe, expect, it } from "vitest";
import type { FileTextStateDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { canRetryFileText, fileTextSentence } from "./file-text-copy";

const partial = { state: "partial", readPages: 300, pageCount: 812, unrecognizedPages: 3 } as const;

const CASES: Array<[FileTextStateDto, string]> = [
  [{ state: "pending" }, "Reading the text in this file. You can search it once this is done."],
  [{ state: "failed", reason: "too_large", limitBytes: 16 * 1024 * 1024 }, "This file is larger than 16 MB, the most this site reads text from, so you can't search its text. The file itself is fine."],
  [
    { state: "failed", reason: "too_large_before" },
    "This file was too large for the site to read when it was checked, so you can't search its text. You can try to have it read again. The file itself is fine.",
  ],
  [{ state: "failed", reason: "encrypted" }, "This file is protected by a password, so its text can't be read or searched."],
  [{ state: "failed", reason: "timeout" }, "Reading the text in this file took too long and was stopped, so you can't search it."],
  [{ state: "failed", reason: "too_complex" }, "This file is too large or complex inside for this site to read, so you can't search its text."],
  [{ state: "failed", reason: "unreadable" }, "The text in this file couldn't be read, so you can't search it. The file may be damaged or in a form this site can't read."],
  [
    { state: "failed", reason: "no_text" },
    "No text was found in this file, for example because its pages are scans that weren't recognised, so there is nothing to search.",
  ],
  [{ state: "failed", reason: "other" }, "Something went wrong while reading the text in this file, so you can't search it."],
  [{ ...partial, reason: "pages" }, "This file has too many pages: only the first 300 of 812 can be searched."],
  [{ ...partial, reason: "pages", pageCount: null }, "This file has too many pages: only the first 300 can be searched."],
  [{ ...partial, reason: "length" }, "This file has too much text: only part of it can be searched."],
  [{ ...partial, reason: "time" }, "Reading the text in this file took too long: only the part read in time can be searched."],
  [{ ...partial, reason: "stopped" }, "This file couldn't be read in full: only 300 of 812 pages were read, and the rest can't be searched."],
  [{ ...partial, reason: "unrecognized" }, "3 pages in this file couldn't be recognised, so you can't search them."],
  [{ ...partial, reason: "unrecognized", unrecognizedPages: 1 }, "1 page in this file couldn't be recognised, so you can't search it."],
];

afterEach(() => i18n.changeLanguage("en"));

describe("fileTextSentence", () => {
  it.each(CASES)("%j", async (state, sentence) => {
    await i18n.changeLanguage("en");
    expect(fileTextSentence(i18n.t, state)).toBe(sentence);
  });

  it("every state has its own sentence in Traditional Chinese, without a raw code, key or placeholder", async () => {
    await i18n.changeLanguage("zh-TW");
    const sentences = CASES.map(([state]) => fileTextSentence(i18n.t, state)!);
    expect(new Set(sentences).size).toBe(CASES.length);
    for (const sentence of sentences) {
      expect(sentence).toMatch(/[\u4e00-\u9fff]/);
      expect(sentence).not.toMatch(/\{\{|fileText|_/);
    }
  });

  it("Traditional Chinese: a file whose reading was stopped names the pages read and the total", async () => {
    await i18n.changeLanguage("zh-TW");
    expect(fileTextSentence(i18n.t, { ...partial, reason: "stopped" })).toBe("這個檔案沒辦法全部讀完，812 頁中只讀了 300 頁，其餘的頁搜尋不到。");
  });

  it("Traditional Chinese: a file that was too large before, and one that failed for another reason", async () => {
    await i18n.changeLanguage("zh-TW");
    expect(fileTextSentence(i18n.t, { state: "failed", reason: "too_large_before" })).toBe(
      "檢查時站台無法讀取這麼大的檔案，所以搜尋不到裡面的文字。可以試著重新讀取。檔案本身沒有問題。",
    );
    expect(fileTextSentence(i18n.t, { state: "failed", reason: "other" })).toBe("讀取內文時發生錯誤，所以搜尋不到裡面的文字。");
  });

  it("names the limit the site has now", () => {
    const at = (mib: number) => fileTextSentence(i18n.t, { state: "failed", reason: "too_large", limitBytes: mib * 1024 * 1024 });
    expect(at(1)).toContain("1 MB");
    expect(at(64)).toContain("64 MB");
  });

  it("says nothing for a file that was read", () => {
    expect(fileTextSentence(i18n.t, { state: "done" })).toBeNull();
  });
});

describe("canRetryFileText", () => {
  it.each(CASES.map(([state]) => state))("%j", (state) => {
    expect(canRetryFileText(state)).toBe(state.state === "partial" || (state.state === "failed" && state.reason !== "too_large"));
  });

  it("not for a file that was read, or that has no state", () => {
    expect(canRetryFileText({ state: "done" })).toBe(false);
    expect(canRetryFileText(undefined)).toBe(false);
  });
});

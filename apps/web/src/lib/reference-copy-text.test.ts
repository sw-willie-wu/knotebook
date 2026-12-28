import { describe, expect, it } from "vitest";
import type { ReferenceCopiesDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { referenceCopyDone, referenceItemsText } from "./reference-copy-text";

const en = i18n.getFixedT("en");
const zh = i18n.getFixedT("zh-TW");
const MB = 1024 * 1024;

const copies = (files: string[], linkItemIds: string[] = []): ReferenceCopiesDto => ({
  files: files.map((id) => ({ fromItemId: `from-${id}`, toItemId: id })),
  linkItemIds,
  left: 0,
});

describe("referenceItemsText", () => {
  it.each([
    [{ files: 1, links: 0, fileBytes: 24 * MB }, "1 file (24 MB)", "1 個檔案（24 MB）"],
    [{ files: 3, links: 0, fileBytes: 24 * MB }, "3 files (24 MB)", "3 個檔案（24 MB）"],
    [{ files: 0, links: 1, fileBytes: 0 }, "1 link", "1 個連結"],
    [{ files: 0, links: 2, fileBytes: 0 }, "2 links", "2 個連結"],
    [{ files: 3, links: 2, fileBytes: 24 * MB }, "3 files (24 MB) and 2 links", "3 個檔案（24 MB）和 2 個連結"],
    [{ files: 3, links: 2, fileBytes: null }, "3 files and 2 links", "3 個檔案和 2 個連結"],
  ])("%j", (counts, enText, zhText) => {
    expect(referenceItemsText(en, counts)).toBe(enText);
    expect(referenceItemsText(zh, counts)).toBe(zhText);
  });

  it("nothing: null", () => {
    expect(referenceItemsText(en, { files: 0, links: 0, fileBytes: 0 })).toBeNull();
  });
});

describe("referenceCopyDone", () => {
  it("group and personal, without a size", () => {
    expect(referenceCopyDone(en, "group", [copies(["a"], ["l"])])).toBe("Copied 1 file and 1 link into the group's library.");
    expect(referenceCopyDone(en, "personal", [copies(["a", "b"])])).toBe("Copied 2 files into your library.");
    expect(referenceCopyDone(zh, "group", [copies(["a"], ["l"])])).toBe("已把 1 個檔案和 1 個連結複製到群組的空間資料庫。");
    expect(referenceCopyDone(zh, "personal", [copies([], ["l"])])).toBe("已把 1 個連結複製到你的空間資料庫。");
  });

  it("adds up replies and counts a file or link they share once", () => {
    expect(referenceCopyDone(en, "group", [copies(["a", "b"], ["l"]), copies(["b"], ["l", "m"])])).toBe(
      "Copied 2 files and 2 links into the group's library.",
    );
  });

  it("nothing copied: undefined", () => {
    expect(referenceCopyDone(en, "group", [])).toBeUndefined();
    expect(referenceCopyDone(en, "group", [{ files: [], linkItemIds: [], left: 2 }])).toBeUndefined();
  });
});

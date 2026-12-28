import { describe, expect, it } from "vitest";
import { mayResume, resumePageOf, type CutRow } from "../../src/extraction/resume.js";

/** One letter per page from page 1: `t` text layer, `o` recognised, `-` no text. */
const pages = (sources: string) => [...sources].map((c, i) => ({ kind: "page", number: i + 1, source: c === "t" ? "text_layer" : c === "o" ? "ocr" : "none" }));
const cut = (truncatedReason: string | null, pageCount: number | null = 10) => ({ truncatedReason, pageCount });

describe("resumePageOf", () => {
  it.each<[why: string, reason: string | null, stored: string, page: number | null]>([
    ["time, the pages after the last recognised one have no text yet", "time", "ooo-------", 4],
    ["time, a page with a text layer lies between", "time", "ootttt-t--", 7],
    ["time, a page that failed earlier is left", "time", "o-oo------", 5],
    ["time, stored only up to where it stopped", "time", "oooo", 5],
    ["time, no page recognised yet", "time", "tt--------", null],
    ["page limit, all stored pages read", "max_pages", "oototo", 7],
    ["page limit, the last stored page has no text", "max_pages", "ooooo-", 6],
    ["text limit, the last recognised page may be cut", "max_chars", "oooo------", 4],
    ["text limit, pages with a text layer follow", "max_chars", "ooott", 3],
    ["text limit on the first page", "max_chars", "o---------", null],
    ["stopped, after the last stored page", null, "oot", 4],
    ["stopped, the last stored pages have no text", null, "oo--", 3],
    ["stopped during recognition, all pages stored", null, "o-ooooo---", 8],
    ["read to its end, a page failed", null, "o-oooooooo", null],
    ["nothing left after the last stored page", "time", "oooooooooo", null],
  ])("%s", (_why, reason, stored, page) => {
    expect(resumePageOf(cut(reason), pages(stored))).toBe(page);
    expect(resumePageOf(cut(reason), pages(stored).reverse())).toBe(page);
  });

  it("only for a file made of pages", () => {
    expect(resumePageOf(cut("time"), [...pages("oo--"), { kind: "section", number: 1, source: "text_layer" }])).toBeNull();
  });

  it("not without a page count", () => {
    expect(resumePageOf(cut("time", null), pages("oo--"))).toBeNull();
  });
});

describe("mayResume", () => {
  const row: CutRow = { status: "partial", extractorVersion: 1, truncatedReason: "time", pageCount: 10 };
  it.each<[why: string, over: Partial<CutRow>, expected: boolean]>([
    ["time", {}, true],
    ["page limit", { truncatedReason: "max_pages" }, true],
    ["text limit", { truncatedReason: "max_chars" }, true],
    ["segment limit", { truncatedReason: "max_segments" }, false],
    ["no reason", { truncatedReason: null }, true],
    ["done", { status: "done", truncatedReason: null }, false],
    ["no page count", { pageCount: null }, false],
    ["another version", { extractorVersion: 2 }, false],
  ])("%s", (_why, over, expected) => {
    expect(mayResume({ ...row, ...over }, "application/pdf", 1)).toBe(expected);
  });

  it("only a PDF", () => {
    expect(mayResume(row, "application/vnd.openxmlformats-officedocument.presentationml.presentation", 1)).toBe(false);
  });
});

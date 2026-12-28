import { describe, expect, it } from "vitest";
import type { FileTextStateDto } from "@knotebook/shared";
import { textStateOf, type FileTextContext, type FileTextRow } from "../../src/extraction/text-state.js";

type Extraction = NonNullable<FileTextRow["extraction"]>;

const PDF = "application/pdf";
const LIMIT = 2_000_000;
const ctx: FileTextContext = { formats: [PDF, "text/plain"], extractorVersion: 3, maxBytes: LIMIT };
const neverConnected: FileTextContext = { formats: null, extractorVersion: null, maxBytes: LIMIT };

const DONE: Extraction = {
  status: "done", extractorVersion: 3, reextractRequested: false, errorCode: null, truncatedReason: null,
  chars: 500, pageCount: 12, segments: 0, emptySegments: 0,
};
const file = (row: Partial<Extraction> | null, over: Partial<Omit<FileTextRow, "extraction">> = {}): FileTextRow =>
  ({ mime: PDF, size: 1000, ...over, extraction: row === null ? null : { ...DONE, ...row } });
const partial = (over: Partial<Extraction> = {}): Partial<Extraction> => ({ status: "partial", segments: 10, emptySegments: 0, ...over });
const failed = (errorCode: string | null, over: Partial<Extraction> = {}): Partial<Extraction> => ({ status: "failed", errorCode, chars: 0, pageCount: null, ...over });

const PENDING = { state: "pending" } as const;
const NO_TEXT = { state: "failed", reason: "no_text" } as const;
const readPart = (
  reason: "pages" | "length" | "time" | "stopped" | "unrecognized",
  over: { readPages?: number; pageCount?: number | null; unrecognizedPages?: number } = {},
): FileTextStateDto => ({ state: "partial", reason, readPages: 10, pageCount: 12, unrecognizedPages: 0, ...over });

describe("textStateOf: waiting files", () => {
  const cases: Array<[string, FileTextRow]> = [
    ["no row, type in scope", file(null)],
    ["a pending row, not claimed yet", file({ status: "pending", extractorVersion: null, chars: 0 })],
    ["a pending row an earlier try left a code on", file({ status: "pending", errorCode: "sidecar_error", chars: 0 })],
    ["done, asked to be read again", file({ reextractRequested: true })],
    ["done by another extractor version", file({ extractorVersion: 2 })],
    ["failed under another extractor version", file(failed("encrypted", { extractorVersion: 4 }))],
    ["partial, asked to be read again", file(partial({ truncatedReason: "max_pages", reextractRequested: true }))],
  ];
  it.each(cases)("%s", (_name, row) => {
    expect(textStateOf(row, ctx)).toEqual(PENDING);
  });
});

describe("textStateOf: settled files", () => {
  const cases: Array<[string, FileTextRow, FileTextStateDto | undefined]> = [
    ["done with text", file({}), { state: "done" }],
    ["done, with the code of a later failed retry", file({ errorCode: "timeout" }), { state: "done" }],
    ["done without any text", file({ chars: 0 }), NO_TEXT],
    ["partial at the page limit without any text", file(partial({ truncatedReason: "max_pages", chars: 0, emptySegments: 10 })), NO_TEXT],
    ["partial at the time limit without any text", file(partial({ truncatedReason: "time", chars: 0, emptySegments: 10 })), NO_TEXT],
    ["partial at the page limit", file(partial({ truncatedReason: "max_pages", emptySegments: 2 })), readPart("pages", { unrecognizedPages: 2 })],
    ["partial at the segment limit, a file with pages", file(partial({ truncatedReason: "max_segments" })), readPart("pages")],
    ["partial at the segment limit, a file without pages", file(partial({ truncatedReason: "max_segments", pageCount: null })), readPart("length", { pageCount: null })],
    ["partial at the text limit", file(partial({ truncatedReason: "max_chars" })), readPart("length")],
    ["partial, no reason, all pages there and none empty", file(partial({ pageCount: 10 })), readPart("length", { pageCount: 10 })],
    ["partial, no reason, a file without pages", file(partial({ pageCount: null })), readPart("length", { pageCount: null })],
    ["partial, no reason, pages missing", file(partial({ segments: 40, pageCount: 60 })), readPart("stopped", { readPages: 40, pageCount: 60 })],
    ["partial, no reason, pages missing and some empty", file(partial({ segments: 40, pageCount: 60, emptySegments: 3 })), readPart("stopped", { readPages: 40, pageCount: 60, unrecognizedPages: 3 })],
    ["partial at the time limit", file(partial({ truncatedReason: "time" })), readPart("time")],
    ["partial, with the code of a later failed retry", file(partial({ truncatedReason: "time", errorCode: "encrypted" })), readPart("time")],
    ["partial, no reason, with empty pages", file(partial({ pageCount: 10, emptySegments: 1 })), readPart("unrecognized", { pageCount: 10, unrecognizedPages: 1 })],
    ["partial, no reason, with empty pages and no text", file(partial({ pageCount: 10, emptySegments: 10, chars: 0 })), readPart("unrecognized", { pageCount: 10, unrecognizedPages: 10 })],
    ["too large, one byte over the limit now", file(failed("too_large"), { size: LIMIT + 1 }), { state: "failed", reason: "too_large", limitBytes: LIMIT }],
    ["too large, exactly at the limit now", file(failed("too_large"), { size: LIMIT }), { state: "failed", reason: "too_large_before" }],
    ["encrypted", file(failed("encrypted")), { state: "failed", reason: "encrypted" }],
    ["timeout", file(failed("timeout")), { state: "failed", reason: "timeout" }],
    ["limits_exceeded", file(failed("limits_exceeded")), { state: "failed", reason: "too_complex" }],
    ["worker_killed", file(failed("worker_killed")), { state: "failed", reason: "too_complex" }],
    ["unreadable", file(failed("unreadable")), { state: "failed", reason: "unreadable" }],
    ["file_missing", file(failed("file_missing")), { state: "failed", reason: "unreadable" }],
    ["sidecar_error", file(failed("sidecar_error")), { state: "failed", reason: "other" }],
    ["failed without a code", file(failed(null)), { state: "failed", reason: "other" }],
    ["unsupported", file({ status: "unsupported", errorCode: "unsupported_type", chars: 0 }), undefined],
    ["unsupported under another extractor version", file({ status: "unsupported", extractorVersion: 2, chars: 0 }), undefined],
  ];
  it.each(cases)("%s", (_name, row, expected) => {
    expect(textStateOf(row, ctx)).toEqual(expected);
  });

  it.each(["brand_new_code", "toString", "__proto__"])("an unknown code (%s) is `other` and isn't passed on", code => {
    const state = textStateOf(file(failed(code)), ctx);
    expect(state).toEqual({ state: "failed", reason: "other" });
    expect(JSON.stringify(state)).not.toContain(code);
  });
});

describe("textStateOf: what the extractor reads", () => {
  it("a type it doesn't read has no state without a row or with a pending one, and keeps a settled result", () => {
    const image = { mime: "image/png" };
    expect(textStateOf(file(null, image), ctx)).toBeUndefined();
    expect(textStateOf(file({ status: "pending", extractorVersion: null }, image), ctx)).toBeUndefined();
    expect(textStateOf(file({ extractorVersion: 2 }, image), ctx)).toEqual({ state: "done" });
    expect(textStateOf(file(failed("encrypted", { reextractRequested: true }), image), ctx)).toEqual({ state: "failed", reason: "encrypted" });
  });

  it("text is in scope only when it is stored as UTF-8", () => {
    expect(textStateOf(file(null, { mime: "text/plain; charset=utf-8" }), ctx)).toEqual(PENDING);
    expect(textStateOf(file(null, { mime: "text/plain" }), ctx)).toBeUndefined();
  });

  it("before the first connection a file without a row has no state, and one with a row shows it", () => {
    expect(textStateOf(file(null), neverConnected)).toBeUndefined();
    expect(textStateOf(file({ status: "pending", extractorVersion: null }), neverConnected)).toEqual(PENDING);
    expect(textStateOf(file({}), neverConnected)).toEqual({ state: "done" });
    expect(textStateOf(file(failed("encrypted")), neverConnected)).toEqual({ state: "failed", reason: "encrypted" });
    expect(textStateOf(file(partial({ truncatedReason: "time" })), neverConnected)).toEqual(readPart("time"));
  });
});

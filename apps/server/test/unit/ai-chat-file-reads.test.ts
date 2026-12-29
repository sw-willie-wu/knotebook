import { describe, expect, it } from "vitest";
import { createFileReads, fileReadSum, readableFileReads, type FilePartRead, type StoredFileRead } from "../../src/ai/chat/file-reads.js";

const FILE = { source: "item" as const, id: "33333333-3333-4333-8333-333333333333", noteId: null };
const page = (id: string, from = 0, to = 10, end = true): FilePartRead => ({ id, from, to, end, noText: false });
const empty = (id: string): FilePartRead => ({ id, from: 0, to: 0, end: true, noText: true });
const reads = (read: FilePartRead[], parts = 240, cut = false) => {
  const r = createFileReads();
  for (const p of read) r.add(FILE, { parts, cut, read: [p] });
  return r.stored()[0];
};
const stored = (o: Partial<StoredFileRead>): StoredFileRead => ({ ...FILE, parts: 240, read: "", ...o });

describe("what an answer read of a file", () => {
  it("is kept as ranges, each part once, in the order of the file", () => {
    expect(reads(["p3", "p1", "p2", "p2", "p8", "p10"].map(id => page(id)))).toEqual({ ...FILE, parts: 240, read: "p1-3,p8,p10" });
  });

  it.each<[string, FilePartRead[], Partial<StoredFileRead>]>([
    ["only its beginning", [page("p1", 0, 4000, false)], { read: "", partly: "p1" }],
    ["to its end in two pages", [page("p1", 0, 4000, false), page("p1", 4000, 5000)], { read: "p1" }],
    ["to its end, the last page first", [page("p1", 4000, 5000), page("p1", 0, 4000, false)], { read: "p1" }],
    ["its end without its beginning", [page("p1", 4000, 5000)], { read: "", partly: "p1" }],
    ["with a gap", [page("p1", 0, 4000, false), page("p1", 4500, 5000)], { read: "", partly: "p1" }],
    ["in pages that overlap", [page("p1", 0, 4000, false), page("p1", 3000, 5000)], { read: "p1" }],
    ["past its end only", [page("p1", 0, 4000, false), page("p1", 9000, 9000)], { read: "", partly: "p1" }],
    ["though it is empty", [page("p1", 0, 0)], { read: "p1" }],
    ["though nothing was recognised on it", [empty("p1"), page("p2")], { read: "p2", noText: "p1" }],
  ])("a part read %s", (_name, read, expected) => {
    expect(reads(read)).toEqual({ ...FILE, parts: 240, ...expected });
  });

  it("says when the site has only the beginning of the file, and nothing of a file no page was read of", () => {
    expect(reads([page("p1")], 1, true)).toMatchObject({ cut: true });
    expect(reads([page("p1", 50, 50)])).toBeUndefined();
  });
});

describe("what several answers read of it", () => {
  it("adds up, each part once", () => {
    expect(fileReadSum([stored({ read: "p1-3" }), stored({ read: "p3-5", partly: "p9" })])).toEqual({ unit: "page", parts: 240, read: 5, partly: 1 });
  });

  it("a part read whole in one answer counts, though another only began it", () => {
    expect(fileReadSum([stored({ read: "p1" }), stored({ read: "p2", partly: "p1" })])).toEqual({ unit: "page", parts: 240, read: 2 });
  });

  it.each([["s1", "slide"], ["sh1", "sheet"], ["sec1", "section"]] as const)("%s is counted in %ss", (read, unit) => {
    expect(fileReadSum([stored({ read, parts: 2 })])).toEqual({ unit, parts: 2, read: 1 });
  });

  it("nothing is left to say once all of it was read, unless the site has only its beginning", () => {
    expect(fileReadSum([stored({ read: "p1-2", parts: 3 }), stored({ read: "p3", parts: 3 })])).toBeNull();
    expect(fileReadSum([stored({ read: "p1-3", parts: 3, cut: true })])).toEqual({ unit: "page", parts: 3, read: 3, cut: true });
    expect(fileReadSum([stored({ read: "p1-2", noText: "p3", parts: 3 })])).toEqual({ unit: "page", parts: 3, read: 2, noText: 1 });
  });

  it("a read from when the file had another number of parts doesn't count", () => {
    expect(fileReadSum([stored({ read: "p1-300", parts: 300 }), stored({ read: "p1" })])).toEqual({ unit: "page", parts: 240, read: 1 });
  });
});

it("a stored value this version can't read is left out", () => {
  const good = stored({ read: "p1" });
  expect(readableFileReads([null, 1, {}, { ...good, source: "later" }, { ...good, parts: 0 }, { ...good, noteId: 5 }, good])).toEqual([good]);
  expect(readableFileReads(undefined)).toEqual([]);
  expect(readableFileReads({})).toEqual([]);
  expect(fileReadSum([stored({ read: "q1,p1-x,p2" })])).toEqual({ unit: "page", parts: 240, read: 1 });
});

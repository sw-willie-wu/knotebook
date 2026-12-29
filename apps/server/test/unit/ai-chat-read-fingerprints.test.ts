import { describe, expect, it, vi } from "vitest";
import { createChatToolExecutor } from "../../src/ai/chat/executor.js";
import { ReadFingerprints } from "../../src/ai/chat/read-fingerprints.js";
import type { ReadNoteSectionArgs } from "../../src/mcp/tools/read-note-section.js";
import { toolResult } from "../../src/mcp/tool-result.js";

/** Every section is 6,000 characters long and comes in two pages, but one called "short". */
vi.mock("../../src/mcp/tools/read-note-section.js", async original => ({
  ...(await original<object>()),
  readNoteSection: async (a: ReadNoteSectionArgs, _ctx: unknown, onFingerprint?: (fp: string) => void) => {
    onFingerprint?.(`fp-${a.section_id}`);
    const last = a.section_id === "short" || (a.offset ?? 0) >= 4_000;
    const markdown = "x".repeat(a.section_id === "short" ? 1_000 : last ? 2_000 : 4_000);
    return toolResult({ section: { id: a.section_id, level: 1, chars: 6_000, markdown, ...(last ? { fingerprint: `fp-${a.section_id}` } : {}) }, truncated: !last, nextOffset: last ? null : 4_000, lastEdited: null });
  },
}));

const NOTE = "0b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c91";
const page = (offset: number, nextOffset: number | null, fingerprint = "fp") => ({ offset, nextOffset, fingerprint });
const after = (...pages: ReturnType<typeof page>[]) => {
  const read = new ReadFingerprints();
  for (const p of pages) read.addPage(NOTE, "s1", p);
  return read.get(NOTE, "s1");
};

describe("sections read to their end", () => {
  it("one page, or all pages in order", () => {
    expect(after(page(0, null))).toBe("fp");
    expect(after(page(0, 4_000), page(4_000, 8_000), page(8_000, null))).toBe("fp");
    expect(after(page(0, 4_000), page(3_000, null))).toBe("fp");
  });

  it.each([
    ["only the beginning", [page(0, 4_000)]],
    ["only the end", [page(4_000, null)]],
    ["a page left out", [page(0, 4_000), page(8_000, null)]],
    ["an offset past the end", [page(0, 4_000), page(1_000_000, null)]],
    ["a section that changed between its pages", [page(0, 4_000), page(4_000, null, "fp2")]],
    ["one that changed between two later pages", [page(0, 4_000), page(4_000, 8_000, "fp2"), page(8_000, null, "fp2")]],
  ])("not %s", (_what, pages) => {
    expect(after(...pages)).toBeUndefined();
  });

  it("is kept by note and section, whatever the case of the note's id, and the latest one counts", () => {
    const read = new ReadFingerprints();
    read.addPage(NOTE.toUpperCase(), "s1", page(0, null));
    expect(read.get(NOTE, "s1")).toBe("fp");
    expect(read.get(NOTE, "S1")).toBeUndefined();
    expect(read.get("other", "s1")).toBeUndefined();
    read.addPage(NOTE, "s1", page(0, null, "fp2"));
    expect(read.get(NOTE, "s1")).toBe("fp2");
  });
});

describe("what the question's reads leave there", () => {
  const db: unknown = new Proxy(() => undefined, { get: (_t, key) => (key === "then" ? (resolve: (rows: unknown[]) => void) => resolve([{ title: "Plan" }]) : () => db) });
  function setup() {
    const readFingerprints = new ReadFingerprints();
    const exec = createChatToolExecutor({ ctx: { db } as never, limits: { searchLimit: 5, listNotesLimit: 5, listChars: 20_000 }, hasExtractor: false, conversationId: "c", scope: null, itemIds: new Set(), readFingerprints });
    const read = (ids: string[], o: { offset?: number; chars?: number } = {}) =>
      exec.run("read_note_section", { note_id: NOTE, section_ids: ids, ...(o.offset === undefined ? {} : { offset: o.offset }) }, { chars: o.chars ?? 40_000, calls: 24 }, new AbortController().signal);
    return { read, got: (id: string) => readFingerprints.get(NOTE, id) };
  }

  it("a section read to its end, in one page or two; the results hold no fingerprint", async () => {
    const { read, got } = setup();
    const first = await read(["short", "long"]);
    expect([got("short"), got("long")]).toEqual(["fp-short", undefined]);
    const second = await read(["long"], { offset: 4_000 });
    expect(got("long")).toBe("fp-long");
    for (const r of [first, second]) {
      expect(r.kind).toBe("ok");
      expect(JSON.stringify(r)).not.toMatch(/fp-|fingerprint/);
    }
  });

  it("not a section of which only the end was read", async () => {
    const { read, got } = setup();
    await read(["long"], { offset: 4_000 });
    expect(got("long")).toBeUndefined();
  });

  it("not a section that was read but not sent, for lack of room", async () => {
    const { read, got } = setup();
    const r = await read(["long", "short"], { chars: 5_400 });
    expect(r.kind === "ok" && JSON.parse(r.content)).toMatchObject({ notSent: ["short"] });
    expect(got("short")).toBeUndefined();
  });
});

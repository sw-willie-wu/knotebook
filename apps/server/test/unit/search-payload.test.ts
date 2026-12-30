/**
 * The wire budget of a search_notes reply, and that the search limiter is charged before the database is touched. No database here.
 */
import { describe, expect, it } from "vitest";
import type { McpToolCtx } from "../../src/mcp/context.js";
import { assembleSearchPayload, searchNotes, type FoundForModel, type PlaceForModel } from "../../src/mcp/tools/search-notes.js";
import { wireCost } from "../../src/mcp/wire-budget.js";

const place = (n: number): PlaceForModel => ({ sectionId: "s", snippet: "x".repeat(n) });
const note = (id: string, places: PlaceForModel[] = [], words?: string[]): FoundForModel => ({
  kind: "note",
  places,
  item: {
    id, title: id, owner: { kind: "user", handle: "h" }, slug: id, url: `/n/h/${id}`, role: "owner", updatedAt: "2026-01-01T00:00:00.000Z", lastEdited: null, folder: null,
    ...(words === undefined ? {} : { words }), places: places.length, matches: [],
  },
});
const file = (kind: "attachment" | "library", id: string, places: PlaceForModel[] = [], words?: string[]): FoundForModel => ({
  kind, places, item: { id, source: kind, name: id, ...(words === undefined ? {} : { words }), places: places.length, matches: [] },
});
const counts = (out: ReturnType<typeof assembleSearchPayload>) => [out.notes, out.files].map(l => l.map(r => [r.id, r.matches!.length]));
const rest = { totals: { note: 9, attachment: 9, library: 9 } };

describe("assembleSearchPayload", () => {
  it("everything is in when there is room, attachments before library files", () => {
    const out = assembleSearchPayload([[note("a", [place(10), place(10)]), note("b")], [file("attachment", "c", [place(10)]), file("attachment", "d")], [file("library", "e", [place(10)])]], rest);
    expect(counts(out)).toEqual([[["a", 2], ["b", 0]], [["c", 1], ["d", 0], ["e", 1]]]);
    expect(out.totals).toEqual(rest.totals);
  });

  it("stops at the first place that doesn't fit, and adds none after it even if it would fit", () => {
    const build = () => [[note("a", [place(10), place(5000)])], [file("attachment", "b", [place(1)])]];
    const empty = wireCost({ notes: [], files: [], ...rest }) + build().flat().reduce((n, f) => n + wireCost(f.item) + 2, 0);
    const budget = empty + wireCost(place(10)) + 2 + wireCost(place(1)) + 2;
    expect(counts(assembleSearchPayload(build(), rest, budget))).toEqual([[["a", 1]], [["b", 0]]]);
  });

  it("results that don't fit are left out from the end of each kind in turn, and the message never is", () => {
    const words = ["\u0001".repeat(80), "\u0001".repeat(80)];
    const message = "Not fully searched: notes.";
    const build = () => [["a", "b", "c", "d"].map(id => note(id, [place(10)], words)), ["e", "f"].map(id => file("library", id, [place(10)], words))];
    const all = { ...rest, incomplete: ["note" as const], message };
    const [notes, files] = build() as [FoundForModel[], FoundForModel[]];
    const cost = (f: FoundForModel) => wireCost(f.item) + 2;
    const budget = wireCost({ notes: [], files: [], ...all }) + cost(notes[0]!) + cost(files[0]!) + cost(notes[1]!) + 10;
    const out = assembleSearchPayload(build(), all, budget);
    expect(counts(out)).toEqual([[["a", 0], ["b", 0]], [["e", 0]]]);
    expect(out).toMatchObject(all);
    expect(wireCost(out)).toBeLessThanOrEqual(budget);
  });
});

describe("when the limiter is charged", () => {
  it("before the database is touched, for a search and for one file", async () => {
    let touched = 0;
    const db = new Proxy({}, { get() { touched += 1; throw new Error("db touched"); } });
    const ctx = { db, userId: "u", limiters: { search: { consume: () => false } } } as unknown as McpToolCtx;
    for (const args of [{ query: "x" }, { query: "x", file_id: "00000000-0000-4000-8000-000000000000" }]) {
      const r = await searchNotes(args, ctx);
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).toContain("too_many_requests");
    }
    expect(touched).toBe(0);
  });
});

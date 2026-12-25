import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { freshDb } from "./helpers.js";
import { seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { seedNoteTags } from "./bulk-transfer-helpers.js";
import { PgDialect } from "drizzle-orm/pg-core";
import { noteReferences, noteSearchSections, noteShares, notes, spaceItems, tags } from "../src/db/schema.js";
import {
  buildMultiTermNoteSearchQuery, buildMultiTermSearchMatchesQuery, buildNoteSearchQuery, buildSearchMatchesQuery, type SearchMatchRow, type SearchPageKey,
} from "../src/notes/search-sql.js";
import { groupMatchesByNote, searchNotesForUser } from "../src/notes/search-query.js";
import { ATTACHMENT_SOURCE } from "../src/notes/search-source.js";
import type { Db } from "../src/db/index.js";
import { explainJson, referenceItem, seedAttachmentWithText, seedLibraryFileWithText, segmentRowsRead } from "./reference-text-helpers.js";
import { insertLibraryFile, seedItemExtraction } from "./extraction-helpers.js";

type SearchExtra = { mode?: "all" | "any"; bodyOnly?: boolean; tagIds?: string[]; limit?: number; page?: { after: SearchPageKey | null } };
const search = (db: Db, userId: string, terms: string[], includeAttachments: boolean, extra: SearchExtra = {}) =>
  searchNotesForUser(db, {
    userId, terms, mode: extra.mode ?? "all", limit: extra.limit ?? 20, includeAttachments,
    ...(extra.bodyOnly ? { bodyOnly: true } : {}), ...(extra.tagIds ? { tagIds: extra.tagIds } : {}), ...(extra.page ? { page: extra.page } : {}),
  });
const idsOf = (r: { rows: Array<{ id: string }> }) => r.rows.map(x => x.id).sort();

/** One line per match: where it came from, in the order the query returned them. */
const shape = (m: SearchMatchRow): string =>
  m.source_kind === "note" ? `note:${m.ord}`
    : m.source_kind === ATTACHMENT_SOURCE ? `att:${m.source_id}:${m.ord}`
      : m.source_kind === "reference_text" ? `rt:${m.ref_item_id}:${m.section_id}`
        : `ref:${m.ref_item_id}`;

const matchesOf = (r: { matches: SearchMatchRow[] }, noteId: string) => (groupMatchesByNote(r.matches).get(noteId) ?? []).map(shape);

/** One keyword with and without trigrams, several keywords in all mode, and several in any mode with one absent. */
const QUERIES = (word: string, cjk: string): Array<[string[], "all" | "any"]> => [[[word], "all"], [[cjk], "all"], [[word, cjk], "all"], [[word, "zzznothing"], "any"]];

describe("referenced file text, one keyword", () => {
  it("a same-space file's text finds the note in personal and group space, only when configured", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: u.id, role: "member" }]);
    const personal = await seedIndexedNote(db, { ownerId: u.id }, "p", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, personal.id, await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "intro" }, { number: 2, text: "the kestrelword clause" }]));
    const grouped = await seedIndexedNote(db, { groupId: g.id }, "g", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, grouped.id, await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "KESTRELWORD in caps" }]));
    expect(idsOf(await search(db, u.id, ["kestrelword"], true))).toEqual([personal.id, grouped.id].sort());
    expect(idsOf(await search(db, u.id, ["kestrelword"], true, { bodyOnly: true }))).toEqual([personal.id, grouped.id].sort());
    expect((await search(db, u.id, ["kestrelword"], false)).rows).toEqual([]);
    const hit = (await search(db, u.id, ["kestrelword"], true)).rows.find(r => r.id === personal.id)!;
    expect(hit).toMatchObject({ titleHit: false, bodyHit: true });
  });

  it("a file of another space never matches by its text, not even for a library member", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const personal = await seedIndexedNote(db, { ownerId: alice.id }, "p", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, personal.id, await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "foreignword 外文" }]));
    const grouped = await seedIndexedNote(db, { groupId: g.id }, "g", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, grouped.id, await seedLibraryFileWithText(db, { ownerId: alice.id }, [{ number: 1, text: "foreignword 外文" }]));
    const control = await seedIndexedNote(db, { groupId: g.id }, "c", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, control.id, await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "foreignword 外文" }]));
    for (const q of ["foreignword", "外文"]) expect(idsOf(await search(db, alice.id, [q], true)), q).toEqual([control.id]);
  });

  it("after a note moves to another space its file no longer matches, while a same-space note referencing the same file still does", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const [g1, g2] = [await seedGroup(db, "G1", [{ userId: u.id, role: "member" }]), await seedGroup(db, "G2", [{ userId: u.id, role: "member" }])];
    const file = await seedLibraryFileWithText(db, { groupId: g1.id }, [{ number: 1, text: "sharedword 共用字" }]);
    const stays = await seedIndexedNote(db, { groupId: g1.id }, "stays", [{ id: "p", text: "nothing" }]);
    const moves = await seedIndexedNote(db, { groupId: g1.id }, "moves", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, stays.id, file);
    await referenceItem(db, moves.id, file);
    await db.update(notes).set({ groupId: g2.id }).where(eq(notes.id, moves.id));
    for (const q of ["sharedword", "共用"]) expect(idsOf(await search(db, u.id, [q], true)), q).toEqual([stays.id]);
  });

  it("a file without a file name matches by its text", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, n.id, await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "namelessword" }], { fileName: null }));
    expect(idsOf(await search(db, u.id, ["namelessword"], true))).toEqual([n.id]);
  });

  it("an unreferenced file, a removed reference, a deleted item and a trashed note give nothing", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "orphanword" }]);
    expect((await search(db, u.id, ["orphanword"], true)).rows).toEqual([]);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "nothing" }]);
    const file = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "goneword" }]);
    await referenceItem(db, n.id, file);
    expect(idsOf(await search(db, u.id, ["goneword"], true))).toEqual([n.id]);
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, n.id));
    expect((await search(db, u.id, ["goneword"], true)).rows).toEqual([]);
    await db.update(notes).set({ deletedAt: null }).where(eq(notes.id, n.id));
    await db.delete(noteReferences).where(and(eq(noteReferences.noteId, n.id), eq(noteReferences.targetItemId, file)));
    expect((await search(db, u.id, ["goneword"], true)).rows).toEqual([]);
    await referenceItem(db, n.id, file);
    await db.delete(spaceItems).where(eq(spaceItems.id, file));
    expect((await search(db, u.id, ["goneword"], true)).rows).toEqual([]);
  });

  it("a reader the note is shared with finds the owner's library file text; unsharing or losing the read role hides it", async () => {
    const { db } = await freshDb();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const n = await seedNote(db, { ownerId: alice.id }, { title: "a" });
    await referenceItem(db, n.id, await seedLibraryFileWithText(db, { ownerId: alice.id }, [{ number: 1, text: "privword" }]));
    expect((await search(db, bob.id, ["privword"], true)).rows).toEqual([]);
    await seedShare(db, n.id, bob.id, "viewer");
    expect(idsOf(await search(db, bob.id, ["privword"], true))).toEqual([n.id]);
    await db.delete(noteShares).where(and(eq(noteShares.noteId, n.id), eq(noteShares.userId, bob.id)));
    expect((await search(db, bob.id, ["privword"], true)).rows).toEqual([]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    const gn = await seedNote(db, { groupId: g.id }, { title: "g" });
    await referenceItem(db, gn.id, await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "groupword" }]));
    expect(idsOf(await search(db, bob.id, ["groupword"], true))).toEqual([gn.id]);
    await setMemberRole(db, g.id, bob.id, await seedRole(db, g.id, "Blind", { canRead: false }));
    expect((await search(db, bob.id, ["groupword"], true)).rows).toEqual([]);
  });

  it("the configured path keeps tag filtering, title ranking and keyset paging", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const file = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "the pagingword appendix" }]);
    const ids: string[] = [];
    const tagged: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const n = await seedIndexedNote(db, { ownerId: u.id }, i < 5 ? `pagingword ${i}` : `n${i}`, [{ id: "p", text: "nothing" }]);
      if (i >= 5) await referenceItem(db, n.id, file);
      if (i % 2 === 0) {
        await seedNoteTags(db, n.id, ["even"], u.id);
        tagged.push(n.id);
      }
      await db.update(notes).set({ updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) }).where(eq(notes.id, n.id));
      ids.push(n.id);
    }
    const [tag] = await db.select({ id: tags.id }).from(tags).where(and(eq(tags.ownerId, u.id), eq(tags.name, "even")));

    expect(idsOf(await search(db, u.id, ["pagingword"], true, { limit: 50, tagIds: [tag!.id] }))).toEqual([...tagged].sort());

    const full = await search(db, u.id, ["pagingword"], true, { limit: 50, page: { after: null } });
    expect(full.rows).toHaveLength(25);
    expect(full.rows.slice(0, 5).every(r => r.rank < 3 && r.titleHit)).toBe(true);
    expect(full.rows.slice(5).every(r => r.rank === 3 && !r.titleHit && r.bodyHit)).toBe(true);
    expect(idsOf({ rows: full.rows.slice(0, 5) })).toEqual(ids.slice(0, 5).sort());

    const seen: string[] = [];
    let after: SearchPageKey | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const r = await search(db, u.id, ["pagingword"], true, { limit: 10, page: { after } });
      const page = r.rows.slice(0, 10);
      seen.push(...page.map(x => x.id));
      if (r.rows.length <= 10) break;
      const last = page.at(-1)!;
      after = { rank: last.rank, updatedAtKey: last.updatedAtKey!, id: last.id };
    }
    expect(seen).toEqual(full.rows.map(r => r.id));
  });
});

describe("referenced file text is read once per file", () => {
  it("one keyword: 30 visible notes referencing one 40-part file read 40 segment rows; an unreferenced 400-part file is not read", async () => {
    const { db, pool } = await freshDb();
    const u = await seedUser(db);
    const shared = await seedLibraryFileWithText(db, { ownerId: u.id }, Array.from({ length: 40 }, (_, i) => ({ number: i + 1, text: `part ${i} 內容 `.repeat(20) })));
    await seedLibraryFileWithText(db, { ownerId: u.id }, Array.from({ length: 400 }, (_, i) => ({ number: i + 1, text: `other ${i} 內容 `.repeat(20) })));
    // With only two item ids the planner estimates half the table per id and may seq scan it inside the subquery.
    for (let k = 0; k < 199; k += 1) await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: `filler ${k}` }]);
    for (let i = 0; i < 30; i += 1) {
      const n = await seedIndexedNote(db, { ownerId: u.id }, `n${i}`, [{ id: "p", text: "nothing" }]);
      await referenceItem(db, n.id, shared);
    }
    await pool.query("analyze notes, note_references, space_items, space_item_segments, note_search_sections");
    const { sql, params } = buildNoteSearchQuery(db, { userId: u.id, query: "鯨豚", limit: 20, includeAttachments: true }).toSQL();
    expect(segmentRowsRead(await explainJson(pool, sql, params))).toBe(40);
  });
});

describe("referenced file text, several keywords", () => {
  it("all mode: one keyword in the body and one in a referenced file; any mode counts each keyword once", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "alphaword here" }]);
    await referenceItem(db, n.id, await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "betaword 資料" }]));
    expect(idsOf(await search(db, u.id, ["alphaword", "betaword"], true))).toEqual([n.id]);
    expect(idsOf(await search(db, u.id, ["alphaword", "資料"], true))).toEqual([n.id]);
    expect((await search(db, u.id, ["alphaword", "betaword"], false)).rows).toEqual([]);
    const any = await search(db, u.id, ["betaword", "zzznothing"], true, { mode: "any" });
    expect(any.rows.map(r => r.termHits)).toEqual([[true, false]]);
  });

  it("several keywords: a moved note does not match through a file a same-space note also references", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const [g1, g2] = [await seedGroup(db, "G1", [{ userId: u.id, role: "member" }]), await seedGroup(db, "G2", [{ userId: u.id, role: "member" }])];
    const file = await seedLibraryFileWithText(db, { groupId: g1.id }, [{ number: 1, text: "sharedword 共用字" }]);
    const stays = await seedIndexedNote(db, { groupId: g1.id }, "stays", [{ id: "p", text: "nothing" }]);
    const moves = await seedIndexedNote(db, { groupId: g1.id }, "moves", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, stays.id, file);
    await referenceItem(db, moves.id, file);
    await db.update(notes).set({ groupId: g2.id }).where(eq(notes.id, moves.id));
    for (const mode of ["all", "any"] as const) {
      const r = await search(db, u.id, ["sharedword", "共用"], true, { mode });
      expect(idsOf(r), mode).toEqual([stays.id]);
      expect(r.rows[0]!.termHits, mode).toEqual([true, true]);
    }
  });

  it("several keywords: a file of another space never matches, while a same-space note with the same text does", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const personal = await seedIndexedNote(db, { ownerId: alice.id }, "p", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, personal.id, await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "foreignword 外文" }]));
    const grouped = await seedIndexedNote(db, { groupId: g.id }, "g", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, grouped.id, await seedLibraryFileWithText(db, { ownerId: alice.id }, [{ number: 1, text: "foreignword 外文" }]));
    const control = await seedIndexedNote(db, { groupId: g.id }, "c", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, control.id, await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "foreignword 外文" }]));
    for (const mode of ["all", "any"] as const) {
      expect(idsOf(await search(db, alice.id, ["foreignword", "外文"], true, { mode })), mode).toEqual([control.id]);
    }
  });

  it("several keywords: each keyword needs its own same-space file; another space's file referenced by the same note adds nothing", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const personalFile = await seedLibraryFileWithText(db, { ownerId: alice.id }, [{ number: 1, text: "外文" }]);
    const holder = await seedIndexedNote(db, { ownerId: alice.id }, "h", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, holder.id, personalFile);
    const mixed = await seedIndexedNote(db, { groupId: g.id }, "m", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, mixed.id, await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "foreignword" }]));
    await referenceItem(db, mixed.id, personalFile);
    expect((await search(db, alice.id, ["foreignword", "外文"], true)).rows).toEqual([]);
    const any = await search(db, alice.id, ["foreignword", "外文"], true, { mode: "any" });
    expect(Object.fromEntries(any.rows.map(r => [r.id, r.termHits]))).toEqual({ [mixed.id]: [true, false], [holder.id]: [false, true] });
  });

  it("several keywords, one with trigrams and one without: only same-space files count, in all and any mode, with and without bodyOnly", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const groupFile = await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "trigramword 二字" }], { fileName: "g.pdf" });
    const personalFile = await seedLibraryFileWithText(db, { ownerId: alice.id }, [{ number: 1, text: "trigramword 二字" }], { fileName: "p.pdf" });
    // Alice can read the group's library, yet her personal note gets nothing from the group's file, nor the group note from hers.
    const crossPersonal = await seedIndexedNote(db, { ownerId: alice.id }, "cp", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, crossPersonal.id, groupFile);
    const crossGroup = await seedIndexedNote(db, { groupId: g.id }, "cg", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, crossGroup.id, personalFile);
    // A same-space file for one keyword, the note's own section for the other.
    const split = await seedIndexedNote(db, { groupId: g.id }, "s", [{ id: "p", text: "二字 in the note" }]);
    const splitFile = await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "trigramword only" }], { fileName: "s.pdf" });
    await referenceItem(db, split.id, splitFile);
    // Both keywords in another space's file, one of them in a same-space file.
    const partial = await seedIndexedNote(db, { ownerId: alice.id }, "pa", [{ id: "p", text: "nothing" }]);
    const partialFile = await seedLibraryFileWithText(db, { ownerId: alice.id }, [{ number: 1, text: "only 二字" }], { fileName: "pa.pdf" });
    await referenceItem(db, partial.id, partialFile);
    await referenceItem(db, partial.id, groupFile);
    for (const bodyOnly of [false, true]) {
      const all = await search(db, alice.id, ["trigramword", "二字"], true, { bodyOnly });
      expect(idsOf(all), `all ${bodyOnly}`).toEqual([split.id]);
      expect(matchesOf(all, split.id), `all ${bodyOnly}`).toEqual(["note:0", `rt:${splitFile}:p1`]);
      const any = await search(db, alice.id, ["trigramword", "二字"], true, { mode: "any", bodyOnly });
      expect(Object.fromEntries(any.rows.map(r => [r.id, r.termHits])), `any ${bodyOnly}`).toEqual({ [split.id]: [true, true], [partial.id]: [false, true] });
      expect(matchesOf(any, partial.id), `any ${bodyOnly}`).toEqual([`rt:${partialFile}:p1`]);
    }
  });
});

describe("referenced file text is read once per file, several keywords", () => {
  it("several keywords: 30 visible notes referencing one 40-part file read 40 segment rows per keyword", async () => {
    const { db, pool } = await freshDb();
    const u = await seedUser(db);
    const shared = await seedLibraryFileWithText(db, { ownerId: u.id }, Array.from({ length: 40 }, (_, i) => ({ number: i + 1, text: `part ${i} 內容 `.repeat(20) })));
    await seedLibraryFileWithText(db, { ownerId: u.id }, Array.from({ length: 400 }, (_, i) => ({ number: i + 1, text: `other ${i} 內容 `.repeat(20) })));
    // With only two item ids the planner estimates half the table per id and may seq scan it inside the subquery.
    for (let k = 0; k < 199; k += 1) await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: `filler ${k}` }]);
    for (let i = 0; i < 30; i += 1) {
      const n = await seedIndexedNote(db, { ownerId: u.id }, `n${i}`, [{ id: "p", text: "nothing" }]);
      await referenceItem(db, n.id, shared);
    }
    await pool.query("analyze notes, note_references, space_items, space_item_segments, note_search_sections");
    const { sql, params } = buildMultiTermNoteSearchQuery(db, { userId: u.id, terms: ["鯨豚", "鯨魚"], mode: "any", limit: 20, includeAttachments: true }).toSQL();
    expect(segmentRowsRead(await explainJson(pool, sql, params))).toBe(80);
  });
});

describe("referenced file text matches", () => {
  it("a match carries the part id, label, kind, number, source, mime, item id and file name, with the usual window; a 'none' part never matches", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "nothing" }]);
    const item = await seedLibraryFileWithText(db, { ownerId: u.id }, [
      { kind: "sheet", number: 2, label: "Budget", text: "the ospreyword cell", source: "ocr" },
      { kind: "page", number: 3, text: "", source: "none" },
    ], { fileName: "plan.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    await referenceItem(db, n.id, item);
    for (const terms of [["ospreyword"], ["ospreyword", "zzznothing"]]) {
      const r = await search(db, u.id, terms, true, { mode: "any" });
      expect(r.matches).toHaveLength(1);
      expect(r.matches[0]).toMatchObject({
        note_id: n.id, section_id: "sh2", heading: "Budget", source_kind: "reference_text", source_id: null, att_name: null,
        att_mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", att_kind: "sheet", att_number: 2, att_source: "ocr",
        ref_item_id: item, ref_name: "plan.xlsx", win_start: 1, win: "the ospreyword cell", body_len: 19,
      });
      expect(r.matches[0]!.p).toBe(5);
      if (terms.length > 1) expect(r.matches[0]!.ps).toEqual([5, 0]);
    }
  });

  it("a part with source none matches neither the list nor the matches, even with text; a text-layer part with the same text does", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const noneFile = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "ghostword 幽靈字", source: "none" }]);
    const onlyNone = await seedIndexedNote(db, { ownerId: u.id }, "a", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, onlyNone.id, noneFile);
    const inBody = await seedIndexedNote(db, { ownerId: u.id }, "b", [{ id: "p", text: "ghostword 幽靈字 in the body" }]);
    await referenceItem(db, inBody.id, noneFile);
    const control = await seedIndexedNote(db, { ownerId: u.id }, "c", [{ id: "p", text: "nothing" }]);
    const textFile = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "ghostword 幽靈字" }]);
    await referenceItem(db, control.id, textFile);
    for (const [terms, mode] of QUERIES("ghostword", "幽靈")) {
      const r = await search(db, u.id, terms, true, { mode });
      expect(idsOf(r), terms.join(" ")).toEqual([inBody.id, control.id].sort());
      expect(matchesOf(r, inBody.id), terms.join(" ")).toEqual(["note:0"]);
      expect(matchesOf(r, control.id), terms.join(" ")).toEqual([`rt:${textFile}:p1`]);
    }
  });

  it("section ids use p, s, sh and sec by kind", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const want = new Map<string, string>();
    for (const [kind, number, id] of [["page", 1, "p1"], ["slide", 2, "s2"], ["sheet", 3, "sh3"], ["section", 4, "sec4"]] as const) {
      const n = await seedIndexedNote(db, { ownerId: u.id }, kind, [{ id: "p", text: "nothing" }]);
      await referenceItem(db, n.id, await seedLibraryFileWithText(db, { ownerId: u.id }, [{ kind, number, text: "a kindword part" }]));
      want.set(n.id, id);
    }
    const r = await search(db, u.id, ["kindword"], true);
    expect(new Map(r.matches.map(m => [m.note_id, m.section_id]))).toEqual(want);
  });

  it("order: note sections, attachments, referenced file text, file names; three in all", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "orderword here" }]);
    const up = await seedAttachmentWithText(db, n.id, u.id, "orderword in the attachment");
    const item = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "orderword in the file" }], { fileName: "orderword.pdf" });
    await referenceItem(db, n.id, item);
    for (const [terms, mode] of [[["orderword"], "all"], [["orderword", "zzznothing"], "any"]] as const) {
      expect(matchesOf(await search(db, u.id, [...terms], true, { mode }), n.id), terms.join(" ")).toEqual(["note:0", `att:${up}:0`, `rt:${item}:p1`]);
    }
    await db.update(noteSearchSections).set({ body: "nothing" }).where(and(eq(noteSearchSections.noteId, n.id), eq(noteSearchSections.sourceKind, "note")));
    for (const [terms, mode] of [[["orderword"], "all"], [["orderword", "zzznothing"], "any"]] as const) {
      expect(matchesOf(await search(db, u.id, [...terms], true, { mode }), n.id), terms.join(" ")).toEqual([`att:${up}:0`, `rt:${item}:p1`, `ref:${item}`]);
    }
  });

  it("a file without a file name matches with ref_name null", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "nothing" }]);
    const item = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "namelessword" }], { fileName: null });
    await referenceItem(db, n.id, item);
    const r = await search(db, u.id, ["namelessword"], true);
    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]).toMatchObject({ note_id: n.id, source_kind: "reference_text", section_id: "p1", ref_item_id: item, ref_name: null });
  });

  it("a moved note's matches never include text of a file in its old space", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const [g1, g2] = [await seedGroup(db, "G1", [{ userId: u.id, role: "member" }]), await seedGroup(db, "G2", [{ userId: u.id, role: "member" }])];
    const file = await seedLibraryFileWithText(db, { groupId: g1.id }, [{ number: 1, text: "sharedword 共用字" }]);
    const stays = await seedIndexedNote(db, { groupId: g1.id }, "stays", [{ id: "p", text: "nothing" }]);
    const moves = await seedIndexedNote(db, { groupId: g1.id }, "moves", [{ id: "p", text: "sharedword 共用字 in the body" }]);
    await referenceItem(db, stays.id, file);
    await referenceItem(db, moves.id, file);
    await db.update(notes).set({ groupId: g2.id }).where(eq(notes.id, moves.id));
    for (const [terms, mode] of QUERIES("sharedword", "共用")) {
      const r = await search(db, u.id, terms, true, { mode });
      expect(matchesOf(r, moves.id), terms.join(" ")).toEqual(["note:0"]);
      expect(matchesOf(r, stays.id), terms.join(" ")).toEqual([`rt:${file}:p1`]);
    }
  });

  it("a note referencing a same-space file and another space's file gets matches only from the same-space one", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const sameFile = await seedLibraryFileWithText(db, { groupId: g.id }, [{ number: 1, text: "spaceword 空間字 here" }], { fileName: "plain.pdf" });
    const otherFile = await seedLibraryFileWithText(db, { ownerId: alice.id }, [{ number: 1, text: "spaceword 空間字 there" }, { number: 2, text: "spaceword again" }], { fileName: "spaceword-other.pdf" });
    const mixed = await seedIndexedNote(db, { groupId: g.id }, "m", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, mixed.id, sameFile);
    await referenceItem(db, mixed.id, otherFile);
    // The other file is on the page through a note of its own space, so it is read for this page.
    const holder = await seedIndexedNote(db, { ownerId: alice.id }, "h", [{ id: "p", text: "nothing" }]);
    await referenceItem(db, holder.id, otherFile);
    const holderWant: Record<string, string[]> = {
      spaceword: [`rt:${otherFile}:p1`, `rt:${otherFile}:p2`, `ref:${otherFile}`],
      空間: [`rt:${otherFile}:p1`],
      "spaceword 空間": [`rt:${otherFile}:p1`, `rt:${otherFile}:p2`, `ref:${otherFile}`],
      "spaceword zzznothing": [`rt:${otherFile}:p1`, `rt:${otherFile}:p2`, `ref:${otherFile}`],
    };
    for (const [terms, mode] of QUERIES("spaceword", "空間")) {
      const r = await search(db, alice.id, terms, true, { mode });
      const key = terms.join(" ");
      expect(idsOf(r), key).toEqual([mixed.id, holder.id].sort());
      expect(matchesOf(r, mixed.id), key).toEqual([`rt:${sameFile}:p1`]);
      expect(r.matches.filter(m => m.note_id === mixed.id && (m.ref_item_id === otherFile || /there|again/.test(m.win))), key).toEqual([]);
      expect(matchesOf(r, holder.id), key).toEqual(holderWant[key]);
    }
  });

  it("twenty notes on one page referencing the same file each get their own match, at most three", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const file = await seedLibraryFileWithText(db, { ownerId: u.id }, Array.from({ length: 5 }, (_, i) => ({ number: i + 1, text: `pageword part ${i}` })));
    const ids: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const n = await seedIndexedNote(db, { ownerId: u.id }, `n${i}`, [{ id: "p", text: "nothing" }]);
      await referenceItem(db, n.id, file);
      ids.push(n.id);
    }
    for (const [terms, mode] of [[["pageword"], "all"], [["pageword", "zzznothing"], "any"]] as const) {
      const r = await search(db, u.id, [...terms], true, { mode });
      expect(idsOf(r)).toEqual([...ids].sort());
      expect(r.matches).toHaveLength(60);
      for (const id of ids) expect(matchesOf(r, id), terms.join(" ")).toEqual([`rt:${file}:p1`, `rt:${file}:p2`, `rt:${file}:p3`]);
    }
  });

  it("a note with its own section, an attachment and two files, one with five matching parts, shows the three the ordering rule picks, with their own text", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    // first sorts before second by item id, which orders the file-text rows of one note after keyword count and source.
    const [first, second] = [
      await insertLibraryFile(db, { ownerId: u.id }, { fileName: "x.pdf" }),
      await insertLibraryFile(db, { ownerId: u.id }, { fileName: "y.pdf" }),
    ].sort();
    const firstText = (n: number) => (n >= 2 ? `cutword ${n} pairword first` : `cutword ${n} first`);
    await seedItemExtraction(db, first!, { status: "done", segments: [1, 2, 3, 4, 5].map(n => ({ kind: "page" as const, number: n, text: firstText(n), label: "", source: "text_layer" as const })) });
    await seedItemExtraction(db, second!, {
      status: "done",
      segments: [{ kind: "page", number: 1, text: "cutword pairword second", label: "", source: "text_layer" }, { kind: "page", number: 2, text: "cutword second", label: "", source: "text_layer" }],
    });
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "a", text: "cutword in the note" }]);
    const up = await seedAttachmentWithText(db, n.id, u.id, "cutword in the attachment");
    await referenceItem(db, n.id, first!);
    await referenceItem(db, n.id, second!);
    const withText = (r: { matches: SearchMatchRow[] }) =>
      r.matches.filter(m => m.note_id === n.id).map(m => `${shape(m)}|${m.win}|${m.body_len}`);
    // One keyword: note sections, then attachments, then file text by item id and part; file names never get a turn.
    for (const bodyOnly of [false, true]) {
      expect(withText(await search(db, u.id, ["cutword"], true, { bodyOnly })), `one ${bodyOnly}`).toEqual([
        "note:0|cutword in the note|19", `att:${up}:0|cutword in the attachment|25`, `rt:${first}:p1|cutword 1 first|15`,
      ]);
    }
    // Two keywords: rows with both come first, then by part, so the first file's parts 2 to 4 beat its part 5, its part 1 and every row with one keyword.
    for (const mode of ["all", "any"] as const) for (const bodyOnly of [false, true]) {
      const r = await search(db, u.id, ["cutword", "pairword"], true, { mode, bodyOnly });
      expect(idsOf(r), `${mode} ${bodyOnly}`).toEqual([n.id]);
      expect(withText(r), `${mode} ${bodyOnly}`).toEqual([
        `rt:${first}:p2|cutword 2 pairword first|24`, `rt:${first}:p3|cutword 3 pairword first|24`, `rt:${first}:p4|cutword 4 pairword first|24`,
      ]);
    }
  });
});

describe("referenced file text matches read each file once", () => {
  it("matches: thirty notes referencing one 40-part file read 40 segment rows, for one keyword and for several", async () => {
    const { db, pool } = await freshDb();
    const u = await seedUser(db);
    const shared = await seedLibraryFileWithText(db, { ownerId: u.id }, Array.from({ length: 40 }, (_, i) => ({ number: i + 1, text: `part ${i} 內容 `.repeat(20) })));
    await seedLibraryFileWithText(db, { ownerId: u.id }, Array.from({ length: 400 }, (_, i) => ({ number: i + 1, text: `other ${i} 內容 `.repeat(20) })));
    // With only two item ids the planner estimates half the table per id and may seq scan it inside the subquery.
    for (let k = 0; k < 199; k += 1) await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: `filler ${k}` }]);
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const n = await seedIndexedNote(db, { ownerId: u.id }, `n${i}`, [{ id: "p", text: "nothing" }]);
      await referenceItem(db, n.id, shared);
      ids.push(n.id);
    }
    await pool.query("analyze notes, note_references, space_items, space_item_segments, note_search_sections");
    const dialect = new PgDialect();
    const one = dialect.sqlToQuery(buildSearchMatchesQuery({ query: "鯨豚", ids, includeAttachments: true }));
    expect(segmentRowsRead(await explainJson(pool, one.sql, one.params))).toBe(40);
    const multi = dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["鯨豚", "鯨魚"], ids, includeAttachments: true }));
    expect(segmentRowsRead(await explainJson(pool, multi.sql, multi.params))).toBe(40);
    // Trigram keywords add a LIKE prefilter; "other" and "filler" are only in files no note on the page references.
    for (const q of [
      dialect.sqlToQuery(buildSearchMatchesQuery({ query: "other", ids, includeAttachments: true })),
      dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["other", "filler"], ids, includeAttachments: true })),
    ]) {
      expect(segmentRowsRead(await explainJson(pool, q.sql, q.params))).toBeLessThanOrEqual(40);
    }
  });
});

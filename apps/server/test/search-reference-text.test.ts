import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { freshDb } from "./helpers.js";
import { seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { seedNoteTags } from "./bulk-transfer-helpers.js";
import { noteReferences, noteShares, notes, spaceItems, tags } from "../src/db/schema.js";
import { buildMultiTermNoteSearchQuery, buildNoteSearchQuery, type SearchPageKey } from "../src/notes/search-sql.js";
import { searchNotesForUser } from "../src/notes/search-query.js";
import type { Db } from "../src/db/index.js";
import { explainJson, referenceItem, seedLibraryFileWithText, segmentRowsRead } from "./reference-text-helpers.js";

type SearchExtra = { mode?: "all" | "any"; bodyOnly?: boolean; tagIds?: string[]; limit?: number; page?: { after: SearchPageKey | null } };
const search = (db: Db, userId: string, terms: string[], includeAttachments: boolean, extra: SearchExtra = {}) =>
  searchNotesForUser(db, {
    userId, terms, mode: extra.mode ?? "all", limit: extra.limit ?? 20, includeAttachments,
    ...(extra.bodyOnly ? { bodyOnly: true } : {}), ...(extra.tagIds ? { tagIds: extra.tagIds } : {}), ...(extra.page ? { page: extra.page } : {}),
  });
const idsOf = (r: { rows: Array<{ id: string }> }) => r.rows.map(x => x.id).sort();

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

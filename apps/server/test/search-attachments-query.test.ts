import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { freshDb } from "./helpers.js";
import { seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { attachmentExtractions, attachmentSegments, noteReferences, noteSearchSections, noteShares, notes, spaceItems, uploads } from "../src/db/schema.js";
import { ATTACHMENT_SOURCE } from "../src/notes/search-source.js";
import { groupMatchesByNote, searchNotesForUser } from "../src/notes/search-query.js";
import type { SearchMatchRow } from "../src/notes/search-sql.js";
import type { Db } from "../src/db/index.js";

type SegKind = "page" | "slide" | "sheet" | "section";
interface Seg { kind?: SegKind; number: number; text: string; label?: string; source?: "text_layer" | "ocr" | "none" }

const SECTION_PREFIX: Record<SegKind, string> = { page: "p", slide: "s", sheet: "sh", section: "sec" };

/** An extracted upload of `noteId` plus the index rows the attachment sync writes for it (same shape). */
async function seedAttachment(
  db: Db,
  noteId: string,
  segs: readonly Seg[],
  opts: { id?: string; fileName?: string; mime?: string } = {},
): Promise<string> {
  const [u] = await db
    .insert(uploads)
    .values({ ...(opts.id !== undefined ? { id: opts.id } : {}), noteId, mime: opts.mime ?? "application/pdf", size: 1000, fileName: opts.fileName ?? "report.pdf" })
    .returning({ id: uploads.id });
  const uploadId = u!.id;
  await db.insert(attachmentExtractions).values({ uploadId, status: "done", extractorVersion: 1, flavor: "standard", toolRelease: "0.22.0", extractedAt: new Date() });
  if (segs.length === 0) return uploadId;
  await db.insert(attachmentSegments).values(segs.map((s, ord) => ({
    uploadId, ord, kind: s.kind ?? "page", number: s.number, label: s.label ?? "", format: "text", source: s.source ?? "text_layer", text: s.text,
  })));
  await db.insert(noteSearchSections).values(segs.map((s, ord) => ({
    noteId, sourceKind: ATTACHMENT_SOURCE, sourceId: uploadId, sectionId: `${SECTION_PREFIX[s.kind ?? "page"]}${s.number}`, ord, heading: s.label ?? "", body: s.text,
  })));
  return uploadId;
}

type Space = { ownerId: string } | { groupId: string };

async function seedLibraryFile(db: Db, space: Space, fileName: string | null): Promise<string> {
  const [i] = await db
    .insert(spaceItems)
    .values({ ...space, kind: "file", fileName, mime: "application/pdf", size: 10 })
    .returning({ id: spaceItems.id });
  return i!.id;
}

async function seedLink(db: Db, space: Space, url: string, title: string): Promise<string> {
  const [i] = await db.insert(spaceItems).values({ ...space, kind: "link", url, title }).returning({ id: spaceItems.id });
  return i!.id;
}

async function reference(db: Db, noteId: string, itemId: string): Promise<void> {
  await db.insert(noteReferences).values({ noteId, targetItemId: itemId });
}

const search = (db: Db, userId: string, terms: string[], includeAttachments: boolean, extra: { mode?: "all" | "any"; bodyOnly?: boolean } = {}) =>
  searchNotesForUser(db, { userId, terms, mode: extra.mode ?? "all", limit: 20, includeAttachments, ...(extra.bodyOnly ? { bodyOnly: true } : {}) });

const idsOf = (r: { rows: Array<{ id: string }> }) => r.rows.map(x => x.id).sort();

/** One line per match: where it came from, in the order the query returned them. */
const shape = (m: SearchMatchRow): string =>
  m.source_kind === "note" ? `note:${m.ord}` : m.source_kind === ATTACHMENT_SOURCE ? `att:${m.source_id}:${m.ord}` : `ref:${m.ref_item_id}`;

const matchesOf = (r: { matches: SearchMatchRow[] }, noteId: string) => (groupMatchesByNote(r.matches).get(noteId) ?? []).map(shape);

/** Two upload ids where `lo` sorts before `hi`. */
function orderedIds(): { lo: string; hi: string } {
  const [a, b] = [randomUUID(), randomUUID()].sort();
  return { lo: a!, hi: b! };
}

describe("attachment rows", () => {
  it("single keyword finds attachment text and the match carries its upload, kind, number and source", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "nothing to see" }]);
    const up = await seedAttachment(db, n.id, [{ number: 1, text: "first page" }, { number: 2, text: "the zebracorn appears here", label: "Chapter 2" }], { fileName: "atlas.pdf" });
    const r = await search(db, u.id, ["zebracorn"], true);
    expect(idsOf(r)).toEqual([n.id]);
    expect(r.rows[0]!.bodyHit).toBe(true);
    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]).toMatchObject({
      note_id: n.id, section_id: "p2", ord: 1, heading: "Chapter 2", source_kind: ATTACHMENT_SOURCE, source_id: up,
      att_name: "atlas.pdf", att_mime: "application/pdf", att_kind: "page", att_number: 2, att_source: "text_layer", ref_item_id: null, ref_name: null,
    });
    expect(r.matches[0]!.win).toContain("zebracorn");
  });

  it("ocr segment comes back with source ocr", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "nothing" }]);
    await seedAttachment(db, n.id, [{ kind: "slide", number: 4, text: "scanned quokkaword", source: "ocr" }]);
    const r = await search(db, u.id, ["quokkaword"], true);
    expect(r.matches.map(m => [m.section_id, m.att_kind, m.att_number, m.att_source])).toEqual([["s4", "slide", 4, "ocr"]]);
  });

  it("multi keyword: a note containing one keyword in its body and one in an attachment matches in all mode", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "the alphaword is here" }]);
    await seedAttachment(db, n.id, [{ number: 1, text: "and the betaword there" }]);
    const r = await search(db, u.id, ["alphaword", "betaword"], true);
    expect(idsOf(r)).toEqual([n.id]);
    expect(r.rows[0]!.termHits).toEqual([true, true]);
    expect(matchesOf(r, n.id)).toHaveLength(2);
    const off = await search(db, u.id, ["alphaword", "betaword"], false);
    expect(off.rows).toEqual([]);
  });

  it("note sections come before attachments, attachments by source_id then ord, references last (one keyword)", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const { lo, hi } = orderedIds();
    const x = await seedIndexedNote(db, { ownerId: u.id }, "x", [{ id: "p", text: "kw here" }]);
    await seedAttachment(db, x.id, [{ number: 1, text: "kw in hi" }], { id: hi });
    await seedAttachment(db, x.id, [{ number: 1, text: "nothing" }, { number: 2, text: "nothing" }, { number: 3, text: "kw in lo" }], { id: lo });
    await reference(db, x.id, await seedLibraryFile(db, { ownerId: u.id }, "kw-x.pdf"));
    const y = await seedIndexedNote(db, { ownerId: u.id }, "y", [{ id: "p", text: "kw again" }]);
    const ya = await seedAttachment(db, y.id, [{ number: 1, text: "kw att" }]);
    const ref = await seedLibraryFile(db, { ownerId: u.id }, "kw-y.pdf");
    await reference(db, y.id, ref);
    const r = await search(db, u.id, ["kw"], true);
    expect(matchesOf(r, x.id)).toEqual(["note:0", `att:${lo}:2`, `att:${hi}:0`]);
    expect(matchesOf(r, y.id)).toEqual(["note:0", `att:${ya}:0`, `ref:${ref}`]);
  });

  it("note sections come before attachments, attachments by source_id then ord, references last (several keywords, most keywords first)", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const { lo, hi } = orderedIds();
    const x = await seedIndexedNote(db, { ownerId: u.id }, "x", [{ id: "p", text: "kwone only" }]);
    await seedAttachment(db, x.id, [{ number: 1, text: "kwone in hi" }], { id: hi });
    await seedAttachment(db, x.id, [{ number: 1, text: "nothing" }, { number: 2, text: "kwone in lo" }], { id: lo });
    const z = await seedIndexedNote(db, { ownerId: u.id }, "z", [{ id: "p", text: "kwone only" }]);
    const za = await seedAttachment(db, z.id, [{ number: 1, text: "kwone and kwtwo" }]);
    const ref = await seedLibraryFile(db, { ownerId: u.id }, "kwone.pdf");
    await reference(db, z.id, ref);
    const r = await search(db, u.id, ["kwone", "kwtwo"], true, { mode: "any" });
    expect(matchesOf(r, x.id)).toEqual(["note:0", `att:${lo}:1`, `att:${hi}:0`]);
    expect(matchesOf(r, z.id)).toEqual([`att:${za}:0`, "note:0", `ref:${ref}`]);
  });

  it("at most 3 matches per note", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [
      { id: "h0", type: "heading", text: "One" }, { id: "p0", text: "capword one" },
      { id: "h1", type: "heading", text: "Two" }, { id: "p1", text: "capword two" },
    ]);
    await seedAttachment(db, n.id, [{ number: 1, text: "capword three" }, { number: 2, text: "capword four" }]);
    await reference(db, n.id, await seedLibraryFile(db, { ownerId: u.id }, "capword.pdf"));
    for (const terms of [["capword"], ["capword", "zzznothing"]]) {
      const r = await search(db, u.id, terms, true, { mode: "any" });
      expect(matchesOf(r, n.id), terms.join(" ")).toEqual([expect.stringMatching(/^note:/), expect.stringMatching(/^note:/), expect.stringMatching(/^att:/)]);
    }
  });

  it("includeAttachments false never returns attachment rows even when they exist", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const both = await seedIndexedNote(db, { ownerId: u.id }, "both", [{ id: "p", text: "sharedword in the body" }]);
    await seedAttachment(db, both.id, [{ number: 1, text: "sharedword and onlyattword" }]);
    for (const terms of [["sharedword"], ["sharedword", "zzznothing"]]) {
      const off = await search(db, u.id, terms, false, { mode: "any" });
      expect(idsOf(off)).toEqual([both.id]);
      expect(off.matches.map(m => m.source_kind)).toEqual(["note"]);
      const on = await search(db, u.id, terms, true, { mode: "any" });
      expect(on.matches.map(m => m.source_kind)).toEqual(["note", ATTACHMENT_SOURCE]);
    }
    for (const terms of [["onlyattword"], ["onlyattword", "zzznothing"]]) {
      expect((await search(db, u.id, terms, false, { mode: "any" })).rows, terms.join(" ")).toEqual([]);
      expect((await search(db, u.id, terms, false, { mode: "any", bodyOnly: true })).rows).toEqual([]);
      expect(idsOf(await search(db, u.id, terms, true, { mode: "any" }))).toEqual([both.id]);
    }
  });
});

describe("referenced library file names", () => {
  it("reference file name in the same space matches (personal and group space)", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: u.id, role: "member" }]);
    const personal = await seedIndexedNote(db, { ownerId: u.id }, "p", [{ id: "p", text: "nothing" }]);
    await reference(db, personal.id, await seedLibraryFile(db, { ownerId: u.id }, "Budget-Plan.xlsx"));
    const grouped = await seedIndexedNote(db, { groupId: g.id }, "g", [{ id: "p", text: "nothing" }]);
    await reference(db, grouped.id, await seedLibraryFile(db, { groupId: g.id }, "team budget.pdf"));
    for (const inc of [false, true]) {
      expect(idsOf(await search(db, u.id, ["BUDGET"], inc))).toEqual([personal.id, grouped.id].sort());
      expect(idsOf(await search(db, u.id, ["budget", "zzznothing"], inc, { mode: "any" }))).toEqual([personal.id, grouped.id].sort());
      expect(idsOf(await search(db, u.id, ["budget"], inc, { bodyOnly: true }))).toEqual([personal.id, grouped.id].sort());
    }
  });

  it("reference to a library file of another space does not match", async () => {
    const { db } = await freshDb();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
    const personal = await seedIndexedNote(db, { ownerId: alice.id }, "p", [{ id: "p", text: "nothing" }]);
    await reference(db, personal.id, await seedLibraryFile(db, { ownerId: bob.id }, "foreign-name.pdf"));
    await reference(db, personal.id, await seedLibraryFile(db, { groupId: g.id }, "foreign-group.pdf"));
    const grouped = await seedIndexedNote(db, { groupId: g.id }, "g", [{ id: "p", text: "nothing" }]);
    await reference(db, grouped.id, await seedLibraryFile(db, { ownerId: alice.id }, "foreign-personal.pdf"));
    for (const inc of [false, true]) {
      expect((await search(db, alice.id, ["foreign"], inc)).rows).toEqual([]);
      expect((await search(db, alice.id, ["foreign", "zzznothing"], inc, { mode: "any" })).rows).toEqual([]);
    }
  });

  it("a file item without file_name never matches; a link item never matches", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "nothing" }]);
    await reference(db, n.id, await seedLibraryFile(db, { ownerId: u.id }, null));
    await reference(db, n.id, await seedLink(db, { ownerId: u.id }, "https://example.com/linkword", "linkword title"));
    for (const inc of [false, true]) {
      expect((await search(db, u.id, ["linkword"], inc)).rows).toEqual([]);
      expect((await search(db, u.id, ["linkword", "zzznothing"], inc, { mode: "any" })).rows).toEqual([]);
      // A null file name must not turn into a match of every query either.
      expect((await search(db, u.id, ["pdf"], inc)).rows).toEqual([]);
    }
  });

  it("reference match has section _refs, the item id and the file name", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "nothing" }]);
    const item = await seedLibraryFile(db, { ownerId: u.id }, "Quarterly Refword.pdf");
    await reference(db, n.id, item);
    for (const terms of [["refword"], ["refword", "zzznothing"]]) {
      const r = await search(db, u.id, terms, false, { mode: "any" });
      expect(r.matches).toHaveLength(1);
      expect(r.matches[0]).toMatchObject({ note_id: n.id, section_id: "_refs", heading: "", ref_item_id: item, ref_name: "Quarterly Refword.pdf", source_id: null, att_name: null });
      expect(r.matches[0]!.win).toBe("Quarterly Refword.pdf");
      expect(r.matches[0]!.p).toBe(11);
    }
  });

  it("reference file names match without includeAttachments", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "p", text: "nothing" }]);
    await reference(db, n.id, await seedLibraryFile(db, { ownerId: u.id }, "minutes-wombat.docx"));
    const r = await search(db, u.id, ["wombat"], false);
    expect(idsOf(r)).toEqual([n.id]);
    expect(r.rows[0]).toMatchObject({ titleHit: false, bodyHit: true });
  });

  for (const [label, terms] of [["one keyword", ["crossword"]], ["several keywords", ["crossword", "zzznothing"]]] as const) {
    it(`a cross-space reference never appears in matches of a note that matches otherwise (${label})`, async () => {
      const { db } = await freshDb();
      const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
      const foreign = await seedLibraryFile(db, { ownerId: bob.id }, "crossword-secret.pdf");
      const own = await seedLibraryFile(db, { ownerId: alice.id }, "crossword-own.pdf");
      // Exactly one matching section in the body hit and none in the title hit: references sort last and only 3 come back.
      const byBody = await seedIndexedNote(db, { ownerId: alice.id }, "plain", [{ id: "a", text: "a crossword here" }, { id: "b", text: "unrelated" }]);
      const byTitle = await seedIndexedNote(db, { ownerId: alice.id }, "crossword title", [{ id: "a", text: "unrelated" }]);
      for (const n of [byBody, byTitle]) {
        await reference(db, n.id, foreign);
        await reference(db, n.id, own);
      }
      for (const inc of [false, true]) {
        const r = await search(db, alice.id, [...terms], inc, { mode: "any" });
        expect(idsOf(r)).toEqual([byBody.id, byTitle.id].sort());
        expect(matchesOf(r, byBody.id)).toEqual(["note:0", `ref:${own}`]);
        expect(matchesOf(r, byTitle.id)).toEqual([`ref:${own}`]);
        expect(r.matches.some(m => m.ref_name === "crossword-secret.pdf")).toBe(false);
      }
    });
  }
});

const hitsOf = (r: { rows: Array<{ id: string; rank: number; titleHit: boolean; bodyHit: boolean; termHits?: boolean[] }> }) =>
  Object.fromEntries(r.rows.map(x => [x.id, { rank: x.rank, titleHit: x.titleHit, bodyHit: x.bodyHit, termHits: x.termHits }]));

describe("several keywords: each keyword is tested on its own", () => {
  // "qx" and "qj" are too short for the trigram path; "longword" takes it.
  async function seedTermNotes(db: Db, ownerId: string) {
    const both = await seedIndexedNote(db, { ownerId }, "n both", [{ id: "p", text: "the longword and qx here" }]);
    const longOnly = await seedIndexedNote(db, { ownerId }, "n long", [{ id: "p", text: "only longword" }]);
    const shortOnly = await seedIndexedNote(db, { ownerId }, "n short", [{ id: "p", text: "just qx" }]);
    const titleShort = await seedIndexedNote(db, { ownerId }, "qx title", [{ id: "p", text: "longword" }]);
    const late = await seedIndexedNote(db, { ownerId }, "n late", [
      { id: "h0", type: "heading", text: "One" }, { id: "p0", text: "longword" },
      { id: "h1", type: "heading", text: "Two" }, { id: "p1", text: "filler" },
      { id: "h2", type: "heading", text: "Three" }, { id: "p2", text: "late qx" },
    ]);
    const attOnly = await seedIndexedNote(db, { ownerId }, "n att", [{ id: "p", text: "longword" }]);
    await seedAttachment(db, attOnly.id, [{ number: 1, text: "filler" }, { number: 2, text: "filler" }, { number: 3, text: "qx in the attachment" }]);
    const refShort = await seedIndexedNote(db, { ownerId }, "n ref", [{ id: "p", text: "longword" }]);
    await reference(db, refShort.id, await seedLibraryFile(db, { ownerId }, "qx-sheet.pdf"));
    const titleOnly = await seedIndexedNote(db, { ownerId }, "longword in the title", [{ id: "p", text: "filler" }]);
    return { both, longOnly, shortOnly, titleShort, late, attOnly, refShort, titleOnly };
  }

  it("a short keyword that matches in some notes only, in the title, in a later section, an attachment or a file name", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedTermNotes(db, u.id);
    for (const inc of [false, true]) {
      const any = hitsOf(await search(db, u.id, ["longword", "qx"], inc, { mode: "any" }));
      const body = (termHits: boolean[], rank: number) => ({ rank, titleHit: false, bodyHit: true, termHits });
      expect(any, `includeAttachments ${inc}`).toEqual({
        [n.both.id]: body([true, true], 4),
        [n.longOnly.id]: body([true, false], 9),
        [n.shortOnly.id]: body([false, true], 9),
        [n.titleShort.id]: { rank: 3, titleHit: true, bodyHit: true, termHits: [true, true] },
        [n.late.id]: body([true, true], 4),
        [n.attOnly.id]: inc ? body([true, true], 4) : body([true, false], 9),
        [n.refShort.id]: body([true, true], 4),
        [n.titleOnly.id]: { rank: 7, titleHit: true, bodyHit: false, termHits: [true, false] },
      });
      const all = idsOf(await search(db, u.id, ["longword", "qx"], inc, { mode: "all" }));
      const withBoth = [n.both, n.titleShort, n.late, n.refShort, ...(inc ? [n.attOnly] : [])].map(x => x.id).sort();
      expect(all, `includeAttachments ${inc}`).toEqual(withBoth);
    }
  });

  it("any mode with an absent short keyword: its term hit is false everywhere and it counts as missing", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedTermNotes(db, u.id);
    for (const inc of [false, true]) {
      const r = hitsOf(await search(db, u.id, ["longword", "qx", "qj"], inc, { mode: "any" }));
      expect(Object.values(r).every(h => h.termHits?.[2] === false), `includeAttachments ${inc}`).toBe(true);
      expect(r[n.both.id]).toEqual({ rank: 9, titleHit: false, bodyHit: true, termHits: [true, true, false] });
      expect(r[n.shortOnly.id]).toEqual({ rank: 14, titleHit: false, bodyHit: true, termHits: [false, true, false] });
      expect(r[n.titleOnly.id]).toEqual({ rank: 12, titleHit: true, bodyHit: false, termHits: [true, false, false] });
      expect(r[n.attOnly.id]!.termHits).toEqual([true, inc, false]);
      const bodyOnly = idsOf(await search(db, u.id, ["longword", "qx", "qj"], inc, { mode: "any", bodyOnly: true }));
      expect(bodyOnly).not.toContain(n.titleOnly.id);
      expect(bodyOnly).toHaveLength(7);
      expect((await search(db, u.id, ["qj", "zzabsentword"], inc, { mode: "any" })).rows).toEqual([]);
    }
  });
});

describe("visibility of attachment hits (includeAttachments: true)", () => {
  it("another user's note with matching attachment text is not returned; after unsharing it is gone", async () => {
    const { db } = await freshDb();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const n = await seedNote(db, { ownerId: alice.id }, { title: "a" });
    await seedAttachment(db, n.id, [{ number: 1, text: "privword inside" }]);
    expect((await search(db, bob.id, ["privword"], true)).rows).toEqual([]);
    await seedShare(db, n.id, bob.id, "viewer");
    expect(idsOf(await search(db, bob.id, ["privword"], true))).toEqual([n.id]);
    await db.delete(noteShares).where(and(eq(noteShares.noteId, n.id), eq(noteShares.userId, bob.id)));
    const r = await search(db, bob.id, ["privword"], true);
    expect(r.rows).toEqual([]);
    expect(r.matches).toEqual([]);
  });

  it("group member without read role does not see it", async () => {
    const { db } = await freshDb();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
    const n = await seedNote(db, { groupId: g.id }, { title: "g" });
    await seedAttachment(db, n.id, [{ number: 1, text: "groupword inside" }]);
    expect(idsOf(await search(db, bob.id, ["groupword"], true))).toEqual([n.id]);
    await setMemberRole(db, g.id, bob.id, await seedRole(db, g.id, "Blind", { canRead: false }));
    expect((await search(db, bob.id, ["groupword"], true)).rows).toEqual([]);
    expect((await search(db, bob.id, ["groupword", "zzznothing"], true, { mode: "any" })).rows).toEqual([]);
  });

  it("trashed note is not returned", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const n = await seedNote(db, { ownerId: u.id }, { title: "t" });
    await seedAttachment(db, n.id, [{ number: 1, text: "trashword inside" }]);
    expect(idsOf(await search(db, u.id, ["trashword"], true))).toEqual([n.id]);
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, n.id));
    expect((await search(db, u.id, ["trashword"], true)).rows).toEqual([]);
    expect((await search(db, u.id, ["trashword", "zzznothing"], true, { mode: "any" })).rows).toEqual([]);
  });

  it("matches never carry a file name of a note the caller cannot see", async () => {
    const { db } = await freshDb();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const mine = await seedNote(db, { ownerId: bob.id }, { title: "mine" });
    const mineUp = await seedAttachment(db, mine.id, [{ number: 1, text: "leakword here" }], { fileName: "bob.pdf" });
    const theirs = await seedNote(db, { ownerId: alice.id }, { title: "theirs" });
    await seedAttachment(db, theirs.id, [{ number: 1, text: "leakword there" }], { fileName: "alice-secret.pdf" });
    for (const terms of [["leakword"], ["leakword", "zzznothing"]]) {
      const r = await search(db, bob.id, terms, true, { mode: "any" });
      expect(idsOf(r)).toEqual([mine.id]);
      expect(r.matches.map(m => [m.note_id, m.source_id, m.att_name])).toEqual([[mine.id, mineUp, "bob.pdf"]]);
    }
  });

  it("a stale row whose upload belongs to another note yields no match", async () => {
    const { db } = await freshDb();
    const u = await seedUser(db);
    const a = await seedIndexedNote(db, { ownerId: u.id }, "a", [{ id: "p", text: "staleword in a" }]);
    const b = await seedNote(db, { ownerId: u.id }, { title: "b" });
    const bUp = await seedAttachment(db, b.id, [{ number: 1, text: "other text" }], { fileName: "b-only.pdf" });
    await db.insert(noteSearchSections).values({ noteId: a.id, sourceKind: ATTACHMENT_SOURCE, sourceId: bUp, sectionId: "p1", ord: 0, heading: "", body: "staleword in a stale row" });
    for (const terms of [["staleword"], ["staleword", "zzznothing"]]) {
      const r = await search(db, u.id, terms, true, { mode: "any" });
      expect(idsOf(r)).toEqual([a.id]);
      expect(matchesOf(r, a.id)).toEqual(["note:0"]);
      expect(r.matches.some(m => m.att_name === "b-only.pdf")).toBe(false);
    }
  });
});

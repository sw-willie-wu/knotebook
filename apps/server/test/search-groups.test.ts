import { performance } from "node:perf_hooks";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { SearchGroupDto, SearchGroupKind, SearchResultDto } from "@knotebook/shared";
import { groupMembers, noteReferences, notes, noteShares, tags } from "../src/db/schema.js";
import type { Db } from "../src/db/index.js";
import { searchGroups, searchPlaces, toSearchPlacesDto, decodePlacesCursor } from "../src/notes/search-groups.js";
import { SearchGate } from "../src/notes/search-gate.js";
import { buildCommonWordsProbe, buildFoundQuery } from "../src/notes/search-groups-sql.js";
import { SEARCH_GROUPS_TUNING } from "../src/notes/search-groups-tuning.js";
import { probeCjkTrigrams, setCjkYieldsTrigrams } from "../src/notes/search-sql.js";
import { runSearchGroupInTx, SearchAbandonedError, type SearchGroupsHooks, type SearchStep } from "../src/notes/tx/search-groups.js";
import { seedNoteTags } from "./bulk-transfer-helpers.js";
import { seedGroup, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { freshDb } from "./helpers.js";
import { referenceItem } from "./reference-text-helpers.js";
import { attachment, groupOf, groupsOf, idsOf, libraryFile, note, queryOf } from "./search-groups-helpers.js";

const byKind = (gs: SearchGroupDto[]) => Object.fromEntries(gs.map(g => [g.kind, g])) as Record<SearchGroupKind, SearchGroupDto>;
const as = <K extends SearchGroupKind>(r: SearchResultDto | undefined, kind: K) => {
  if (r?.kind !== kind) throw new Error(`expected ${kind}, got ${r?.kind}`);
  return r as Extract<SearchResultDto, { kind: K }>;
};
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

let db: Db;
let alice: string;
let bob: string;
beforeEach(async () => {
  ({ db } = await freshDb());
  setCjkYieldsTrigrams(await probeCjkTrigrams(db));
  alice = (await seedUser(db)).id;
  bob = (await seedUser(db)).id;
});

describe("who sees a note and its attachments", () => {
  const seen = async (userId: string) => {
    const g = byKind(await groupsOf(db, userId, "kestrel"));
    for (const kind of ["note", "attachment"] as const) expect(g[kind].total, kind).toBe(g[kind].results.length);
    return { notes: g.note.results.map(r => r.id), files: g.attachment.results.map(r => r.id) };
  };

  it("nobody but the owner until it is shared, and nobody again once it isn't", async () => {
    const n = await note(db, { ownerId: alice }, "kestrel", "kestrel text");
    const f = await attachment(db, n, alice, { name: "kestrel.pdf", pages: ["kestrel page"] });
    const admin = (await seedUser(db, { isAdmin: true })).id;
    expect(await seen(alice)).toEqual({ notes: [n], files: [f] });
    for (const other of [bob, admin]) expect(await seen(other)).toEqual({ notes: [], files: [] });
    await seedShare(db, n, bob, "viewer");
    expect(await seen(bob)).toEqual({ notes: [n], files: [f] });
    await db.delete(noteShares).where(eq(noteShares.noteId, n));
    expect(await seen(bob)).toEqual({ notes: [], files: [] });
  });

  it("nothing in the trash, for the owner either", async () => {
    const n = await note(db, { ownerId: alice }, "kestrel", "kestrel text");
    await attachment(db, n, alice, { name: "kestrel.pdf", pages: ["kestrel page"] });
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, n));
    expect(await seen(alice)).toEqual({ notes: [], files: [] });
  });

  it("group members who may read, until they leave the group or lose that right", async () => {
    const g = await seedGroup(db, "G", [{ userId: alice, role: "admin" }, { userId: bob, role: "member" }]);
    const n = await note(db, { groupId: g.id }, "kestrel", "kestrel text");
    const f = await attachment(db, n, alice, { name: "kestrel.pdf", pages: ["kestrel page"] });
    expect(await seen(bob)).toEqual({ notes: [n], files: [f] });
    await setMemberRole(db, g.id, bob, await seedRole(db, g.id, "reader", { canRead: true }));
    expect(await seen(bob)).toEqual({ notes: [n], files: [f] });
    await setMemberRole(db, g.id, bob, await seedRole(db, g.id, "manager", { canManageGroup: true }));
    expect(await seen(bob)).toEqual({ notes: [], files: [] });
    await setMemberRole(db, g.id, bob, g.memberRoleId);
    await db.delete(groupMembers).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, bob)));
    expect(await seen(bob)).toEqual({ notes: [], files: [] });
  });

  it("an attachment the note no longer shows isn't found, by name or text", async () => {
    const n = await note(db, { ownerId: alice }, "n", "nothing");
    await attachment(db, n, alice, { name: "kestrel.pdf", pages: ["kestrel page"], shown: false });
    const shown = await attachment(db, n, alice, { name: "kestrel 2.pdf" });
    expect(await idsOf(db, alice, "kestrel", "attachment")).toEqual([shown]);
  });

  it("an attachment listed by a note it doesn't belong to isn't found through that note", async () => {
    const hidden = await note(db, { ownerId: alice }, "hidden", "nothing");
    const f = await attachment(db, hidden, alice, { name: "kestrel.pdf", pages: ["kestrel page"] });
    const mine = await note(db, { ownerId: bob }, "mine", "nothing");
    await db.execute(sql`update note_search_state set upload_ids = array[${f}::uuid] where note_id = ${mine}`);
    expect(await idsOf(db, bob, "kestrel", "attachment")).toEqual([]);
    expect(await idsOf(db, alice, "kestrel", "attachment")).toEqual([f]);
  });
});

describe("who sees a library file", () => {
  const files = (userId: string) => idsOf(db, userId, "kestrel", "library");
  const file = (space: { ownerId: string } | { groupId: string }) => libraryFile(db, space, { name: "kestrel.pdf", pages: ["kestrel page"] });

  it("its owner, whether or not a note references it", async () => {
    const f = await file({ ownerId: alice });
    const admin = (await seedUser(db, { isAdmin: true })).id;
    expect(await files(alice)).toEqual([f]);
    for (const other of [bob, admin]) expect(await files(other)).toEqual([]);
    const r = as((await groupOf(db, alice, "kestrel", "library")).results[0], "library");
    expect(r).toMatchObject({ space: { kind: "personal" }, viaNote: null });
  });

  it("group members who may edit, or manage and read; a reader only what a note they can see references", async () => {
    const g = await seedGroup(db, "Drilling", [{ userId: alice, role: "admin" }, { userId: bob, role: "member" }]);
    const loose = await file({ groupId: g.id });
    const cited = await file({ groupId: g.id });
    const n = await note(db, { groupId: g.id }, "plan", "nothing");
    await referenceItem(db, n, cited);
    const both = [loose, cited].sort();
    expect((await files(bob)).sort()).toEqual(both);
    const inGroup = as((await groupOf(db, bob, "kestrel", "library")).results[0], "library");
    expect(inGroup).toMatchObject({ space: { kind: "group", id: g.id, name: "Drilling" }, viaNote: null });

    await setMemberRole(db, g.id, bob, await seedRole(db, g.id, "reader", { canRead: true }));
    expect(await files(bob)).toEqual([cited]);
    const viaNote = as((await groupOf(db, bob, "kestrel", "library")).results[0], "library");
    expect(viaNote.space).toBeNull();
    expect(viaNote.viaNote).toMatchObject({ id: n, title: "plan" });
    expect(viaNote.viaNote!.path).toMatch(new RegExp(`^/g/${g.id}/`));

    await setMemberRole(db, g.id, bob, await seedRole(db, g.id, "reading manager", { canRead: true, canManageGroup: true }));
    expect((await files(bob)).sort()).toEqual(both);
    await setMemberRole(db, g.id, bob, await seedRole(db, g.id, "blind manager", { canManageGroup: true }));
    expect(await files(bob)).toEqual([]);
    await setMemberRole(db, g.id, bob, g.memberRoleId);
    await db.delete(groupMembers).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, bob)));
    expect(await files(bob)).toEqual([]);
  });

  it("someone the note is shared with, until it is unshared, trashed or stops referencing the file", async () => {
    const f = await file({ ownerId: alice });
    await file({ ownerId: alice });
    const n = await note(db, { ownerId: alice }, "plan", "nothing");
    await referenceItem(db, n, f);
    expect(await files(bob)).toEqual([]);
    await seedShare(db, n, bob, "viewer");
    expect(await files(bob)).toEqual([f]);
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, n));
    expect(await files(bob)).toEqual([]);
    await db.update(notes).set({ deletedAt: null }).where(eq(notes.id, n));
    await db.delete(noteReferences).where(eq(noteReferences.noteId, n));
    expect(await files(bob)).toEqual([]);
    await referenceItem(db, n, f);
    await db.delete(noteShares).where(eq(noteShares.noteId, n));
    expect(await files(bob)).toEqual([]);
  });

  it("a reference from another space gives nothing away", async () => {
    const g = await seedGroup(db, "G", [{ userId: alice, role: "admin" }]);
    const groups = await seedGroup(db, "H", [{ userId: alice, role: "admin" }, { userId: bob, role: "member" }]);
    const inGroup = await file({ groupId: g.id });
    const personal = await file({ ownerId: alice });
    const shared = await note(db, { ownerId: alice }, "shared", "nothing");
    await seedShare(db, shared, bob, "viewer");
    await referenceItem(db, shared, inGroup);
    const elsewhere = await note(db, { groupId: groups.id }, "elsewhere", "nothing");
    await referenceItem(db, elsewhere, personal);
    await referenceItem(db, elsewhere, inGroup);
    expect(await files(bob)).toEqual([]);
    expect((await files(alice)).sort()).toEqual([inGroup, personal].sort());
  });

  it("the note named is the latest one the reader can see, never one they can't", async () => {
    const f = await file({ ownerId: alice });
    const [older, newer, secret] = [await note(db, { ownerId: alice }, "older", "x"), await note(db, { ownerId: alice }, "newer", "x"), await note(db, { ownerId: alice }, "secret", "x")];
    for (const n of [older, newer, secret]) await referenceItem(db, n, f);
    for (const n of [older, newer]) await seedShare(db, n, bob, "viewer");
    await db.update(notes).set({ updatedAt: minutesAgo(60) }).where(eq(notes.id, older));
    await db.update(notes).set({ updatedAt: minutesAgo(30) }).where(eq(notes.id, newer));
    const g = await groupOf(db, bob, "kestrel", "library");
    expect(g.total).toBe(1);
    expect(as(g.results[0], "library").viaNote).toMatchObject({ id: newer, title: "newer" });
    expect(JSON.stringify(g)).not.toContain("secret");
  });

  it("the note is named too when the file is someone's own and the reader is in a group", async () => {
    await seedGroup(db, "Drilling", [{ userId: bob, role: "member" }]);
    const f = await file({ ownerId: alice });
    const n = await note(db, { ownerId: alice }, "shared", "x");
    await referenceItem(db, n, f);
    await seedShare(db, n, bob, "viewer");
    expect(as((await groupOf(db, bob, "kestrel", "library")).results[0], "library")).toMatchObject({ id: f, space: null, viaNote: { id: n, title: "shared" } });
  });
});

describe("limited to a list of notes and files", () => {
  it("finds only what is on it, and names no note outside it", async () => {
    const listed = await note(db, { ownerId: alice }, "listed kestrel", "x");
    const outside = await note(db, { ownerId: alice }, "outside kestrel", "x");
    for (const n of [listed, outside]) await seedShare(db, n, bob, "viewer");
    const inListed = await attachment(db, listed, alice, { name: "kestrel a.pdf" });
    await attachment(db, outside, alice, { name: "kestrel b.pdf" });
    const [x, y, unlisted] = [await libraryFile(db, { ownerId: alice }, { name: "kestrel x.pdf" }), await libraryFile(db, { ownerId: alice }, { name: "kestrel y.pdf" }), await libraryFile(db, { ownerId: alice }, { name: "kestrel z.pdf" })];
    await referenceItem(db, outside, x);
    await referenceItem(db, listed, y);
    await referenceItem(db, listed, unlisted);
    const own = await libraryFile(db, { ownerId: bob }, { name: "kestrel own.pdf" });
    await libraryFile(db, { ownerId: bob }, { name: "kestrel own 2.pdf" });

    const within = { noteIds: [listed], itemIds: [x, y, own] };
    const got = byKind(await groupsOf(db, bob, "kestrel", { within }));
    expect(got.note.results.map(r => r.id)).toEqual([listed]);
    expect(got.attachment.results.map(r => r.id)).toEqual([inListed]);
    expect(got.library.results.map(r => r.id).sort()).toEqual([y, own].sort());
    expect([got.note.total, got.attachment.total, got.library.total]).toEqual([1, 1, 2]);
    expect(JSON.stringify(got)).not.toContain(outside);
    expect(JSON.stringify(got)).not.toContain("outside");
    const empty = byKind(await groupsOf(db, bob, "kestrel", { within: { noteIds: [], itemIds: [] } }));
    expect([empty.note.total, empty.attachment.total, empty.library.total]).toEqual([0, 0, 0]);
  });
});

describe("tags", () => {
  it("files are those of the notes with every tag; an unreferenced library file isn't listed", async () => {
    const [tagged, half, plain] = [await note(db, { ownerId: alice }, "kestrel 1", "x"), await note(db, { ownerId: alice }, "kestrel 2", "x"), await note(db, { ownerId: alice }, "kestrel 3", "x")];
    await seedNoteTags(db, tagged, ["ops", "draft"], alice);
    await seedNoteTags(db, half, ["ops"], alice);
    const tagIds = (await db.select({ id: tags.id }).from(tags)).map(t => t.id);
    expect(tagIds).toHaveLength(2);
    const f = await attachment(db, tagged, alice, { name: "kestrel.pdf" });
    await attachment(db, plain, alice, { name: "kestrel.pdf" });
    const cited = await libraryFile(db, { ownerId: alice }, { name: "kestrel.pdf" });
    await referenceItem(db, tagged, cited);
    await libraryFile(db, { ownerId: alice }, { name: "kestrel loose.pdf" });
    const got = byKind(await groupsOf(db, alice, "kestrel", { tagIds }));
    expect(got.note.results.map(r => r.id)).toEqual([tagged]);
    expect(got.attachment.results.map(r => r.id)).toEqual([f]);
    expect(got.library.results.map(r => r.id)).toEqual([cited]);
    expect(as(got.library.results[0], "library")).toMatchObject({ space: { kind: "personal" }, viaNote: null });
    expect(got.library.total).toBe(1);
  });
});

describe("what counts as a match", () => {
  it("each document answers for itself: needed words split between a note and its file match neither", async () => {
    const n = await note(db, { ownerId: alice }, "drilling", "mud");
    await attachment(db, n, alice, { name: "log.pdf", pages: ["gravel"] });
    expect(await idsOf(db, alice, "+drilling +mud", "note")).toEqual([n]);
    for (const kind of ["note", "attachment"] as const) expect(await idsOf(db, alice, "+drilling +gravel", kind)).toEqual([]);
  });

  it("one plain word is enough, and each document says which it has", async () => {
    const n = await note(db, { ownerId: alice }, "Drilling", "mud");
    const f = await attachment(db, n, alice, { name: "log.pdf", pages: ["gravel", "Mud"] });
    await note(db, { ownerId: alice }, "other", "sand");
    const got = byKind(await groupsOf(db, alice, "drilling GRAVEL Mud"));
    expect(got.note.results.map(r => [r.id, r.words, r.placeCount])).toEqual([[n, ["drilling", "Mud"], 1]]);
    expect(got.attachment.results.map(r => [r.id, r.words, r.placeCount])).toEqual([[f, ["GRAVEL", "Mud"], 2]]);
    expect((await groupOf(db, alice, "mud intitle:drilling intitle:mud OR rill", "note")).results[0]!.words.sort()).toEqual(["drilling", "mud", "rill"]);
  });

  it("with a needed word the plain ones only move a document up", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    const both = await attachment(db, n, alice, { name: "a.pdf", pages: ["mud", "gravel"], at: minutesAgo(9) });
    const needed = await attachment(db, n, alice, { name: "b.pdf", pages: ["mud"] });
    await attachment(db, n, alice, { name: "gravel.pdf", pages: ["gravel"] });
    expect(await idsOf(db, alice, "+mud gravel", "attachment")).toEqual([both, needed]);
    expect(await idsOf(db, alice, "+mud +gravel", "attachment")).toEqual([both]);
    expect((await groupOf(db, alice, "+mud gravel", "attachment")).results[0]!.placeCount).toBe(2);
  });

  it("a single character beside other words finds nothing by itself and makes no places, but counts where it stands", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    const plain = await attachment(db, n, alice, { name: "a.pdf", pages: ["泥漿", "水"] });
    const beside = await attachment(db, n, alice, { name: "b.pdf", pages: ["水 泥漿", "水", "水"], at: minutesAgo(9) });
    const named = await attachment(db, n, alice, { name: "水.pdf", pages: ["泥漿"], at: minutesAgo(20) });
    const only = await attachment(db, n, alice, { name: "c.pdf", pages: ["水"] });
    await attachment(db, n, alice, { name: "水 d.pdf" });
    const g = await groupOf(db, alice, "水 泥漿", "attachment");
    expect(g.results.map(r => [r.id, r.words, r.placeCount])).toEqual([[named, ["泥漿", "水"], 1], [beside, ["泥漿", "水"], 1], [plain, ["泥漿"], 1]]);
    expect(g.results.map(r => r.places.map(p => p.sectionId))).toEqual([["p1"], ["p1"], ["p1"]]);
    expect(g.total).toBe(3);
    expect(await idsOf(db, alice, "水", "attachment")).toContain(only);
    expect(await idsOf(db, alice, "泥漿 水 -水", "attachment")).toEqual([]);
  });

  it("words of one file may be on different pages or in its name", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    const f = await attachment(db, n, alice, { name: "drilling.pdf", pages: ["mud", "gravel"] });
    expect(await idsOf(db, alice, "+drilling +mud +gravel", "attachment")).toEqual([f]);
    expect(await idsOf(db, alice, "+drilling +mud +sand", "attachment")).toEqual([]);
    expect(await idsOf(db, alice, "sand OR mud", "attachment")).toEqual([f]);
  });

  it("an excluded word rules a document out by its name or any page, and only that document", async () => {
    const n = await note(db, { ownerId: alice }, "n", "mud");
    const keep = await attachment(db, n, alice, { name: "a.pdf", pages: ["mud", "plain"] });
    await attachment(db, n, alice, { name: "b.pdf", pages: ["mud", "draft"] });
    await attachment(db, n, alice, { name: "draft.pdf", pages: ["mud"] });
    const byTitle = await attachment(db, n, alice, { name: "c.pdf", pages: ["mud", "sketch"] });
    expect(await idsOf(db, alice, "mud -draft -sketch", "attachment")).toEqual([keep]);
    expect((await idsOf(db, alice, "mud -draft -intitle:sketch", "attachment")).sort()).toEqual([keep, byTitle].sort());
    expect(await idsOf(db, alice, "mud -draft", "note")).toEqual([n]);
  });

  it("a file without a name is found by its text, sorts below a name match, and survives an exclusion", async () => {
    const named = await libraryFile(db, { ownerId: alice }, { name: "mud.pdf", at: minutesAgo(90) });
    const nameless = await libraryFile(db, { ownerId: alice }, { name: null, pages: ["mud", "mud"] });
    const n = await note(db, { ownerId: alice }, "n", "x");
    const upload = await attachment(db, n, alice, { name: null, pages: ["mud"] });
    expect(await idsOf(db, alice, "mud", "library")).toEqual([named, nameless]);
    expect(await idsOf(db, alice, "mud -draft", "library")).toEqual([named, nameless]);
    expect(await idsOf(db, alice, "mud -draft", "attachment")).toEqual([upload]);
    const r = as((await groupOf(db, alice, "mud", "attachment")).results[0], "attachment");
    expect(r).toMatchObject({ nameMatched: false, name: `${upload}.pdf` });
    const paged = await groupOf(db, alice, "mud", "library", { limit: 1 });
    expect((await groupOf(db, alice, "mud", "library", { limit: 1, cursor: paged.nextCursor! })).results.map(x => x.id)).toEqual([nameless]);
  });

  it("intitle: looks at titles and file names only, and reads no text", async () => {
    const n = await note(db, { ownerId: alice }, "mud plan", "x");
    await note(db, { ownerId: alice }, "other", "mud");
    const f = await attachment(db, n, alice, { name: "mud.pdf", pages: ["mud"] });
    await attachment(db, n, alice, { name: "x.pdf", pages: ["mud"] });
    const steps: SearchStep[] = [];
    const got = byKind(await groupsOf(db, alice, "intitle:mud", { hooks: { beforeStatement: async (_tx, step) => void steps.push(step) } }));
    expect(got.note.results.map(r => r.id)).toEqual([n]);
    expect(got.attachment.results.map(r => [r.id, r.nameMatched, r.placeCount, r.places.length])).toEqual([[f, true, 0, 0]]);
    expect(steps).not.toContain("places");
    expect(got.attachment.timedOut).toBeUndefined();
  });

  it("% and _ stand for themselves, in names and in text of either length", async () => {
    const percent = await note(db, { ownerId: alice }, "x", "at 100% load");
    const under = await note(db, { ownerId: alice }, "z", "call snake_case and a_b");
    await note(db, { ownerId: alice }, "y", "at 1000 load");
    await note(db, { ownerId: alice }, "w", "call snakeXcase and aXb");
    expect(await idsOf(db, alice, "100%", "note")).toEqual([percent]);
    expect(await idsOf(db, alice, "a_b", "note")).toEqual([under]);
    expect(await idsOf(db, alice, "snake_case", "note")).toEqual([under]);
    const f = await libraryFile(db, { ownerId: alice }, { name: "a_b 100%.pdf" });
    await libraryFile(db, { ownerId: alice }, { name: "aXb 1000.pdf" });
    expect(await idsOf(db, alice, "+a_b +100%", "library")).toEqual([f]);
  });

  it("names made up for pasted pictures don't match, but their text does", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    for (const name of ["image.png", "pasted-image-3.png", "pasted-image-4"]) await attachment(db, n, alice, { name, mime: "image/png" });
    const read = await attachment(db, n, alice, { name: "pasted-image-5.png", mime: "image/png", pages: ["an image of mud"], source: "ocr" });
    const given = await attachment(db, n, alice, { name: "my pasted-image-3.png", mime: "image/png" });
    expect((await idsOf(db, alice, "image", "attachment")).sort()).toEqual([read, given].sort());
    expect(await idsOf(db, alice, "pasted", "attachment")).toEqual([given]);
    expect(await idsOf(db, alice, "filetype:png", "attachment")).toEqual([given]);
    expect(await idsOf(db, alice, "filetype:png mud", "attachment")).toEqual([read]);
    const place = as((await groupOf(db, alice, "mud", "attachment")).results[0], "attachment").places[0]!;
    expect(place).toEqual({ sectionId: "p1", heading: null, part: { kind: "page", number: 1 }, snippet: "an image of mud", machineRecognized: true });
  });

  it("without text extraction only file names are compared, and that isn't running out of time", async () => {
    const n = await note(db, { ownerId: alice }, "n", "mud");
    const f = await attachment(db, n, alice, { name: "mud.pdf", pages: ["mud"] });
    await attachment(db, n, alice, { name: "x.pdf", pages: ["mud"] });
    const item = await libraryFile(db, { ownerId: alice }, { name: "mud.pdf", pages: ["mud"] });
    await libraryFile(db, { ownerId: alice }, { name: "y.pdf", pages: ["mud"] });
    const got = byKind(await groupsOf(db, alice, "mud", { fileText: false }));
    expect(got.note.results.map(r => [r.id, r.placeCount])).toEqual([[n, 1]]);
    expect(got.attachment.results.map(r => [r.id, r.placeCount])).toEqual([[f, 0]]);
    expect(got.library.results.map(r => [r.id, r.placeCount])).toEqual([[item, 0]]);
    expect([got.attachment.timedOut, got.library.timedOut]).toEqual([undefined, undefined]);
  });
});

describe("filetype:", () => {
  it("goes by the extension or the format, newest first when it stands alone", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    const pdf = await attachment(db, n, alice, { name: "a.PDF", at: minutesAgo(3) });
    const nameless = await attachment(db, n, alice, { name: "scan", at: minutesAgo(2) });
    const jpeg = await attachment(db, n, alice, { name: "b.jpeg", mime: "image/jpeg", at: minutesAgo(1) });
    await attachment(db, n, alice, { name: null });
    expect(await idsOf(db, alice, "filetype:pdf", "attachment")).toEqual([nameless, pdf]);
    expect(await idsOf(db, alice, "filetype:jpg", "attachment")).toEqual([jpeg]);
    expect(await idsOf(db, alice, "filetype:jpg filetype:pdf", "attachment")).toEqual([jpeg, nameless, pdf]);
    expect(await idsOf(db, alice, "filetype:pdf -filetype:jpg scan", "attachment")).toEqual([nameless]);
    expect(await idsOf(db, alice, "a -filetype:pdf", "attachment")).toEqual([]);
  });

  it("tells one kind of plain text from another by its name", async () => {
    const file = (name: string) => libraryFile(db, { ownerId: alice }, { name, mime: "text/plain" });
    const [py, log, txt, readme] = [await file("run.py"), await file("run.log"), await file("run.txt"), await file("README")];
    expect(await idsOf(db, alice, "filetype:py", "library")).toEqual([py]);
    expect(await idsOf(db, alice, "filetype:log", "library")).toEqual([log]);
    expect((await idsOf(db, alice, "filetype:txt", "library")).sort()).toEqual([txt, readme].sort());
    expect((await idsOf(db, alice, "run -filetype:py", "library")).sort()).toEqual([log, txt].sort());
  });
});

describe("order, totals and pages", () => {
  it("more different words first, then name matches, then more places, then the newest", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    const f = (name: string, pages: string[], age: number) => attachment(db, n, alice, { name, pages, at: minutesAgo(age) });
    const oneOld = await f("a.pdf", ["mud"], 50);
    const oneNew = await f("b.pdf", ["mud"], 10);
    const threePlaces = await f("c.pdf", ["mud", "mud", "mud"], 60);
    const twoWords = await f("d.pdf", ["mud gravel"], 70);
    const named = await f("gravel.pdf", [], 80);
    expect(await idsOf(db, alice, "mud OR gravel", "attachment")).toEqual([twoWords, named, threePlaces, oneNew, oneOld]);
  });

  it("80 documents over three pages: the total stays 80, none is repeated or left out", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    const at = minutesAgo(5);
    const want: string[] = [];
    // Many ties, so the last keys of the order have to carry the page break.
    for (let i = 0; i < 80; i += 1) want.push(await attachment(db, n, alice, { name: i % 7 === 0 ? `mud ${i}.pdf` : null, pages: Array.from({ length: i % 3 }, () => "mud").concat(i % 7 === 0 ? [] : ["mud"]), at }));
    const got: string[] = [];
    const totals: number[] = [];
    let cursor: string | null = null;
    do {
      const g: SearchGroupDto = await groupOf(db, alice, "mud", "attachment", { limit: 30, ...(cursor === null ? {} : { cursor }) });
      got.push(...g.results.map(r => r.id));
      totals.push(g.total);
      cursor = g.nextCursor;
    } while (cursor !== null);
    expect(totals).toEqual([80, 80, 80]);
    expect(got).toHaveLength(80);
    expect([...got].sort()).toEqual([...want].sort());
    expect(got.slice(0, 50)).toEqual((await groupOf(db, alice, "mud", "attachment", { limit: 50 })).results.map(r => r.id));
  });

  it("times that differ by microseconds don't lose a document between pages", async () => {
    const ids = [await note(db, { ownerId: alice }, "mud", "x"), await note(db, { ownerId: alice }, "mud", "x"), await note(db, { ownerId: alice }, "mud", "x")];
    for (const [i, id] of ids.entries()) await db.execute(sql`update notes set updated_at = ${`2026-01-01T00:00:00.00000${i + 1}Z`}::timestamptz where id = ${id}`);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 3; i += 1) {
      const g = await groupOf(db, alice, "mud", "note", { limit: 1, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...g.results.map(r => r.id));
      cursor = g.nextCursor ?? undefined;
    }
    expect(seen).toEqual([...ids].reverse());
    expect(cursor).toBeUndefined();
  });
});

describe("places", () => {
  const places = (userId: string, q: string, kind: SearchGroupKind, id: string, cursor: string | null, limit = 20) => {
    const key = { query: queryOf(q), fileText: true };
    return searchPlaces(db, new SearchGate({ concurrency: 1, perUser: 1, waitMs: 1_000 }), { scope: { userId, tagIds: [] }, query: key.query, kind, id, limit, fileText: true, afterOrd: cursor === null ? null : decodePlacesCursor(cursor, key, kind, id), tuning: SEARCH_GROUPS_TUNING })
      .then(f => (f.kind === "not_found" ? f.kind : toSearchPlacesDto(key, kind, id, f, cursor)));
  };

  it("three in reading order with the count of all, and the rest through the cursor", async () => {
    const f = await libraryFile(db, { ownerId: alice }, { name: "x.pdf", pages: ["mud 1", "no", "mud 3", "gravel 4", "mud 5", "mud 6", "draft"] });
    const r = (await groupOf(db, alice, "mud OR gravel -sand", "library")).results[0]!;
    expect(r.id).toBe(f);
    expect(r.placeCount).toBe(5);
    expect(r.places.map(p => [p.sectionId, p.snippet])).toEqual([["p1", "mud 1"], ["p3", "mud 3"], ["p4", "gravel 4"]]);
    const rest = await places(alice, "mud OR gravel -sand", "library", f, r.nextPlaces, 1);
    if (rest === "not_found") throw new Error(rest);
    expect(rest.places.map(p => p.sectionId)).toEqual(["p5"]);
    const last = await places(alice, "mud OR gravel -sand", "library", f, rest.nextCursor, 1);
    expect(last).toMatchObject({ places: [{ sectionId: "p6" }], nextCursor: null });
    const few = (await groupOf(db, alice, "gravel", "library")).results[0]!;
    expect([few.placeCount, few.nextPlaces]).toEqual([1, null]);
  });

  it("a page with nothing but an excluded or title-only word is no place", async () => {
    const n = await note(db, { ownerId: alice }, "plan", "mud", "plan", "mud again");
    const r = as((await groupOf(db, alice, "mud intitle:plan", "note")).results[0], "note");
    expect([r.id, r.placeCount, r.places.map(p => [p.sectionId, p.heading])]).toEqual([n, 2, [["h0", "part 0"], ["h2", "part 2"]]]);
  });

  it("the snippet surrounds the first hit whatever the case or script", async () => {
    await note(db, { ownerId: alice }, "n", `${"前".repeat(300)}泥漿比重${"後".repeat(300)}`, `${"a ".repeat(200)}DEPLOY now`, "Café crème");
    const snippet = async (q: string) => (await groupOf(db, alice, q, "note")).results[0]!.places[0]!.snippet;
    expect(await snippet("泥漿")).toMatch(/^…前+泥漿比重後+…$/);
    expect(await snippet("deploy")).toMatch(/^…a .*DEPLOY now$/);
    expect(await snippet("CAFÉ")).toContain("Café crème");
  });

  it("of a document the reader can't see are not found, like those of one that doesn't exist", async () => {
    const n = await note(db, { ownerId: alice }, "n", "mud");
    const f = await attachment(db, n, alice, { name: "a.pdf", pages: ["mud"] });
    const hiddenUpload = await attachment(db, n, alice, { name: "b.pdf", pages: ["mud"], shown: false });
    const item = await libraryFile(db, { ownerId: alice }, { name: "a.pdf", pages: ["mud"] });
    for (const [kind, id] of [["note", n], ["attachment", f], ["library", item]] as const) {
      expect(await places(alice, "mud", kind, id, null), kind).toMatchObject({ places: [{ snippet: expect.stringContaining("mud") }], nextCursor: null });
      expect(await places(bob, "mud", kind, id, null), kind).toBe("not_found");
    }
    expect(await places(alice, "mud", "attachment", hiddenUpload, null)).toBe("not_found");
    expect(await places(alice, "mud", "attachment", item, null)).toBe("not_found");
  });
});

describe("the two ways of reading text", () => {
  it("find the same documents with the same counts", async () => {
    const n = await note(db, { ownerId: alice }, "n", "資料庫設計 Deploy");
    for (const pages of [["Deploy the 資料庫", "deploy"], ["DEPLOY"], ["資料庫設計", "100% résumé"], ["RÉSUMÉ deploy_x"], ["nothing"]]) {
      await attachment(db, n, alice, { name: "f.pdf", pages });
      await libraryFile(db, { ownerId: alice }, { name: "f.pdf", pages });
    }
    for (const q of ["deploy", "資料庫", "résumé", "100%", "deploy résumé", "+deploy +資料庫", "+deploy 資料庫", "deploy 資 x", "資料庫 -deploy", "deploy_x"]) {
      for (const kind of ["note", "attachment", "library"] as const) {
        const rows = async (path: "index" | "scan") =>
          (await db.execute(buildFoundQuery(db, { kind, scope: { userId: alice, tagIds: [] }, query: queryOf(q), text: true, path, after: null, limit: 50 }))).rows;
        const scanned = await rows("scan");
        expect(await rows("index"), `${q} ${kind}`).toEqual(scanned);
        if (kind !== "note") expect(scanned.length, `${q} ${kind}`).toBeGreaterThan(0);
      }
    }
  });

  it("words in most of what the reader can see are common, rare ones aren't, whatever is in the rest, and running out of time does no harm", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    await attachment(db, n, alice, { name: "f.pdf", pages: ["deploy", "deploy", "deploy kafka", "deploy", "x", "x", "x", "x"] });
    await attachment(db, await note(db, { ownerId: bob }, "n", "x"), bob, { name: "f.pdf", pages: Array.from({ length: 20 }, () => "kafka") });
    const common = async (q: string, scanShare: number) =>
      (await db.execute<{ common: boolean }>(buildCommonWordsProbe(db, { kind: "attachment", scope: { userId: alice, tagIds: [] }, query: queryOf(q), scanShare, sampleBlocks: 200 }))).rows[0]!.common;
    expect([await common("deploy", 0.4), await common("kafka", 0.4), await common("deploy", 0.6)]).toEqual([true, false, false]);
    const g = await groupOf(db, alice, "deploy", "attachment", { tuning: { probeMs: 150 }, hooks: { beforeStatement: async (tx, step) => void (step === "probe" && (await tx.execute(sql`select pg_sleep(5)`))) } });
    expect(g).toMatchObject({ total: 1 });
    expect(g.timedOut).toBeUndefined();
  });
});

describe("time limits", () => {
  const slow = (seconds: number, when: (step: SearchStep, kind: SearchGroupKind) => boolean, seen: string[] = []): SearchGroupsHooks => ({
    beforeStatement: async (tx, step, kind) => {
      seen.push(`${kind}:${step}`);
      if (when(step, kind)) await tx.execute(sql`select pg_sleep(${seconds})`);
    },
  });
  const tuning = { groupMs: 600, requestMs: 5_000, fileNamesMs: 1_000, minStatementMs: 20 };
  const scene = async () => {
    const n = await note(db, { ownerId: alice }, "mud", "mud");
    const f = await attachment(db, n, alice, { name: "mud.pdf", pages: ["mud"] });
    await attachment(db, n, alice, { name: "x.pdf", pages: ["mud"] });
    const item = await libraryFile(db, { ownerId: alice }, { name: "y.pdf", pages: ["mud"] });
    return { n, f, item };
  };

  it("a kind that runs out of time lists the file names that match, and the other kinds are searched in full", async () => {
    const { n, f, item } = await scene();
    const got = await groupsOf(db, alice, "mud", { tuning, hooks: slow(3, (step, kind) => kind === "library" && step === "list") });
    expect(got).toHaveLength(3);
    const k = byKind(got);
    expect(k.note.results.map(r => r.id)).toEqual([n]);
    expect(k.library).toEqual({ kind: "library", total: 0, results: [], nextCursor: null, timedOut: true });
    expect(k.attachment.total).toBe(2);
    expect(k.attachment.timedOut).toBeUndefined();
    const other = byKind(await groupsOf(db, alice, "mud", { tuning, hooks: slow(3, (step, kind) => kind === "attachment" && step === "list") }));
    expect(other.attachment).toMatchObject({ total: 1, timedOut: true, results: [{ id: f, nameMatched: true, places: [], placeCount: 0 }] });
    expect(other.library.results.map(r => r.id)).toEqual([item]);
  });

  it("a note search that runs out of time lists nothing; so do file names that do", async () => {
    await scene();
    const got = byKind(await groupsOf(db, alice, "mud", { tuning: { ...tuning, fileNamesMs: 300 }, hooks: slow(3, () => true) }));
    for (const kind of ["note", "library", "attachment"] as const) expect(got[kind]).toEqual({ kind, total: 0, results: [], nextCursor: null, timedOut: true });
  });

  it("a kind's list and places share one limit", async () => {
    await scene();
    const started = Date.now();
    const g = await groupOf(db, alice, "mud", "attachment", { tuning: { ...tuning, groupMs: 1_000 }, hooks: slow(0.7, step => step === "list" || step === "places") });
    expect(g.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("a kind that is slow holds up no other", async () => {
    await scene();
    const arrived: SearchGroupKind[] = [];
    const got = byKind(await groupsOf(db, alice, "mud", { onKind: k => arrived.push(k), hooks: slow(1.5, (step, kind) => kind === "library" && step === "list") }));
    expect(arrived).toHaveLength(3);
    expect(arrived[2]).toBe("library");
    expect([got.note.total, got.attachment.total, got.library.total]).toEqual([1, 2, 1]);
  });

  it("with one place at a time the kinds run one after another, notes first", async () => {
    await scene();
    const seen: string[] = [];
    await groupsOf(db, alice, "mud", { places: 1, hooks: slow(0, () => false, seen) });
    expect([...new Set(seen.map(s => s.split(":")[0]))]).toEqual(["note", "library", "attachment"]);
  });

  it("a kind that still waits for its place when the request's time is up is given up on, not the others", async () => {
    await scene();
    // Not a statement: those end by themselves in time for the next kind.
    const hooks: SearchGroupsHooks = { beforeStatement: (_tx, _step, kind) => new Promise(resolve => setTimeout(resolve, kind === "library" ? 1_500 : 0)) };
    const got = byKind(await groupsOf(db, alice, "mud", { places: 1, tuning: { groupMs: 700, requestMs: 700, fileNamesMs: 100, minStatementMs: 20 }, hooks }));
    expect(got.note.total).toBe(1);
    expect(got.attachment).toEqual({ kind: "attachment", total: 0, results: [], nextCursor: null, timedOut: true });
  });

  it("the whole request has a limit, with time kept for the file names of every kind", async () => {
    const { f } = await scene();
    const seen: string[] = [];
    const got = byKind(await groupsOf(db, alice, "mud", {
      places: 1, tuning: { groupMs: 3_000, requestMs: 3_000, fileNamesMs: 700, minStatementMs: 20 },
      hooks: slow(5, (step, kind) => step === "list" && kind === "library", seen),
    }));
    expect(got.library.timedOut).toBe(true);
    expect(got.attachment.results.map(r => r.id)).toContain(f);
    expect(seen.filter(s => s.startsWith("library"))).toEqual(["library:probe", "library:list", "library:names"]);
  });

  it("the limits end with the transaction", async () => {
    await scene();
    await groupsOf(db, alice, "mud");
    const left = async (name: string) => (await db.execute<{ v: string }>(sql`select current_setting(${name}) as v`)).rows[0]!.v;
    expect([await left("statement_timeout"), await left("work_mem"), await left("jit")]).toEqual(["0", "4MB", "on"]);
  });

  it("another error is that kind's alone and isn't taken for running out of time; when every kind has one the search fails", async () => {
    await scene();
    const failing = (which: SearchGroupKind[]): SearchGroupsHooks => ({ beforeStatement: async (tx, _step, kind) => void (which.includes(kind) && (await tx.execute(sql`select 1/0`))) });
    const got = byKind(await groupsOf(db, alice, "mud", { hooks: failing(["note", "library"]) }));
    for (const kind of ["note", "library"] as const) expect(got[kind]).toEqual({ kind, total: 0, results: [], nextCursor: null, failed: true });
    expect(got.attachment.total).toBe(2);
    const arrived: SearchGroupKind[] = [];
    await expect(groupsOf(db, alice, "mud", { hooks: failing(["note", "library", "attachment"]), onKind: k => arrived.push(k) })).rejects.toThrow();
    expect(arrived).toEqual([]);
  });

  it("once the reader is gone no further statement is run", async () => {
    await scene();
    const gone = new AbortController();
    const seen: string[] = [];
    const run = groupsOf(db, alice, "mud", { places: 1, signal: gone.signal, hooks: slow(0, () => false, seen), onKind: () => gone.abort() });
    await expect(run).rejects.toBeInstanceOf(SearchAbandonedError);
    expect(new Set(seen.map(s => s.split(":")[0]))).toEqual(new Set(["note"]));
  });

  it("a reader who left before the first statement has none run", async () => {
    await scene();
    const seen: string[] = [];
    const run = db.transaction(tx => runSearchGroupInTx(tx, {
      kind: "note", scope: { userId: alice, tagIds: [] }, query: queryOf("mud"), limit: 10, fileText: true, cursor: null, tuning: SEARCH_GROUPS_TUNING,
      requestEnd: performance.now() + 15_000, reservedMs: 0, statement: { pid: null, running: false, cancelling: null }, signal: AbortSignal.abort(),
      hooks: slow(0, () => false, seen),
    }));
    await expect(run).rejects.toBeInstanceOf(SearchAbandonedError);
    expect(seen).toEqual([]);
  });

  it("when no kind gets a turn in time the search is refused, and nothing is handed out", async () => {
    await scene();
    const gate = new SearchGate({ concurrency: 1, perUser: 1, waitMs: 50 });
    const release = await gate.acquire(bob);
    const arrived: SearchGroupKind[] = [];
    const run = searchGroups(db, {
      scope: { userId: alice, tagIds: [] }, query: queryOf("mud"), kinds: ["note", "attachment", "library"], limit: 10, fileText: true, cursor: null, tuning: SEARCH_GROUPS_TUNING,
      gate, onGroup: kind => arrived.push(kind), onError: kind => arrived.push(kind),
    });
    await expect(run).rejects.toMatchObject({ name: "SearchGateError", reason: "wait_timeout" });
    expect([arrived, gate.queued, gate.running]).toEqual([[], 0, 1]);
    release();
    expect(gate.running).toBe(0);
  });

  it("a statement still running when the reader leaves is cancelled", async () => {
    await scene();
    const gone = new AbortController();
    const seen: string[] = [];
    const run = groupsOf(db, alice, "mud", { signal: gone.signal, hooks: slow(60, step => step === "list", seen) });
    const refused = expect(run).rejects.toBeInstanceOf(SearchAbandonedError);
    const sleeping = async () => (await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and state = 'active' and query like '%pg_sleep%' and pid <> pg_backend_pid()`)).rows[0]!.n;
    await expect.poll(sleeping, { timeout: 10_000 }).toBe(3);
    const started = Date.now();
    gone.abort();
    await refused;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await sleeping()).toBe(0);
    expect(seen.filter(s => !s.endsWith(":probe")).sort()).toEqual(["attachment:list", "library:list", "note:list"]);
  });

  it("35 file names over two pages stay on the list of names, without trying the text again", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    const want: string[] = [];
    for (let i = 0; i < 35; i += 1) want.push(await attachment(db, n, alice, { name: `mud ${i}.pdf`, pages: i % 2 === 0 ? ["mud", "mud"] : [] }));
    const seen: string[] = [];
    const hooks = slow(3, step => step === "list", seen);
    const first = await groupOf(db, alice, "mud", "attachment", { limit: 20, tuning, hooks });
    expect([first.total, first.results.length, first.timedOut]).toEqual([35, 20, true]);
    seen.length = 0;
    const second = await groupOf(db, alice, "mud", "attachment", { limit: 20, tuning, hooks, cursor: first.nextCursor! });
    expect(seen).toEqual(["attachment:names"]);
    expect(second).toMatchObject({ total: 35, timedOut: true, nextCursor: null });
    const got = [...first.results, ...second.results].map(r => r.id);
    expect(got).toHaveLength(35);
    expect(got.sort()).toEqual(want.sort());
  });

  it("a later page that runs out of time gives its cursor back, and the same request then goes on", async () => {
    const n = await note(db, { ownerId: alice }, "n", "x");
    for (let i = 0; i < 5; i += 1) await attachment(db, n, alice, { name: `mud ${i}.pdf`, pages: ["mud"] });
    const first = await groupOf(db, alice, "mud", "attachment", { limit: 3 });
    const failed = await groupOf(db, alice, "mud", "attachment", { limit: 3, cursor: first.nextCursor!, tuning, hooks: slow(3, step => step === "list") });
    expect(failed).toEqual({ kind: "attachment", total: 0, results: [], nextCursor: first.nextCursor, timedOut: true });
    const again = await groupOf(db, alice, "mud", "attachment", { limit: 3, cursor: failed.nextCursor! });
    expect(new Set([...first.results, ...again.results].map(r => r.id)).size).toBe(5);
    expect(again.nextCursor).toBeNull();
  });
});

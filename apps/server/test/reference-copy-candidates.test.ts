import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/index.js";
import { loadCopyCandidates, type CopyCandidate } from "../src/references/copy-candidates.js";
import { insertLibraryFile } from "./extraction-helpers.js";
import { seedGroup, seedNote, seedRole, seedUser, setMemberRole } from "./group-helpers.js";
import { freshDb } from "./helpers.js";
import { referenceItem } from "./reference-text-helpers.js";
import { seedSpaceItem } from "./storage-helpers.js";

const statesByItem = (rows: readonly CopyCandidate[]) => Object.fromEntries(rows.map(r => [r.itemId, r.state]));

async function noteWith(db: Db, owner: { ownerId: string } | { groupId: string }, itemIds: readonly string[]): Promise<string> {
  const note = await seedNote(db, owner);
  for (const id of itemIds) await referenceItem(db, note.id, id);
  return note.id;
}

describe("loadCopyCandidates", () => {
  it("a person's own library items are copied, with everything a copy needs to know about them", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const group = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const file = await insertLibraryFile(db, { ownerId: alice.id }, { size: 77, fileName: "a.pdf" });
    const link = await seedSpaceItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/" });
    const other = await seedNote(db, { ownerId: alice.id });
    const note = await noteWith(db, { ownerId: alice.id }, [file, link]);
    await db.$client.query("insert into note_references (note_id, target_note_id) values ($1, $2)", [note, other.id]);
    const rows = await loadCopyCandidates(db, { noteIds: [note], userId: alice.id, target: { kind: "group", id: group.id } });
    expect(rows).toEqual([
      {
        noteId: note, referenceId: expect.any(String), itemId: file, kind: "file", space: { kind: "user", id: alice.id },
        mime: "application/pdf", size: 77, fileName: "a.pdf", url: null, title: null, state: "copy",
      },
      {
        noteId: note, referenceId: expect.any(String), itemId: link, kind: "link", space: { kind: "user", id: alice.id },
        mime: null, size: null, fileName: null, url: "https://a.example/", title: null, state: "copy",
      },
    ]);
  });

  it("a plain reader of a group note may copy that group's items, though the role can't use the library", async () => {
    const { db } = await freshDb();
    const [admin, reader] = [await seedUser(db), await seedUser(db)];
    const group = await seedGroup(db, "G", [{ userId: admin.id, role: "admin" }, { userId: reader.id, role: "member" }]);
    await setMemberRole(db, group.id, reader.id, await seedRole(db, group.id, "Reader", { canRead: true }));
    const file = await insertLibraryFile(db, { groupId: group.id });
    const note = await noteWith(db, { groupId: group.id }, [file]);
    const rows = await loadCopyCandidates(db, { noteIds: [note], userId: reader.id, target: { kind: "user", id: reader.id } });
    expect(statesByItem(rows)).toEqual({ [file]: "copy" });
  });

  it("an item of a third space is copied for a library member of it, and unreadable for anyone else, a site admin included", async () => {
    const { db } = await freshDb();
    const [alice, siteAdmin] = [await seedUser(db), await seedUser(db, { isAdmin: true })];
    const target = await seedGroup(db, "Target", [{ userId: alice.id, role: "member" }, { userId: siteAdmin.id, role: "member" }]);
    const joined = await seedGroup(db, "Joined", [{ userId: alice.id, role: "member" }]);
    const readOnly = await seedGroup(db, "ReadOnly", [{ userId: alice.id, role: "member" }]);
    await setMemberRole(db, readOnly.id, alice.id, await seedRole(db, readOnly.id, "Reader", { canRead: true }));
    const outside = await seedGroup(db, "Outside", []);
    const [inJoined, inReadOnly, inOutside] = [
      await insertLibraryFile(db, { groupId: joined.id }), await insertLibraryFile(db, { groupId: readOnly.id }), await insertLibraryFile(db, { groupId: outside.id }),
    ];
    const to = { kind: "group", id: target.id } as const;
    const aliceNote = await noteWith(db, { ownerId: alice.id }, [inJoined, inReadOnly, inOutside]);
    expect(statesByItem(await loadCopyCandidates(db, { noteIds: [aliceNote], userId: alice.id, target: to }))).toEqual({
      [inJoined]: "copy", [inReadOnly]: "unreadable", [inOutside]: "unreadable",
    });
    const adminNote = await noteWith(db, { ownerId: siteAdmin.id }, [inJoined]);
    expect(statesByItem(await loadCopyCandidates(db, { noteIds: [adminNote], userId: siteAdmin.id, target: to }))).toEqual({ [inJoined]: "unreadable" });
  });

  it("an item already in the target is in_target even when the person can't read it there, and an upper-case target id is the same space", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const target = await seedGroup(db, "Target", []);
    const file = await insertLibraryFile(db, { groupId: target.id });
    const own = await insertLibraryFile(db, { ownerId: alice.id });
    const note = await noteWith(db, { ownerId: alice.id }, [file, own]);
    for (const id of [target.id, target.id.toUpperCase()]) {
      const rows = await loadCopyCandidates(db, { noteIds: [note], userId: alice.id, target: { kind: "group", id } });
      expect(statesByItem(rows)).toEqual({ [file]: "in_target", [own]: "copy" });
    }
  });

  it("each note is judged by its own space, and no notes give no rows", async () => {
    const { db } = await freshDb();
    const [alice, bob] = [await seedUser(db), await seedUser(db)];
    const target = await seedGroup(db, "Target", [{ userId: alice.id, role: "member" }]);
    const bobs = await insertLibraryFile(db, { ownerId: bob.id });
    const shared = await noteWith(db, { ownerId: bob.id }, [bobs]);
    const mine = await noteWith(db, { ownerId: alice.id }, [bobs]);
    const input = { userId: alice.id, target: { kind: "group", id: target.id } } as const;
    const rows = await loadCopyCandidates(db, { ...input, noteIds: [shared, mine] });
    expect(Object.fromEntries(rows.map(r => [r.noteId, r.state]))).toEqual({ [shared]: "copy", [mine]: "unreadable" });
    expect(await loadCopyCandidates(db, { ...input, noteIds: [] })).toEqual([]);
  });
});

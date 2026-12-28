import { asc, eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/tx.js";
import { noteReferences, notes, spaceItems } from "../db/schema.js";
import { spaceLockKey, spaceOfNote, type StorageSpace } from "../storage/space.js";
import { librarySpaceKeys } from "./access.js";

export interface CopyCandidate {
  noteId: string;
  referenceId: string;
  itemId: string;
  kind: "file" | "link";
  space: StorageSpace;
  mime: string | null;
  size: number | null;
  fileName: string | null;
  url: string | null;
  title: string | null;
  state: "copy" | "in_target" | "unreadable";
}

// One IN list per statement stays far below the 65535 parameter cap.
const ID_CHUNK = 5000;

/**
 * The caller has checked that `userId` can read every note in `noteIds` (lowercase). The read rule is the reference list's
 * (`listReferencesForNotes`): an item in the note's own space, or in a library the person is a member of.
 */
export async function loadCopyCandidates(
  db: DbOrTx,
  input: { noteIds: readonly string[]; userId: string; target: StorageSpace },
): Promise<CopyCandidate[]> {
  const rows = [];
  for (let i = 0; i < input.noteIds.length; i += ID_CHUNK) {
    rows.push(...await db
      .select({
        noteId: noteReferences.noteId, referenceId: noteReferences.id, noteOwnerId: notes.ownerId, noteGroupId: notes.groupId,
        itemId: spaceItems.id, kind: spaceItems.kind, ownerId: spaceItems.ownerId, groupId: spaceItems.groupId,
        mime: spaceItems.mime, size: spaceItems.size, fileName: spaceItems.fileName, url: spaceItems.url, title: spaceItems.title,
      })
      .from(noteReferences)
      .innerJoin(notes, eq(notes.id, noteReferences.noteId))
      .innerJoin(spaceItems, eq(spaceItems.id, noteReferences.targetItemId))
      .where(inArray(noteReferences.noteId, input.noteIds.slice(i, i + ID_CHUNK)))
      .orderBy(asc(noteReferences.addedAt), asc(noteReferences.id)));
  }
  const memberKeys = await librarySpaceKeys(db, input.userId, rows.map(r => spaceOfNote(r)));
  const targetKey = spaceLockKey(input.target);
  return rows.map(r => {
    const space = spaceOfNote(r);
    const key = spaceLockKey(space);
    const readable = key === spaceLockKey(spaceOfNote({ ownerId: r.noteOwnerId, groupId: r.noteGroupId })) || memberKeys.has(key);
    return {
      noteId: r.noteId, referenceId: r.referenceId, itemId: r.itemId, kind: r.kind === "link" ? "link" : "file", space,
      mime: r.mime, size: r.size, fileName: r.fileName, url: r.url, title: r.title,
      state: key === targetKey ? "in_target" : readable ? "copy" : "unreadable",
    };
  });
}

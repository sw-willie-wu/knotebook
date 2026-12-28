import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { MAX_SPACE_LINKS, type ReferenceCopyPreviewDto } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { noteReferences, notes, spaceItems, uploads } from "../db/schema.js";
import { visibleNoteTargets } from "../notes/editing/candidates.js";
import { spaceLockKey, spaceOfNote, sumUploadSizeSql, type StorageSpace } from "../storage/space.js";
import { readSpaceUsage, remainingRoom } from "../storage/usage.js";
import { loadCopyCandidates } from "./copy-candidates.js";

export const LIBRARY_ADD_FORBIDDEN_MESSAGE = "Your role in this group can't add to its library.";

const ID_CHUNK = 5000;
const CANDIDATE_NOTES_PER_QUERY = 200;

function* chunks<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/** Ids the preview counts: for a move only the person's own personal notes, for a copy every note they can read. Others are dropped silently. */
async function eligibleNoteIds(db: Db, userId: string, action: "move" | "copy", ids: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const chunk of chunks(ids, ID_CHUNK)) {
    if (action === "copy") {
      for (const t of await visibleNoteTargets(db, userId, chunk)) out.push(t.id);
    } else {
      const rows = await db
        .select({ id: notes.id })
        .from(notes)
        .where(and(inArray(notes.id, chunk), eq(notes.ownerId, userId), isNull(notes.groupId), isNull(notes.deletedAt)));
      for (const r of rows) out.push(r.id);
    }
  }
  return out;
}

/** Referenced notes only get counted. A hidden or trashed one counts per reference, so the number says nothing about where it is. */
async function countReferencedNotes(
  db: Db,
  userId: string,
  eligible: readonly string[],
  target: StorageSpace,
  leaveOut: ReadonlySet<string>,
): Promise<number> {
  const readable = new Set<string>();
  let unreadable = 0;
  for (const batch of chunks(eligible, CANDIDATE_NOTES_PER_QUERY)) {
    const rows = await db
      .select({ targetNoteId: noteReferences.targetNoteId })
      .from(noteReferences)
      .where(and(inArray(noteReferences.noteId, batch), isNotNull(noteReferences.targetNoteId)));
    const targetIds = rows.map(r => r.targetNoteId!);
    const visible = new Set<string>();
    for (const chunk of chunks([...new Set(targetIds)], ID_CHUNK)) for (const t of await visibleNoteTargets(db, userId, chunk)) visible.add(t.id);
    for (const id of targetIds) {
      if (visible.has(id)) readable.add(id);
      else unreadable++;
    }
  }
  const targetKey = spaceLockKey(target);
  let counted = 0;
  for (const chunk of chunks([...readable].filter(id => !leaveOut.has(id)), ID_CHUNK)) {
    const rows = await db.select({ ownerId: notes.ownerId, groupId: notes.groupId }).from(notes).where(inArray(notes.id, chunk));
    for (const r of rows) if (spaceLockKey(spaceOfNote(r)) !== targetKey) counted++;
  }
  return counted + unreadable;
}

async function attachmentBytes(db: Db, noteIds: readonly string[]): Promise<number> {
  let total = 0;
  for (const chunk of chunks(noteIds, ID_CHUNK)) {
    const [row] = await db.select({ bytes: sumUploadSizeSql() }).from(uploads).where(inArray(uploads.noteId, chunk));
    total += row?.bytes ?? 0;
  }
  return total;
}

async function linkRoom(db: Db, target: StorageSpace, urls: readonly string[]): Promise<{ held: number; present: number }> {
  const col = target.kind === "user" ? spaceItems.ownerId : spaceItems.groupId;
  const where = and(eq(spaceItems.kind, "link"), eq(col, target.id));
  const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(spaceItems).where(where);
  let present = 0;
  for (const chunk of chunks(urls, ID_CHUNK)) {
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(spaceItems).where(and(where, inArray(spaceItems.url, chunk)));
    present += row?.n ?? 0;
  }
  return { held: count?.n ?? 0, present };
}

/**
 * The caller has checked that `userId` is a library member of `target`. Totals are kept while the notes are read in groups,
 * so the memory used doesn't grow with the references of the batch beyond the distinct files and addresses.
 */
export async function previewReferenceCopies(
  db: Db,
  input: { userId: string; noteIds: readonly string[]; action: "move" | "copy"; target: StorageSpace },
): Promise<ReferenceCopyPreviewDto> {
  const wanted = [...new Set(input.noteIds.map(id => id.toLowerCase()))];
  const eligible = await eligibleNoteIds(db, input.userId, input.action, wanted);

  const fileSizes = new Map<string, number>();
  const urls = new Set<string>();
  let unreadable = 0;
  for (const batch of chunks(eligible, CANDIDATE_NOTES_PER_QUERY)) {
    for (const c of await loadCopyCandidates(db, { noteIds: batch, userId: input.userId, target: input.target })) {
      if (c.state === "unreadable") unreadable++;
      else if (c.state === "copy") {
        if (c.kind === "file") fileSizes.set(c.itemId, c.size ?? 0);
        else if (c.url !== null) urls.add(c.url);
      }
    }
  }

  const noteCount = await countReferencedNotes(db, input.userId, eligible, input.target, input.action === "move" ? new Set(eligible) : new Set());

  let fileBytes = 0;
  for (const size of fileSizes.values()) fileBytes += size;

  let blocked: ReferenceCopyPreviewDto["blocked"] = null;
  if (fileSizes.size > 0) {
    const room = remainingRoom(await readSpaceUsage(db, input.target));
    if (room !== null) {
      // Attachments arrive with a moved note, so they use the room first; a copy's own attachments are decided in the transaction.
      const attachments = input.action === "move" ? await attachmentBytes(db, eligible) : 0;
      const available = room - attachments;
      if ((attachments === 0 || available >= 0) && fileBytes > available) blocked = "storage";
    }
  }
  if (blocked === null && urls.size > 0) {
    const { held, present } = await linkRoom(db, input.target, [...urls]);
    if (held + (urls.size - present) > MAX_SPACE_LINKS) blocked = "links";
  }

  return { files: fileSizes.size, fileBytes, links: urls.size, unreadable, notes: noteCount, blocked };
}

import { and, eq, sql } from "drizzle-orm";
import { MAX_NOTE_REFERENCES, type ReferenceKind } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { noteReferenceEvents, noteReferences, notes, spaceItems } from "../../db/schema.js";
import { TxAbort } from "../../http/tx-abort.js";
import { accessQuery, noteAccessFromRow } from "../../notes/service.js";
import { spaceLockKey, spaceOfNote, type StorageSpace } from "../../storage/space.js";
import { isLibraryMember } from "../access.js";
import { CANNOT_RESTORE_MESSAGES, EDIT_ALREADY_REVERTED_MESSAGE, EDIT_NOT_FOUND_MESSAGE, REFERENCE_GONE_MESSAGE } from "../messages.js";
import { recordReferenceEventsInTx } from "./events.js";
import { lockNoteForReferencesInTx, type ReferenceActor } from "./write.js";

export type CannotRestoreReason = keyof typeof CANNOT_RESTORE_MESSAGES;

/** What re-adding a removed target would meet, seen by the person reverting. */
export interface RestoreFacts {
  /** Still in the database, in the trash or not. */
  exists: boolean;
  /** Exists, isn't in the trash and is in the note's current space. */
  available: boolean;
  /** The reference-list rule: the target note is readable and not in the trash, or a file or link is in a library the person is a member of. */
  mayAdd: boolean;
  alreadyReferenced: boolean;
  referenceCount: number;
}

export type ReferenceRevertCheck =
  | { ok: true }
  | { ok: false; code: "not_found" | "already_reverted" | "reference_gone" }
  | { ok: false; code: "cannot_restore"; reason: CannotRestoreReason };

export interface RevertableEvent {
  action: string;
  source: string;
  revertedAt: Date | null;
  referenceId: string | null;
}

/**
 * The only rule for both the edits list's `revertable` and the revert itself, so the list never offers a revert that then fails.
 * `restore` is read only for a removal; pass null for any other action.
 */
export function referenceEventRevertable(event: RevertableEvent, restore: RestoreFacts | null): ReferenceRevertCheck {
  // Before the source check: a revert made from the web is recorded with source `web`, and must still answer already_reverted.
  if (event.action === "revert" || event.revertedAt !== null) return { ok: false, code: "already_reverted" };
  if (event.source === "web") return { ok: false, code: "not_found" };
  if (event.action !== "remove") return event.referenceId === null ? { ok: false, code: "reference_gone" } : { ok: true };
  if (restore === null) throw new Error("referenceEventRevertable: a removal needs its restore facts");
  // Existence is already public: the list shows a deleted target as deleted to everyone. Whether a target is trashed or moved is not,
  // so someone who can't add it learns only that.
  if (!restore.exists) return { ok: false, code: "cannot_restore", reason: "unavailable" };
  if (!restore.mayAdd) return { ok: false, code: "cannot_restore", reason: "no_right" };
  if (!restore.available) return { ok: false, code: "cannot_restore", reason: "unavailable" };
  if (restore.alreadyReferenced) return { ok: false, code: "cannot_restore", reason: "already_referenced" };
  if (restore.referenceCount >= MAX_NOTE_REFERENCES) return { ok: false, code: "cannot_restore", reason: "limit" };
  return { ok: true };
}

async function restoreFactsInTx(tx: Tx, noteId: string, space: StorageSpace, userId: string, target: { kind: ReferenceKind; id: string }): Promise<RestoreFacts> {
  const refs = await tx
    .select({ noteId: noteReferences.targetNoteId, itemId: noteReferences.targetItemId })
    .from(noteReferences)
    .where(eq(noteReferences.noteId, noteId));
  const alreadyReferenced = refs.some(r => (target.kind === "note" ? r.noteId : r.itemId) === target.id);
  const spaceKey = spaceLockKey(space);
  if (target.kind === "note") {
    const [row] = await tx.select({ ownerId: notes.ownerId, groupId: notes.groupId, trashedAt: notes.deletedAt }).from(notes).where(eq(notes.id, target.id));
    const mayAdd = noteAccessFromRow((await accessQuery(tx, userId, target.id))[0], userId).role !== "none";
    const available = row !== undefined && row.trashedAt === null && spaceLockKey(spaceOfNote(row)) === spaceKey;
    return { exists: row !== undefined, available, mayAdd, alreadyReferenced, referenceCount: refs.length };
  }
  const [item] = await tx.select({ ownerId: spaceItems.ownerId, groupId: spaceItems.groupId }).from(spaceItems).where(eq(spaceItems.id, target.id));
  const mayAdd = item !== undefined && (await isLibraryMember(tx, userId, spaceOfNote(item)));
  return { exists: item !== undefined, available: item !== undefined && spaceLockKey(spaceOfNote(item)) === spaceKey, mayAdd, alreadyReferenced, referenceCount: refs.length };
}

function refusal(check: Exclude<ReferenceRevertCheck, { ok: true }>): TxAbort {
  switch (check.code) {
    case "not_found":
      return new TxAbort(404, "not_found", EDIT_NOT_FOUND_MESSAGE);
    case "already_reverted":
      return new TxAbort(409, "already_reverted", EDIT_ALREADY_REVERTED_MESSAGE);
    case "reference_gone":
      return new TxAbort(409, "reference_gone", REFERENCE_GONE_MESSAGE);
    case "cannot_restore":
      return new TxAbort(409, "cannot_restore", CANNOT_RESTORE_MESSAGES[check.reason]);
  }
}

/**
 * `noteId` and `eventId` must already pass `UUID_RE` and be lowercased. The note lock queues two reverts of the same event, so the
 * second reads `reverted_at` after the first committed. No lock on the event row: deleting a library item takes the reference row and
 * then the event row (clearing `reference_id`), so holding the event row while deleting the reference row would lock in the opposite
 * order. A reference row that such a delete removed after the event was read shows up as a delete of no rows instead.
 */
export async function revertReferenceEventInTx(tx: Tx, input: { noteId: string; eventId: string; actor: ReferenceActor }): Promise<{ editId: string }> {
  const { space } = await lockNoteForReferencesInTx(tx, input.noteId, input.actor.userId);
  const [event] = await tx
    .select({
      id: noteReferenceEvents.id, action: noteReferenceEvents.action, source: noteReferenceEvents.source, revertedAt: noteReferenceEvents.revertedAt,
      referenceId: noteReferenceEvents.referenceId, targetKind: noteReferenceEvents.targetKind, targetId: noteReferenceEvents.targetId,
    })
    .from(noteReferenceEvents)
    .where(and(eq(noteReferenceEvents.id, input.eventId), eq(noteReferenceEvents.noteId, input.noteId)));
  if (!event) throw refusal({ ok: false, code: "not_found" });
  const target = { kind: event.targetKind as ReferenceKind, id: event.targetId };
  const restore = event.action === "remove" ? await restoreFactsInTx(tx, input.noteId, space, input.actor.userId, target) : null;
  const check = referenceEventRevertable(event, restore);
  if (!check.ok) throw refusal(check);

  if (event.action === "remove") {
    await tx
      .insert(noteReferences)
      .values({ noteId: input.noteId, addedBy: input.actor.userId, ...(target.kind === "note" ? { targetNoteId: target.id } : { targetItemId: target.id }) });
  } else {
    const deleted = await tx
      .delete(noteReferences)
      .where(and(eq(noteReferences.id, event.referenceId!), eq(noteReferences.noteId, input.noteId)))
      .returning({ id: noteReferences.id });
    if (deleted.length === 0) throw refusal({ ok: false, code: "reference_gone" });
  }
  await tx.update(noteReferenceEvents).set({ revertedAt: sql`now()` }).where(eq(noteReferenceEvents.id, event.id));
  const [editId] = await recordReferenceEventsInTx(tx, input.noteId, [
    { actor: input.actor, action: "revert", referenceId: null, targetKind: target.kind, targetId: target.id, revertOf: event.id },
  ]);
  return { editId: editId! };
}

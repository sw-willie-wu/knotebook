// `FOR SHARE` on `group_id` conflicts with the move transaction's `FOR UPDATE`; a non-NULL value (moved into a group after authorization) → 409.
import { and, eq, isNull, sql } from "drizzle-orm";
import type { ShareRole } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { noteShares, notes } from "../../db/schema.js";
import type { GroupTestHook } from "../../groups/test-hook.js";
import { TxAbort } from "../../http/tx-abort.js";
import type { CreatedNotification } from "../../notifications/created.js";
import { writeNoteAccessNotificationsInTx } from "../../notifications/tx/note-access.js";

export async function upsertShareInTx(
  tx: Tx,
  input: { noteId: string; targetUserId: string; role: ShareRole; actorId: string },
  hook?: GroupTestHook,
): Promise<{ newNotifications: CreatedNotification[] }> {
  const [locked] = await tx.select({ groupId: notes.groupId, title: notes.title }).from(notes).where(and(eq(notes.id, input.noteId), isNull(notes.deletedAt))).for("share");
  if (!locked) throw new TxAbort(404, "not_found", "No note with that id.");
  if (locked.groupId !== null) throw new TxAbort(409, "note_in_group", "Group notes can't be shared with individual people. Add the person to the group instead.");
  await hook?.("share-group-checked", { noteId: input.noteId });
  // `xmax = 0` marks a freshly inserted row; of two concurrent first shares the loser takes the DO UPDATE path, which a pre-select could not tell apart.
  const upserted = await tx
    .insert(noteShares)
    .values({ noteId: input.noteId, userId: input.targetUserId, role: input.role })
    .onConflictDoUpdate({ target: [noteShares.noteId, noteShares.userId], set: { role: input.role } })
    .returning({ created: sql<boolean>`(xmax = 0)` });
  if (!upserted[0]?.created) return { newNotifications: [] };
  const newNotifications = await writeNoteAccessNotificationsInTx(tx, {
    event: { kind: "note_shared" },
    actor: { userId: input.actorId, agentLabel: null },
    targets: [{ noteId: input.noteId, title: locked.title, userId: input.targetUserId }],
  });
  return { newNotifications };
}

// Locks the note like the upsert, so it serializes with the move transaction's `FOR UPDATE`: a share can't be removed by both an unshare and a move.
export async function removeShareInTx(
  tx: Tx,
  input: { noteId: string; targetUserId: string; actorId: string },
): Promise<{ newNotifications: CreatedNotification[] }> {
  const [locked] = await tx.select({ title: notes.title }).from(notes).where(and(eq(notes.id, input.noteId), isNull(notes.deletedAt))).for("share");
  if (!locked) throw new TxAbort(404, "not_found", "No note with that id.");
  const [deleted] = await tx
    .delete(noteShares)
    .where(and(eq(noteShares.noteId, input.noteId), eq(noteShares.userId, input.targetUserId)))
    .returning({ userId: noteShares.userId });
  if (!deleted) throw new TxAbort(404, "share_not_found", "This note isn't shared with that user.");
  const newNotifications = await writeNoteAccessNotificationsInTx(tx, {
    event: { kind: "note_access_removed", reason: "unshared" },
    actor: { userId: input.actorId, agentLabel: null },
    targets: [{ noteId: input.noteId, title: locked.title, userId: input.targetUserId }],
  });
  return { newNotifications };
}

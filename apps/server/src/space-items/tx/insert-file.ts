/**
 * Lock order, both paths. From a note: the group row FOR KEY SHARE (group notes only), the note row FOR NO KEY UPDATE, then the space
 * advisory lock; this is the order every reference write uses. From the library page: the users/groups row FOR KEY SHARE, then the
 * space advisory lock. The file is renamed into place before commit so a committed row always has its file; callers must let the
 * transaction fail if either function throws, and delete both files when it does.
 */
import { rename } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { MAX_NOTE_REFERENCES } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { noteReferences, spaceItems } from "../../db/schema.js";
import type { GroupTestHook } from "../../groups/test-hook.js";
import { TxAbort } from "../../http/tx-abort.js";
import { isLibraryMember } from "../../references/access.js";
import { LIBRARY_SPACE_NOT_FOUND_MESSAGE, LIBRARY_UPLOAD_FORBIDDEN_MESSAGE, REFERENCE_LIMIT_MESSAGE } from "../../references/messages.js";
import { recordReferenceEventsInTx } from "../../references/tx/events.js";
import { lockNoteForReferencesInTx, type ReferenceActor } from "../../references/tx/write.js";
import type { StorageSpace } from "../../storage/space.js";
import { assertSpaceRoomInTx, lockSpaceRowInTx } from "../../storage/tx/quota.js";

interface InsertSpaceFileBase {
  id: string;
  mime: string;
  size: number;
  /** Already through `sanitizeUploadFileName`. */
  fileName: string | null;
  tempPath: string;
  finalPath: string;
  lockTimeoutMs: number;
}

async function insertFileRow(tx: Tx, space: StorageSpace, createdBy: string, input: InsertSpaceFileBase): Promise<void> {
  await tx.insert(spaceItems).values({
    id: input.id,
    ...(space.kind === "user" ? { ownerId: space.id } : { groupId: space.id }),
    kind: "file",
    createdBy,
    mime: input.mime,
    size: input.size,
    fileName: input.fileName,
  });
}

/** `noteId` must already pass `UUID_RE` and be lowercased. The 200-reference check comes before the space lock so a refused upload never queues on it. */
export async function insertNoteSpaceFileInTx(
  tx: Tx,
  input: InsertSpaceFileBase & { noteId: string; actor: ReferenceActor },
  hook?: GroupTestHook,
): Promise<{ referenceId: string }> {
  const { space } = await lockNoteForReferencesInTx(tx, input.noteId, input.actor.userId);
  const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(noteReferences).where(eq(noteReferences.noteId, input.noteId));
  if ((count?.n ?? 0) >= MAX_NOTE_REFERENCES) throw new TxAbort(409, "reference_limit_reached", REFERENCE_LIMIT_MESSAGE);
  await assertSpaceRoomInTx(tx, space, input.size, {
    lockTimeoutMs: input.lockTimeoutMs,
    hook,
    hookCtx: { noteId: input.noteId, ...(space.kind === "group" ? { groupId: space.id } : {}) },
  });
  await insertFileRow(tx, space, input.actor.userId, input);
  const [ref] = await tx
    .insert(noteReferences)
    .values({ noteId: input.noteId, targetItemId: input.id, addedBy: input.actor.userId })
    .returning({ id: noteReferences.id });
  await recordReferenceEventsInTx(tx, input.noteId, [
    { actor: input.actor, action: "upload", referenceId: ref!.id, targetKind: "file", targetId: input.id },
  ]);
  await rename(input.tempPath, input.finalPath);
  return { referenceId: ref!.id };
}

/** Membership is read again here, under the space row lock, because the upload may have run for a long time since the route checked it. */
export async function insertLibraryFileInTx(
  tx: Tx,
  input: InsertSpaceFileBase & { space: StorageSpace; userId: string },
  hook?: GroupTestHook,
): Promise<void> {
  if (!(await lockSpaceRowInTx(tx, input.space))) throw new TxAbort(404, "not_found", LIBRARY_SPACE_NOT_FOUND_MESSAGE);
  if (!(await isLibraryMember(tx, input.userId, input.space))) throw new TxAbort(403, "forbidden", LIBRARY_UPLOAD_FORBIDDEN_MESSAGE);
  await assertSpaceRoomInTx(tx, input.space, input.size, {
    lockTimeoutMs: input.lockTimeoutMs,
    hook,
    hookCtx: input.space.kind === "group" ? { groupId: input.space.id } : {},
  });
  await insertFileRow(tx, input.space, input.userId, input);
  await rename(input.tempPath, input.finalPath);
}

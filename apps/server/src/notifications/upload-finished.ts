import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { isForeignKeyViolation } from "../db/pg-errors.js";
import { notifications, uploads } from "../db/schema.js";
import { resolveNoteAccess, UUID_RE } from "../notes/service.js";
import type { CreatedNotification } from "./created.js";

export type UploadFinishedOutcome = "created" | "exists" | "not_found" | "not_uploader" | "no_access";

export interface UploadFinishedResult {
  outcome: UploadFinishedOutcome;
  created: CreatedNotification[];
}

/**
 * Read access is enough: the row only points the uploader back at a note, and the list hides it once the note can't be read. The block's
 * contents aren't checked (that needs the live document); a false report only notifies the caller.
 */
export async function recordUploadFinished(db: Db, input: { userId: string; uploadId: string; blockId: string }): Promise<UploadFinishedResult> {
  if (!UUID_RE.test(input.uploadId)) return { outcome: "not_found", created: [] };
  const [row] = await db
    .select({ noteId: uploads.noteId, uploaderId: uploads.uploaderId })
    .from(uploads)
    .where(eq(uploads.id, input.uploadId.toLowerCase()))
    .limit(1);
  if (!row) return { outcome: "not_found", created: [] };
  if (row.uploaderId !== input.userId) return { outcome: "not_uploader", created: [] };
  if (!(await resolveNoteAccess(db, input.userId, row.noteId)).permissions.read) return { outcome: "no_access", created: [] };
  try {
    const inserted = await db
      .insert(notifications)
      .values({
        userId: input.userId,
        kind: "upload_finished",
        noteId: row.noteId,
        uploadId: input.uploadId.toLowerCase(),
        blockId: input.blockId,
        actorId: input.userId,
      })
      .onConflictDoNothing()
      .returning({ id: notifications.id, userId: notifications.userId, agentLabel: notifications.agentLabel });
    return inserted.length > 0 ? { outcome: "created", created: inserted } : { outcome: "exists", created: [] };
  } catch (err) {
    // The note or the upload was deleted after the checks above.
    if (isForeignKeyViolation(err)) return { outcome: "not_found", created: [] };
    throw err;
  }
}

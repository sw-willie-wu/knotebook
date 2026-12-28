// Callers pass lowercase ids; `toLowerCase` is kept defensively (kicks and live docs are keyed by lowercase). `versions.relocated` and the connection kick run only after a successful commit. A `.transaction(` here must be a single `moveNoteToGroupInTx` call (test/unit/tx-nested-pool-borrow-structure.test.ts). With `folderId`: non-UUID or invisible → 404 `folder_not_found`, a folder of another group → 400 `folder_cross_space` (both returned as `aborted`); `can_edit` and the folder lock are judged in the transaction.
import type { FastifyBaseLogger } from "fastify";
import { eq } from "drizzle-orm";
import type { ReferenceCopiesDto } from "@knotebook/shared";
import { REVOKED_MESSAGE } from "../auth/api-token.js";
import { broadcastCommentsCleared } from "../comments/broadcast.js";
import type { CollabHooks } from "../collab/hooks.js";
import type { CollabServer } from "../collab/server.js";
import type { NotificationHub } from "../notifications/hub.js";
import type { VersionService } from "../collab/versions.js";
import type { Db } from "../db/index.js";
import { foreignKeyViolationConstraint, isForeignKeyViolation, isNoteFolderSpaceViolation, isRetryableTxError } from "../db/pg-errors.js";
import { uploads } from "../db/schema.js";
import { copyItemTextsAfterCommit } from "../extraction/copy-item-text.js";
import { FOLDER_NOT_FOUND_MESSAGE, NOTE_FOLDER_CROSS_SPACE_MESSAGE, NOTE_FOLDER_ROLE_FORBIDDEN_MESSAGE } from "../folders/messages.js";
import { folderPermissions } from "../folders/permissions.js";
import { resolveFolderAccess } from "../folders/queries.js";
import type { GroupTestHook } from "../groups/test-hook.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { TxAbort } from "../http/tx-abort.js";
import { discardPreparedFiles, prepareReferenceCopies, type CopyReferencesInput, type PreparedReferenceCopies } from "../references/copy-to-space.js";
import { TOO_MANY_REQUESTS_MESSAGE } from "../references/messages.js";
import { isActorTokenRevoked } from "../references/tx/events.js";
import { isReferenceTargetGone } from "../references/tx/copy-to-space.js";
import { sumUploadSizeSql } from "../storage/space.js";
import { deleteUploadFilesAnyName } from "../uploads/service.js";
import { loadCreateTarget } from "./create-target.js";
import { resolveNoteAccess, UUID_RE } from "./service.js";
import { moveNoteToGroupInTx } from "./tx/move.js";

export interface MoveNoteDeps {
  db: Db;
  collabHooks: CollabHooks;
  collab?: CollabServer;
  notifications?: NotificationHub;
  versions: VersionService;
  storageLockTimeoutMs: number;
  groupTestHook?: GroupTestHook;
  /** Required when `copyReferences` is given. `uploadLimiter` must be the same instance as the upload endpoint's. */
  files?: { uploadsDir: string; log: FastifyBaseLogger; uploadLimiter: FixedWindowLimiter };
}

export type MoveOutcome =
  | { kind: "moved"; referenceCopies?: ReferenceCopiesDto }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "group_not_found" }
  | { kind: "aborted"; err: TxAbort }
  | { kind: "busy" };

export async function moveNoteToGroup(
  deps: MoveNoteDeps,
  input: { noteId: string; userId: string; userHandle: string; groupId: string; folderId?: string; keepHistory?: boolean; agentLabel?: string | null; copyReferences?: CopyReferencesInput },
): Promise<MoveOutcome> {
  const noteId = input.noteId.toLowerCase();
  const access = await resolveNoteAccess(deps.db, input.userId, noteId);
  if (access.role === "none") return { kind: "not_found" };
  if (!access.permissions.moveToGroup) return { kind: "forbidden" };
  if (!UUID_RE.test(input.groupId)) return { kind: "group_not_found" };
  const groupId = input.groupId.toLowerCase();
  let folderId: string | null = null;
  if (input.folderId !== undefined) {
    const folder = await resolveFolderAccess(deps.db, input.userId, input.folderId);
    if (folder === null) return { kind: "aborted", err: new TxAbort(404, "folder_not_found", FOLDER_NOT_FOUND_MESSAGE) };
    if (folder.space.kind !== "group" || folder.space.groupId !== groupId) {
      return { kind: "aborted", err: new TxAbort(400, "folder_cross_space", NOTE_FOLDER_CROSS_SPACE_MESSAGE) };
    }
    folderId = folder.folder.id;
  }
  let prepared: PreparedReferenceCopies | null = null;
  if (input.copyReferences !== undefined) {
    if (deps.files === undefined) throw new Error("moveNoteToGroup: `files` is required with `copyReferences`");
    // The transaction checks the role again; without this, a role that can't move the note here would be judged by its library right first and get another answer.
    const target = await loadCreateTarget(deps.db, input.userId, groupId);
    if (!target || !target.canCreate) return { kind: "group_not_found" };
    if (folderId !== null && folderPermissions({ kind: "group", groupId }, input.userId, target)?.createNote !== true) {
      return { kind: "aborted", err: new TxAbort(403, "forbidden", NOTE_FOLDER_ROLE_FORBIDDEN_MESSAGE) };
    }
    const [sized] = await deps.db.select({ bytes: sumUploadSizeSql() }).from(uploads).where(eq(uploads.noteId, noteId));
    const out = await prepareReferenceCopies(
      { db: deps.db, ...deps.files },
      { noteId, userId: input.userId, target: { kind: "group", id: groupId }, reuse: input.copyReferences.reuse, attachments: { bytes: sized?.bytes ?? 0, uploads: 0 } },
    );
    if (out.kind === "aborted") return out;
    if (out.kind === "upload_rate_limited") return { kind: "aborted", err: new TxAbort(429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE) };
    prepared = out.prepared;
  }
  const txInput = {
    noteId, userId: input.userId, userHandle: input.userHandle, groupId, folderId, keepHistory: input.keepHistory === true, agentLabel: input.agentLabel ?? null, lockTimeoutMs: deps.storageLockTimeoutMs,
    references: prepared === null ? null : { prepared, actor: input.copyReferences!.actor },
  };
  let moved;
  try {
    await deps.groupTestHook?.("note-move-authorized", { noteId });
    moved = await deps.db.transaction(tx => moveNoteToGroupInTx(tx, txInput, deps.groupTestHook));
  } catch (err) {
    if (prepared !== null) await discardPreparedFiles(deps.files!, prepared, err);
    if (err instanceof TxAbort && err.errCode === "server_busy") return { kind: "busy" };
    // Check the subclass first: `StorageQuotaExceeded` extends `TxAbort` and callers need its numbers.
    if (err instanceof TxAbort) return { kind: "aborted", err };
    if (isActorTokenRevoked(err)) return { kind: "aborted", err: new TxAbort(401, "unauthorized", REVOKED_MESSAGE) };
    if (isReferenceTargetGone(err)) return { kind: "busy" };
    // Defence in depth: the folder holds KEY SHARE and its group was checked, so the UPDATE can't hit `notes_folder_fk`/KF001.
    if (isNoteFolderSpaceViolation(err) || foreignKeyViolationConstraint(err) === "notes_folder_fk") {
      return { kind: "aborted", err: new TxAbort(404, "folder_not_found", FOLDER_NOT_FOUND_MESSAGE) };
    }
    // Defence in depth: the group's KEY SHARE is held. Only the mover's account being deleted while this runs (`uploads.charged_to_id` FK; #73, disabled after this request was authorized) could hit an FK here; both map to `group_not_found`.
    if (isForeignKeyViolation(err)) return { kind: "group_not_found" };
    if (isRetryableTxError(err)) return { kind: "busy" };
    throw err;
  }
  deps.versions.relocated([noteId]);
  deps.collabHooks.onGroupAccessChanged([noteId], [...new Set([...moved.removedShareUserIds, input.userId])]);
  if (input.keepHistory !== true) broadcastCommentsCleared(deps.collab, noteId);
  // Cleared comment notifications were deleted, so they only refresh the bell; nothing is left to push.
  deps.notifications?.notifyCreated(moved.accessRemoved, input.keepHistory === true ? [] : moved.clearedNotificationUserIds);
  if (moved.references === null) return { kind: "moved" };
  await deleteUploadFilesAnyName(deps.files!.uploadsDir, moved.references.unusedFileIds, deps.files!.log);
  await copyItemTextsAfterCommit({ db: deps.db, log: deps.files!.log }, moved.references.newFiles);
  return { kind: "moved", referenceCopies: moved.references.result };
}

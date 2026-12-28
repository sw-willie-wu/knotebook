/**
 * Lock order: groups KEY SHARE (the source's group and the target group, ascending id, one lock when they are the same) → target folder KEY SHARE → source note KEY SHARE (a personal target in a personal source has no first lock; without `folderId`, no second). Only the source's own attachments are copied (others keep their URLs); incoming counts only the prepared files whose rows are still the source's, each once.
 * Groups before the source: if source and target are in the same group G, locking the source first and then taking G's KEY SHARE through the INSERT's FK check would cycle with "groups FOR UPDATE → that group's notes FOR UPDATE" (delete group, delete all): 40P01, pinned by `groups-v2-copy.test.ts`. The folder lock is explicit rather than the INSERT's implicit FK lock: a same-space copy has its source inside the folder's subtree, so taking it after the source would cycle with folder delete's "subtree folders FU → subtree notes FU".
 * The source's group is read without a lock, then locked before the source note, and the note lock re-checks that group: a note moved elsewhere in between is a 404. The references of a group note mostly point at other notes of the same group, and the copy KEY SHARE-locks those targets; delete-group goes "groups FOR UPDATE → the group's notes FOR UPDATE ascending", so a copy holding the source note and then asking for a target the deletion already holds would cycle (40P01). Waiting on the groups row first puts both on one queue. No check for "has references" first: that read would be outside the lock.
 * The groups KEY SHARE excludes `lockGroup` (FOR UPDATE: delete/transfer group, member and role changes), so the membership read holds until commit (role changes `lockGroup` first: `groups-v2-roles-race.test.ts`). The same statement returns group name and role flags for the 201 response; the pre-transaction `loadCreateTarget` is only a fast 404. Once held, the group can't be deleted, so the INSERT can't hit FK 23503 (the route's 23503 → 404 is defence in depth).
 * The source's references are read without a lock, then the source and the notes they point at are locked KEY SHARE in one ascending-id statement, then the referenced library items in ascending id, all before the space lock: folder delete and batch trash lock their notes FOR UPDATE in ascending id, and delete-group locks the group's items the same way, so any other order could cycle with them. A reference added after the read isn't copied; targets already gone are left out. References are copied without events and without the per-note limit (the source already respects it).
 * With `references`, the item lock is `lockReferenceCopiesInTx`: the same statement in the same place, over the items the source references at that moment and the reused copies. The copy's item references then come only from the rows read under that lock.
 * The extraction rows of the source's own attachments are locked FOR SHARE in ascending upload id after the uploads read and before the space lock, and the row copy after the renames takes FOR SHARE again for rows created since: claim and result write take the note's KEY SHARE (the claim also the upload's KEY SHARE; all compatible), the result write then the note's search state row (the copy never takes the source's), and then one extraction row FOR UPDATE, so a copy only ever waits for them and they wait for nothing it takes later; a claim's SKIP LOCKED passes over a row the copy holds.
 * The space lock comes after all the row locks above and before the slug write; afterwards only locks that can't cycle are taken (new row, `users` FK KEY SHARE, rows already held, slug-index insert waits). No space lock when incoming is 0 and no library file or link is created. Tag rows are locked after all of these, and only in the target space. The knowledge index locks come after the full-text index's and touch only the new note's own rows.
 * Other paths: move (note FU → groups KS) meets this only on the source row and then needs nothing exclusive from us; PATCH slug/delete lock only the note row; shares PUT (FOR SHARE) and group rename (NO KEY UPDATE) are compatible with KEY SHARE. A group folder's space is pinned by the groups KEY SHARE; a personal folder's space never changes.
 * The caller copies the files to `<new id>.tmp` before this transaction, so no file copy holds these locks or a pool connection; here each temp file is renamed right after the uploads rows are inserted, before the other writes, and the caller deletes both names if the transaction fails unless it can't tell whether the commit went through. The copy's `updated_at` takes the DB default (this transaction's `now()`, later than the source's; guarded by `test/unit/copy-doc.test.ts`).
 */
import { rename } from "node:fs/promises";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import * as Y from "yjs";
import type { Tx } from "../../db/tx.js";
import { groupMembers, groupRoles, groups, noteReferences, noteStates, notes, spaceItems, uploads } from "../../db/schema.js";
import { FOLDER_NOT_FOUND_MESSAGE, NOTE_FOLDER_ROLE_FORBIDDEN_MESSAGE } from "../../folders/messages.js";
import { folderPermissions } from "../../folders/permissions.js";
import { folderSpaceOfRow, sameFolderSpace, type FolderSpace } from "../../folders/space.js";
import { lockFolderInTx } from "../../folders/tx/lock.js";
import type { GroupTestHook } from "../../groups/test-hook.js";
import { TxAbort } from "../../http/tx-abort.js";
import type { TagSpace } from "../../tags/space.js";
import { copyNoteTagsInTx } from "../../tags/tx/space-change.js";
import { uploadFilePath } from "../../uploads/service.js";
import { copyExtractionsInTx, lockSourceExtractionsInTx } from "../../extraction/tx/copy.js";
import type { PreparedReferenceCopies } from "../../references/copy-to-space.js";
import { createItemCopiesInTx, lockReferenceCopiesInTx, type CreatedReferenceCopies } from "../../references/tx/copy-to-space.js";
import type { StorageSpace } from "../../storage/space.js";
import { assertSpaceRoomInTx, lockSpaceInTx } from "../../storage/tx/quota.js";
import { rewriteUploadUrls, type CopyDoc } from "../copy-doc.js";
import { insertNoteWithAutoSlug, type NoteCreateHooks } from "../create.js";
import type { NoteGroupFlags } from "../service.js";
import { remapSearchExtractUploads, type SearchExtract } from "../search-text.js";
import type { SlugScope } from "../slug.js";
import { replaceNoteSearchIndexInTx, type SearchIndexHooks } from "./search-index.js";
import type { KnowledgeIndexExtract } from "../../knowledge/extract.js";
import { replaceNoteKnowledgeIndexInTx, type KnowledgeIndexHooks } from "../../knowledge/tx/index-write.js";

export interface CopyNoteInput {
  sourceId: string;
  userId: string;
  scope: SlugScope;
  /** Caller checked visibility and space outside the transaction (rechecked inside); null = root. */
  folderId: string | null;
  copy: CopyDoc;
  uploadsDir: string;
  /** Attachment files already copied to `tempPath`; `oldId` must be the id as the database returns it (lowercase), since the re-read rows are matched by it. */
  prepared: ReadonlyArray<CopyPreparedFile>;
  /** Extracted before the transaction from the clone: its rows stay valid after `rewriteUploadUrls` (`url` attributes aren't in the indexed text), but its `uploadIds` are still the source's, so the transaction remaps them once the new ids exist. */
  searchExtract: SearchExtract;
  /** Same as `searchExtract`: `rewriteUploadUrls` only changes `url` attributes, which the knowledge index doesn't read. */
  knowledgeExtract: KnowledgeIndexExtract;
  lockTimeoutMs: number;
  /** Set when the source's library files and links are copied into the target space. */
  references?: PreparedReferenceCopies | null;
  /** Set once only COMMIT is left; the caller then can't tell from a connection error whether the rows are there. */
  progress?: { written: boolean };
}

export interface CopyPreparedFile {
  oldId: string;
  newId: string;
  tempPath: string;
}

export interface CopyTargetInTx extends NoteGroupFlags {
  name: string;
}

export interface CopyNoteResult {
  note: typeof notes.$inferSelect;
  target: CopyTargetInTx | null;
  /** Prepared files whose source row was gone by the time the transaction read it; their temp files are still on disk. */
  unusedTempIds: string[];
  references: CreatedReferenceCopies | null;
}

async function copyReferencesInTx(tx: Tx, copyId: string, addedBy: string, liveNoteIds: readonly string[], liveItemIds: readonly string[]): Promise<void> {
  const rows = [
    ...liveNoteIds.map(id => ({ noteId: copyId, targetNoteId: id, addedBy })),
    ...liveItemIds.map(id => ({ noteId: copyId, targetItemId: id, addedBy })),
  ];
  if (rows.length > 0) await tx.insert(noteReferences).values(rows);
}

export async function copyNoteInTx(tx: Tx, input: CopyNoteInput, hook?: GroupTestHook, createHooks?: NoteCreateHooks, searchHooks?: SearchIndexHooks, knowledgeHooks?: KnowledgeIndexHooks): Promise<CopyNoteResult> {
  let target: CopyTargetInTx | null = null;
  const [peek] = await tx.select({ groupId: notes.groupId }).from(notes).where(and(eq(notes.id, input.sourceId), isNull(notes.deletedAt)));
  if (!peek) throw new TxAbort(404, "not_found", "No note with that id.");
  await hook?.("note-copy-source-read", { noteId: input.sourceId });
  const targetGroupId = "groupId" in input.scope ? input.scope.groupId : null;
  let targetGroupName: string | null = null;
  for (const lockId of [...new Set([peek.groupId, targetGroupId].filter((id): id is string => id !== null))].sort()) {
    const [locked] = await tx.select({ name: groups.name }).from(groups).where(eq(groups.id, lockId)).for("key share");
    if (lockId === targetGroupId && locked) targetGroupName = locked.name;
  }
  if ("groupId" in input.scope) {
    const groupId = input.scope.groupId;
    const g = targetGroupName === null ? undefined : { name: targetGroupName };
    const [member] = await tx
      .select({
        canRead: groupRoles.canRead,
        canCreate: groupRoles.canCreate,
        canEdit: groupRoles.canEdit,
        canDelete: groupRoles.canDelete,
        canManagePublicLink: groupRoles.canManagePublicLink,
      })
      .from(groupMembers)
      .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, input.userId)))
      .limit(1);
    if (!g && input.folderId !== null) throw new TxAbort(404, "folder_not_found", FOLDER_NOT_FOUND_MESSAGE);
    if (!g || !member || !member.canCreate) throw new TxAbort(404, "group_not_found", "No group with that id.");
    if (input.folderId !== null && folderPermissions({ kind: "group", groupId }, input.userId, member)?.createNote !== true) throw new TxAbort(403, "forbidden", NOTE_FOLDER_ROLE_FORBIDDEN_MESSAGE);
    target = { name: g.name, canRead: member.canRead, canEdit: member.canEdit, canDelete: member.canDelete, canManagePublicLink: member.canManagePublicLink };
    await hook?.("note-copy-target-locked", { noteId: input.sourceId, groupId });
  }

  if (input.folderId !== null) {
    const folder = await lockFolderInTx(tx, input.folderId, "key share");
    const wanted: FolderSpace = "groupId" in input.scope
      ? { kind: "group", groupId: input.scope.groupId }
      : { kind: "personal", ownerId: input.scope.ownerId };
    if (!folder || !sameFolderSpace(folderSpaceOfRow(folder), wanted)) throw new TxAbort(404, "folder_not_found", FOLDER_NOT_FOUND_MESSAGE);
    await hook?.("note-copy-folder-locked", { noteId: input.sourceId, folderId: input.folderId, ...("groupId" in input.scope ? { groupId: input.scope.groupId } : {}) });
  }

  const refs = await tx
    .select({ targetNoteId: noteReferences.targetNoteId, targetItemId: noteReferences.targetItemId })
    .from(noteReferences)
    .where(eq(noteReferences.noteId, input.sourceId));
  await hook?.("note-copy-references-read", { noteId: input.sourceId });
  const wantedNotes = refs.flatMap(r => (r.targetNoteId === null ? [] : [r.targetNoteId]));
  const wantedItems = refs.flatMap(r => (r.targetItemId === null ? [] : [r.targetItemId]));
  // One statement so the source and the notes it references are locked together in ascending id (folder delete and batch trash lock their notes FOR UPDATE that way); a reference added after the read above is not copied.
  const lockedNotes = await tx
    .select({ id: notes.id, title: notes.title, trashedAt: notes.deletedAt, groupId: notes.groupId })
    .from(notes)
    .where(wantedNotes.length === 0 ? eq(notes.id, input.sourceId) : or(eq(notes.id, input.sourceId), inArray(notes.id, wantedNotes)))
    .orderBy(asc(notes.id))
    .for("key share");
  const src = lockedNotes.find(n => n.id === input.sourceId && n.trashedAt === null && (peek.groupId === null || n.groupId === peek.groupId));
  if (!src) throw new TxAbort(404, "not_found", "No note with that id.");
  const liveNoteIds = lockedNotes.filter(n => n.id !== input.sourceId).map(n => n.id);
  const copies = input.references ? await lockReferenceCopiesInTx(tx, { noteId: input.sourceId, userId: input.userId, prepared: input.references }) : null;
  const liveItemIds = copies !== null
    ? copies.liveItemIds
    : wantedItems.length === 0
      ? []
      : (await tx.select({ id: spaceItems.id }).from(spaceItems).where(inArray(spaceItems.id, wantedItems)).orderBy(asc(spaceItems.id)).for("key share")).map(i => i.id);
  await hook?.("note-copy-locked", { noteId: input.sourceId });

  const preparedByOld = new Map(input.prepared.map(p => [p.oldId, p]));
  const owned = preparedByOld.size === 0 ? [] : await tx
    .select({ id: uploads.id, mime: uploads.mime, size: uploads.size, fileName: uploads.fileName })
    .from(uploads)
    .where(and(inArray(uploads.id, [...preparedByOld.keys()]), eq(uploads.noteId, input.sourceId)));
  const copied = owned.map(u => ({ ...u, prepared: preparedByOld.get(u.id)! }));
  await lockSourceExtractionsInTx(tx, owned.map(u => u.id));

  const incoming = copied.reduce((sum, c) => sum + c.size, 0) + (copies?.incomingBytes ?? 0);
  const targetSpace: StorageSpace = "groupId" in input.scope ? { kind: "group", id: input.scope.groupId } : { kind: "user", id: input.scope.ownerId };
  const spaceOpts = {
    lockTimeoutMs: input.lockTimeoutMs,
    hook,
    hookCtx: "groupId" in input.scope ? { noteId: input.sourceId, groupId: input.scope.groupId } : { noteId: input.sourceId },
  };
  await assertSpaceRoomInTx(tx, targetSpace, incoming, spaceOpts);
  // `assertSpaceRoomInTx` only locks when something is incoming; a new link needs the lock too.
  if (!(incoming > 0) && copies?.needsSpaceLock === true) await lockSpaceInTx(tx, targetSpace, spaceOpts);

  const tagTarget: TagSpace = "groupId" in input.scope ? { kind: "group", groupId: input.scope.groupId } : { kind: "personal", ownerId: input.scope.ownerId };
  const created = await insertNoteWithAutoSlug(tx, { scope: input.scope, folderId: input.folderId }, src.title, createHooks, { inTx: true });

  const mapping = new Map<string, string>();
  for (const c of copied) {
    await tx.insert(uploads).values({ id: c.prepared.newId, noteId: created.id, uploaderId: input.userId, chargedToId: input.userId, mime: c.mime, size: c.size, fileName: c.fileName });
    mapping.set(c.id.toLowerCase(), c.prepared.newId);
  }
  // Before commit, so a failed rename rolls the rows back and a committed row always has its file.
  for (const c of copied) await rename(c.prepared.tempPath, uploadFilePath(input.uploadsDir, c.prepared.newId));
  await copyExtractionsInTx(tx, mapping);
  rewriteUploadUrls(input.copy, mapping);

  // version 1, same shape as `persistNoteState`'s first write.
  await tx.insert(noteStates).values({ noteId: created.id, ydoc: Buffer.from(Y.encodeStateAsUpdate(input.copy.doc)), version: 1 });
  // Same transaction: a failure rolls the index back with the copy. `SearchIndexSkip` can't happen (the note was created in this transaction); if it did, fail the copy rather than swallow it.
  await replaceNoteSearchIndexInTx(tx, { noteId: created.id, sourceVersion: 1, extract: remapSearchExtractUploads(input.searchExtract, mapping) }, searchHooks);
  await replaceNoteKnowledgeIndexInTx(tx, { noteId: created.id, sourceVersion: 1, extract: input.knowledgeExtract }, knowledgeHooks);
  await copyNoteTagsInTx(tx, { sourceNoteId: src.id, targetNoteId: created.id, target: tagTarget, createdBy: input.userId });
  const references = copies === null ? null : await createItemCopiesInTx(tx, copies, input.userId);
  const itemIds = references === null ? liveItemIds : [...new Set(liveItemIds.map(id => references.map.get(id) ?? id))];
  await copyReferencesInTx(tx, created.id, input.userId, liveNoteIds, itemIds);
  const used = new Set(copied.map(c => c.prepared.newId));
  if (input.progress) input.progress.written = true;
  return { note: created, target, unusedTempIds: input.prepared.filter(p => !used.has(p.newId)).map(p => p.newId), references };
}

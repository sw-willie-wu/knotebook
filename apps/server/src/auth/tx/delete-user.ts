/**
 * Hard-deletes a disabled account (#73) after settling everything it owns. `notes.owner_id` and `space_items.owner_id` are RESTRICT, so every note and library item is
 * transferred or deleted first; everything else bound to the user is removed by the `users` row's ON DELETE CASCADE / SET NULL (see docs/known-limitations/accounts.md for the audit).
 * Lock order: target `users` row (NO KEY UPDATE, like disable/enable) → recipient `users` row (KEY SHARE) → groups the user belongs to (by id) → folder structure locks (by key) →
 * the user's folders and notes (by id) → library items (by id) → recipient's quota lock; the same order as the group transfer. The recipient's row stays KEY SHARE locked until
 * commit, so a concurrent delete or disable-then-delete of the recipient waits (a plain disable only needs `disabled_at`, which is re-read after the lock).
 * Every decision is explicit: `default` covers anything not listed, including items that appeared after the admin's preview. Rejection writes nothing.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { folders, groupMembers, groupRoles, groups, noteShares, notes, spaceItems, uploads, userAvatars, users } from "../../db/schema.js";
import { folderNameWithSuffix, normalizeFolderNameLoose } from "../../folders/names.js";
import { lockFolderSpacesInTx } from "../../folders/tx/lock.js";
import { createSystemTopFolderInTx } from "../../folders/tx/system-top.js";
import { countAdmins, lockGroup } from "../../groups/queries.js";
import type { GroupTestHook } from "../../groups/test-hook.js";
import { TxAbort } from "../../http/tx-abort.js";
import { userNotePath } from "../../notes/redirects.js";
import { deleteNotesInTx } from "../../notes/tx/delete-notes.js";
import { recordRedirectsInTx } from "../../notes/tx/redirects.js";
import { writeSlugInTx } from "../../notes/tx/write-slug.js";
import { mergeAndMoveSpaceItemsInTx } from "../../space-items/tx/transfer.js";
import { sumSpaceFileBytesSql } from "../../storage/space.js";
import { assertSpaceRoomInTx, lockSpaceInTx } from "../../storage/tx/quota.js";
import { moveNoteTagsInTx } from "../../tags/tx/space-change.js";

export type ItemDecision = "transfer" | "delete";
export interface DecisionMap { default: ItemDecision; overrides: Readonly<Record<string, ItemDecision>> }

export interface DeleteUserInput {
  /** Lowercased uuid. */
  targetId: string;
  by: string;
  /** Lowercased uuid, or null when everything is deleted. */
  transferTo: string | null;
  notes: DecisionMap;
  folders: DecisionMap;
  library: ItemDecision;
  /** Used when the target's display name has no usable characters. */
  fallbackFolderName: string;
  lockTimeoutMs: number;
}

export interface DeleteUserResult {
  transferredNoteIds: string[];
  deletedNoteIds: string[];
  /** Files to unlink after commit: note uploads, library files and avatar originals. */
  fileIds: string[];
}

export const NOT_DISABLED_MESSAGE = "Disable the account before deleting it.";
export const INVALID_RECIPIENT_MESSAGE = "The recipient must be another enabled account.";
export const RECIPIENT_REQUIRED_MESSAGE = "Choose an account to receive the transferred items.";

const CHUNK = 5000;
const decide = (map: DecisionMap, id: string): ItemDecision => map.overrides[id] ?? map.default;

function chunks<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

/** Shallowest first, so a folder's parent has moved before it does. */
function foldersByDepth<T extends { id: string; parentId: string | null }>(rows: readonly T[]): T[] {
  const byId = new Map(rows.map(r => [r.id, r]));
  const depth = (r: T): number => {
    let d = 0;
    for (let p = r.parentId === null ? undefined : byId.get(r.parentId); p; p = p.parentId === null ? undefined : byId.get(p.parentId)) d++;
    return d;
  };
  return rows.map(r => ({ r, d: depth(r) })).sort((a, b) => a.d - b.d || (a.r.id < b.r.id ? -1 : 1)).map(x => x.r);
}

export async function deleteUserInTx(tx: Tx, input: DeleteUserInput, hook?: GroupTestHook): Promise<DeleteUserResult> {
  const [target] = await tx
    .select({ id: users.id, handle: users.handle, displayName: users.displayName, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, input.targetId))
    .for("no key update");
  if (!target) throw new TxAbort(404, "user_not_found", "No user with that id.");
  if (target.disabledAt === null) throw new TxAbort(409, "user_not_disabled", NOT_DISABLED_MESSAGE);

  if (input.transferTo !== null) {
    const [recipient] = await tx.select({ id: users.id, disabledAt: users.disabledAt }).from(users).where(eq(users.id, input.transferTo)).for("key share");
    if (!recipient || recipient.disabledAt !== null || recipient.id === target.id) throw new TxAbort(400, "invalid_recipient", INVALID_RECIPIENT_MESSAGE);
  }

  // Memberships go with the user row, so a group left without a built-in admin would be unmanageable; locked before counting, as every membership change does.
  const memberships = await tx
    .select({ groupId: groupMembers.groupId, name: groups.name })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .where(eq(groupMembers.userId, target.id))
    .orderBy(asc(groupMembers.groupId));
  for (const m of memberships) {
    if (!(await lockGroup(tx, m.groupId))) continue;
    const [mine] = await tx
      .select({ builtin: groupRoles.builtin })
      .from(groupMembers)
      .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
      .where(and(eq(groupMembers.groupId, m.groupId), eq(groupMembers.userId, target.id)));
    if (mine?.builtin === "admin" && (await countAdmins(tx, m.groupId)) <= 1) {
      throw new TxAbort(409, "sole_group_admin", `The person is the only admin of the group "${m.name}". Make someone else a group admin or delete the group first.`);
    }
  }
  await hook?.("user-delete-locked", {});

  const spaces = [{ kind: "personal", ownerId: target.id } as const, ...(input.transferTo !== null ? [{ kind: "personal", ownerId: input.transferTo } as const] : [])];
  await lockFolderSpacesInTx(tx, spaces, { lockTimeoutMs: input.lockTimeoutMs, ...(hook ? { hook } : {}), hookCtx: {} });

  const ownFolders = await tx
    .select({ id: folders.id, parentId: folders.parentId, name: folders.name })
    .from(folders)
    .where(and(eq(folders.kind, "personal"), eq(folders.ownerId, target.id)))
    .orderBy(asc(folders.id))
    .for("update");
  const ownNotes = await tx
    .select({ id: notes.id, slug: notes.slug, folderId: notes.folderId, trashed: sql<boolean>`${notes.deletedAt} is not null` })
    .from(notes)
    .where(eq(notes.ownerId, target.id))
    .orderBy(asc(notes.id))
    .for("update");
  const items = await tx
    .select({ id: spaceItems.id, kind: spaceItems.kind })
    .from(spaceItems)
    .where(eq(spaceItems.ownerId, target.id))
    .orderBy(asc(spaceItems.id))
    .for("update");

  const moving = ownNotes.filter(n => decide(input.notes, n.id) === "transfer");
  const dropping = ownNotes.filter(n => decide(input.notes, n.id) === "delete");
  const keptFolders = ownFolders.filter(f => decide(input.folders, f.id) === "transfer");
  const libraryMoves = input.library === "transfer" && items.length > 0;
  const recipientId = input.transferTo;
  if (recipientId === null && (moving.length > 0 || keptFolders.length > 0 || libraryMoves)) throw new TxAbort(400, "recipient_required", RECIPIENT_REQUIRED_MESSAGE);

  const fileIds: string[] = [];
  if (recipientId !== null) {
    const recipient = { kind: "user", id: recipientId } as const;
    const spaceOpts = { lockTimeoutMs: input.lockTimeoutMs, ...(hook ? { hook } : {}), hookCtx: {} };
    // The notes are locked FOR UPDATE, which blocks uploads (they take KEY SHARE on the note), so these sums are final.
    const sized = await tx
      .select({ noteId: uploads.noteId, bytes: sql<string>`sum(${uploads.size})::bigint` })
      .from(uploads)
      .innerJoin(notes, eq(notes.id, uploads.noteId))
      .where(eq(notes.ownerId, target.id))
      .groupBy(uploads.noteId);
    const movingIds = new Set(moving.map(n => n.id));
    let incoming = sized.reduce((sum, r) => sum + (movingIds.has(r.noteId) ? Number(r.bytes) : 0), 0);
    if (libraryMoves) {
      const [files] = await tx.select({ bytes: sumSpaceFileBytesSql({ kind: "user", id: target.id }) }).from(users).where(eq(users.id, target.id));
      incoming += files?.bytes ?? 0;
    }
    await assertSpaceRoomInTx(tx, recipient, incoming, spaceOpts);
    // `assertSpaceRoomInTx` only locks when something is incoming; merging a same-URL link must still exclude a concurrent add of it.
    if (!(incoming > 0)) await lockSpaceInTx(tx, recipient, spaceOpts);
    if (libraryMoves) await mergeAndMoveSpaceItemsInTx(tx, { ownerId: target.id }, recipientId);
  }
  if (input.library === "delete" && items.length > 0) {
    const removed = await tx.delete(spaceItems).where(eq(spaceItems.ownerId, target.id)).returning({ id: spaceItems.id, kind: spaceItems.kind });
    fileIds.push(...removed.filter(i => i.kind === "file").map(i => i.id));
  }

  for (const part of chunks(dropping.map(n => n.id))) fileIds.push(...(await deleteNotesInTx(tx, part)));

  if (recipientId !== null && (moving.length > 0 || keptFolders.length > 0)) {
    const keptIds = new Set(keptFolders.map(f => f.id));
    // A kept folder under a deleted one is rescued into the same new top folder as the kept roots.
    const underTop = keptFolders.filter(f => f.parentId === null || !keptIds.has(f.parentId));
    const strandedNotes = moving.filter(n => n.folderId !== null && !n.trashed && !keptIds.has(n.folderId));
    let top: { id: string; name: string } | null = null;
    if (underTop.length > 0 || strandedNotes.length > 0) {
      top = await createSystemTopFolderInTx(tx, { ownerId: recipientId, baseName: normalizeFolderNameLoose(target.displayName, input.fallbackFolderName), by: input.by });
    }
    const taken = new Set<string>();
    const placement = new Map<string, { parentId: string | null; name: string }>();
    for (const f of keptFolders) {
      if (top !== null && underTop.includes(f)) {
        let name = f.name;
        for (let n = 2; taken.has(name.toLowerCase()); n++) name = folderNameWithSuffix(f.name, n);
        taken.add(name.toLowerCase());
        placement.set(f.id, { parentId: top.id, name });
      } else {
        placement.set(f.id, { parentId: f.parentId, name: f.name });
      }
    }
    // One folder per statement: the same-space trigger runs after each statement, so parents move before their children.
    for (const f of foldersByDepth(keptFolders)) {
      const p = placement.get(f.id)!;
      await tx.update(folders).set({ ownerId: recipientId, parentId: p.parentId, name: p.name }).where(eq(folders.id, f.id));
    }

    const redirects: Array<{ path: string; noteId: string }> = [];
    for (const row of moving) {
      const folderId = row.folderId !== null && keptIds.has(row.folderId) ? row.folderId : row.trashed ? null : top !== null && row.folderId !== null ? top.id : null;
      await writeSlugInTx(
        tx,
        { ownerId: recipientId },
        { base: row.slug },
        async slug => {
          await tx
            .update(notes)
            .set({ ownerId: recipientId, slug, prevSlug: null, publicToken: null, publicSlug: null, folderId })
            .where(eq(notes.id, row.id));
        },
        { excludeNoteId: row.id },
      );
      await moveNoteTagsInTx(tx, { noteId: row.id, source: { kind: "personal", ownerId: target.id }, target: { kind: "personal", ownerId: recipientId }, createdBy: input.by });
      redirects.push({ path: userNotePath(target.handle, row.slug), noteId: row.id });
    }
    for (const r of redirects) await recordRedirectsInTx(tx, [r.path], r.noteId);

    // The recipient may have been a sharee of a moved note; owners need no share row.
    await tx.delete(noteShares).where(and(eq(noteShares.userId, recipientId), inArray(noteShares.noteId, sql`(select id from ${notes} where ${notes.ownerId} = ${recipientId})`)));
    await tx.update(uploads).set({ chargedToId: recipientId }).where(and(eq(uploads.chargedToId, target.id), inArray(uploads.noteId, sql`(select id from ${notes} where ${notes.ownerId} = ${recipientId})`)));
  }

  // Folders left behind (and their trash snapshots' parents) go; kept ones already belong to the recipient.
  await tx.delete(folders).where(and(eq(folders.kind, "personal"), eq(folders.ownerId, target.id)));

  const avatars = await tx.select({ originalFile: userAvatars.originalFile }).from(userAvatars).where(eq(userAvatars.userId, target.id));
  fileIds.push(...avatars.map(a => a.originalFile));
  await tx.delete(users).where(eq(users.id, target.id));
  return { transferredNoteIds: moving.map(n => n.id), deletedNoteIds: dropping.map(n => n.id), fileIds };
}

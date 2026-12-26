/**
 * Hard-deletes a disabled account (#73). `notes.owner_id` and `space_items.owner_id` are RESTRICT, so every note and library item is kept (moved to the
 * caller) or deleted first; the rest bound to the user goes with the `users` row's ON DELETE CASCADE / SET NULL.
 * Lock order: target and caller `users` rows (NO KEY UPDATE, id order, like demote and disable) → the target's groups (by id) → both personal folder
 * structure locks → the target's folders, notes and library items (FOR UPDATE, by id) → the caller's space lock; the same order as the group transfer.
 * A row that becomes the target's after these locks is either serialised behind them (a group transfer to the target waits on `lockGroup` and then finds
 * no admin membership; a note-path library upload waits on the note row), makes the final `DELETE users` fail with 23503, or, for a group membership,
 * is found by the re-read under the row's FOR UPDATE just before it.
 * The id lists must name exactly what the account owns once locked, or nothing is written (409 `deletion_preview_stale`).
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { AccountDeletionChoices } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { folders, groupMembers, groupRoles, groups, noteShares, notes, spaceItems, userAvatars, users } from "../../db/schema.js";
import { folderNameWithSuffix, normalizeFolderNameLoose } from "../../folders/names.js";
import { lockFolderSpacesInTx } from "../../folders/tx/lock.js";
import { createSystemTopFolderInTx } from "../../folders/tx/system-top.js";
import { countAdmins } from "../../groups/queries.js";
import type { GroupTestHook } from "../../groups/test-hook.js";
import { TxAbort } from "../../http/tx-abort.js";
import { userNotePath } from "../../notes/redirects.js";
import { deleteNotesInTx } from "../../notes/tx/delete-notes.js";
import { recordRedirectsInTx } from "../../notes/tx/redirects.js";
import { clearPendingVersionStateInTx } from "../../notes/tx/versions.js";
import { writeSlugInTx } from "../../notes/tx/write-slug.js";
import { mergeAndMoveSpaceItemsInTx } from "../../space-items/tx/transfer.js";
import { lockSpaceInTx } from "../../storage/tx/quota.js";
import { moveNoteTagsInTx } from "../../tags/tx/space-change.js";

export interface DeleteUserInput {
  /** Lowercased uuid. */
  targetId: string;
  /** The site admin performing the deletion; receives everything kept. */
  by: string;
  /** Lowercased ids; an id listed twice, or in both lists, makes the request stale. */
  notes: AccountDeletionChoices;
  folders: AccountDeletionChoices;
  library: AccountDeletionChoices;
  lockTimeoutMs: number;
}

export interface DeleteUserResult {
  targetHandle: string;
  callerHandle: string;
  keptNoteIds: string[];
  deletedNoteIds: string[];
  folders: { kept: number; deleted: number };
  library: { kept: number; deleted: number };
  topFolderId: string | null;
  /** Files to unlink after commit: note uploads, library files and avatar originals. */
  fileIds: string[];
}

export const NOT_DISABLED_MESSAGE = "Disable the account before deleting it.";
export const DELETION_PREVIEW_STALE_MESSAGE = "What the account owns changed. Review the list again.";

const CHUNK = 5000;

function chunks<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

/** Shallowest first, so a folder's parent has moved before it does. Depth in the whole `tree`, so a folder that was already at the root claims its name before one lifted out of a deleted folder. */
function foldersByDepth<T extends { id: string; parentId: string | null }>(rows: readonly T[], tree: readonly T[]): T[] {
  const byId = new Map(tree.map(r => [r.id, r]));
  const depth = (r: T): number => {
    let d = 0;
    for (let p = r.parentId === null ? undefined : byId.get(r.parentId); p; p = p.parentId === null ? undefined : byId.get(p.parentId)) d++;
    return d;
  };
  return rows.map(r => ({ r, d: depth(r) })).sort((a, b) => a.d - b.d || (a.r.id < b.r.id ? -1 : 1)).map(x => x.r);
}

function sameIds(found: readonly { id: string }[], choices: AccountDeletionChoices): boolean {
  const listed = new Set([...choices.keep, ...choices.delete]);
  return listed.size === choices.keep.length + choices.delete.length && listed.size === found.length && found.every(r => listed.has(r.id));
}

export async function deleteUserInTx(tx: Tx, input: DeleteUserInput, hook?: GroupTestHook): Promise<DeleteUserResult> {
  const locked = await tx
    .select({ id: users.id, handle: users.handle, displayName: users.displayName, disabledAt: users.disabledAt, isAdmin: users.isAdmin })
    .from(users)
    .where(inArray(users.id, [input.targetId, input.by]))
    .orderBy(asc(users.id))
    .for("no key update");
  const target = locked.find(u => u.id === input.targetId);
  const caller = locked.find(u => u.id === input.by);
  if (!target) throw new TxAbort(404, "user_not_found", "No user with that id.");
  if (target.disabledAt === null) throw new TxAbort(409, "user_not_disabled", NOT_DISABLED_MESSAGE);
  if (!caller || caller.disabledAt !== null || !caller.isAdmin) throw new TxAbort(403, "forbidden", "Only site admins can do this.");

  // Memberships go with the user row, so a group left without a built-in admin would be unmanageable; locked before counting, as every membership change does.
  const memberships = await tx
    .select({ groupId: groupMembers.groupId, name: groups.name })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .where(eq(groupMembers.userId, target.id))
    .orderBy(asc(groupMembers.groupId));
  for (const m of memberships) {
    // NO KEY UPDATE, not lockGroup's FOR UPDATE: it still excludes membership and role changes (they take lockGroup) while the group's note writes (KEY SHARE) go on during a long deletion.
    const [g] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, m.groupId)).for("no key update");
    if (!g) continue;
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

  const spaceOpts = { lockTimeoutMs: input.lockTimeoutMs, ...(hook ? { hook } : {}), hookCtx: {} };
  await lockFolderSpacesInTx(tx, [{ kind: "personal", ownerId: target.id }, { kind: "personal", ownerId: caller.id }], spaceOpts);

  const ownFolders = await tx
    // lower() as the database computes it: the sibling-name index uses it, and JS case mapping differs for a few characters.
    .select({ id: folders.id, parentId: folders.parentId, name: folders.name, nameKey: sql<string>`lower(${folders.name})` })
    .from(folders)
    .where(and(eq(folders.kind, "personal"), eq(folders.ownerId, target.id)))
    .orderBy(asc(folders.id))
    .for("update");
  const ownNotes = await tx
    .select({
      id: notes.id,
      slug: notes.slug,
      folderId: notes.folderId,
      trashed: sql<boolean>`${notes.deletedAt} is not null`,
      hasSnapshot: sql<boolean>`coalesce(jsonb_typeof(${notes.trashFolderPath}) = 'array' and jsonb_array_length(${notes.trashFolderPath}) > 0, false)`,
    })
    .from(notes)
    .where(eq(notes.ownerId, target.id))
    .orderBy(asc(notes.id))
    .for("update");
  const items = await tx
    .select({ id: spaceItems.id })
    .from(spaceItems)
    .where(eq(spaceItems.ownerId, target.id))
    .orderBy(asc(spaceItems.id))
    .for("update");

  if (!sameIds(ownNotes, input.notes) || !sameIds(ownFolders, input.folders) || !sameIds(items, input.library)) {
    throw new TxAbort(409, "deletion_preview_stale", DELETION_PREVIEW_STALE_MESSAGE);
  }

  // Taken even with nothing incoming: the link merge must exclude a concurrent add of the same URL to the caller's library. No room check: the deletion is never refused for space.
  await lockSpaceInTx(tx, { kind: "user", id: caller.id }, spaceOpts);

  const keepNote = new Set(input.notes.keep);
  const keepFolder = new Set(input.folders.keep);
  const keepItem = new Set(input.library.keep);
  const keptNotes = ownNotes.filter(n => keepNote.has(n.id));
  const deletedNotes = ownNotes.filter(n => !keepNote.has(n.id));
  const keptFolders = ownFolders.filter(f => keepFolder.has(f.id));
  const deletedItemIds = items.filter(i => !keepItem.has(i.id)).map(i => i.id);
  const fileIds: string[] = [];

  // Before the move: once moved, these would be the caller's items and be merged or kept with the rest.
  if (deletedItemIds.length > 0) {
    const removed = await tx
      .delete(spaceItems)
      .where(and(sql`${spaceItems.id} = any(${sql.param(deletedItemIds)}::uuid[])`, eq(spaceItems.ownerId, target.id)))
      .returning({ id: spaceItems.id, kind: spaceItems.kind });
    fileIds.push(...removed.filter(i => i.kind === "file").map(i => i.id));
  }
  if (deletedItemIds.length < items.length) await mergeAndMoveSpaceItemsInTx(tx, { ownerId: target.id }, caller.id);

  for (const part of chunks(deletedNotes.map(n => n.id))) fileIds.push(...(await deleteNotesInTx(tx, part)));

  let top: { id: string; name: string } | null = null;
  if (keptNotes.length > 0 || keptFolders.length > 0) {
    top = await createSystemTopFolderInTx(tx, { ownerId: caller.id, baseName: normalizeFolderNameLoose(target.displayName, target.handle), by: caller.id });
    const topId = top.id;
    const topName = top.name;

    const placement = new Map<string, { parentId: string; name: string }>();
    const taken = new Set<string>();
    for (const f of foldersByDepth(keptFolders, ownFolders)) {
      if (f.parentId !== null && keepFolder.has(f.parentId)) {
        placement.set(f.id, { parentId: f.parentId, name: f.name });
        continue;
      }
      let name = f.name;
      let key = f.nameKey;
      for (let n = 2; taken.has(key); n++) {
        name = folderNameWithSuffix(f.name, n);
        key = (await tx.execute<{ k: string }>(sql`select lower(${name}::text) as k`)).rows[0]!.k;
      }
      taken.add(key);
      placement.set(f.id, { parentId: topId, name });
    }
    // One folder per statement: the same-space trigger runs after each statement, so parents move before their children.
    for (const f of foldersByDepth(keptFolders, ownFolders)) {
      const p = placement.get(f.id)!;
      await tx.update(folders).set({ ownerId: caller.id, parentId: p.parentId, name: p.name }).where(eq(folders.id, f.id));
    }

    // Where restore rebuilds a trashed note whose folder is deleted: under its nearest kept ancestor's new place, else under the top folder.
    const byId = new Map(ownFolders.map(f => [f.id, f]));
    const keptPath = (id: string): string[] => {
      const p = placement.get(id)!;
      return p.parentId === topId ? [topName, p.name] : [...keptPath(p.parentId), p.name];
    };
    const restorePath = (id: string): string[] => {
      const f = byId.get(id)!;
      const above = f.parentId === null ? [topName] : keepFolder.has(f.parentId) ? keptPath(f.parentId) : restorePath(f.parentId);
      return [...above, f.name];
    };

    for (const row of keptNotes) {
      const place = row.folderId !== null && keepFolder.has(row.folderId)
        ? {}
        : !row.trashed
          ? { folderId: topId }
          : row.folderId !== null
            ? { folderId: null, trashFolderPath: restorePath(row.folderId) }
            : row.hasSnapshot
              ? { trashFolderPath: sql`jsonb_build_array(${topName}::text) || ${notes.trashFolderPath}` }
              : { folderId: topId };
      await writeSlugInTx(
        tx,
        { ownerId: caller.id },
        { base: row.slug },
        async slug => {
          await tx
            .update(notes)
            .set({ ownerId: caller.id, slug, prevSlug: null, publicToken: null, publicSlug: null, ...place })
            .where(eq(notes.id, row.id));
        },
        { excludeNoteId: row.id },
      );
      await clearPendingVersionStateInTx(tx, row.id);
      await moveNoteTagsInTx(tx, { noteId: row.id, source: { kind: "personal", ownerId: target.id }, target: { kind: "personal", ownerId: caller.id }, createdBy: caller.id });
      await recordRedirectsInTx(tx, [userNotePath(target.handle, row.slug)], row.id);
    }

    await tx
      .delete(noteShares)
      .where(and(eq(noteShares.userId, caller.id), sql`${noteShares.noteId} = any(${sql.param(keptNotes.map(n => n.id))}::uuid[])`));
  }

  // After the note moves: the trashed notes' snapshots must be written before these folders go.
  await tx.delete(folders).where(and(eq(folders.kind, "personal"), eq(folders.ownerId, target.id)));

  const avatars = await tx.select({ originalFile: userAvatars.originalFile }).from(userAvatars).where(eq(userAvatars.userId, target.id));
  fileIds.push(...avatars.map(a => a.originalFile));
  await hook?.("user-delete-before-final", {});
  // Adding a member only key-shares this row, so a group joined after the membership read above was neither locked nor checked, and the cascade could take its last admin.
  // FOR UPDATE waits for such an insert to commit and holds off later ones until this commits; a group found now that wasn't checked makes the request stale.
  await tx.select({ id: users.id }).from(users).where(eq(users.id, target.id)).for("update");
  const checked = new Set(memberships.map(m => m.groupId));
  const joined = await tx.select({ groupId: groupMembers.groupId }).from(groupMembers).where(eq(groupMembers.userId, target.id));
  if (joined.some(j => !checked.has(j.groupId))) throw new TxAbort(409, "deletion_preview_stale", DELETION_PREVIEW_STALE_MESSAGE);
  await tx.delete(users).where(eq(users.id, target.id));
  return {
    targetHandle: target.handle,
    callerHandle: caller.handle,
    keptNoteIds: keptNotes.map(n => n.id),
    deletedNoteIds: deletedNotes.map(n => n.id),
    folders: { kept: keptFolders.length, deleted: ownFolders.length - keptFolders.length },
    library: { kept: items.length - deletedItemIds.length, deleted: deletedItemIds.length },
    topFolderId: top?.id ?? null,
    fileIds,
  };
}

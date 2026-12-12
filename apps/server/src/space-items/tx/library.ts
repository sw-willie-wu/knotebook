/**
 * Library-page writes have no note to lock. Lock order: the users/groups row FOR KEY SHARE (conflicts with the FOR UPDATE that group
 * deletion and member or role changes take), then the space advisory lock when a link may be created; a library upload uses the same order.
 * Membership and delete rights are read again under the row lock, in a new statement, so a demotion committed while the request waited is seen.
 */
import { and, eq } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { spaceItems } from "../../db/schema.js";
import type { GroupTestHook } from "../../groups/test-hook.js";
import { TxAbort } from "../../http/tx-abort.js";
import { deleteRightForSpace, libraryAccess } from "../../references/access.js";
import {
  LIBRARY_FORBIDDEN_MESSAGE,
  LIBRARY_SPACE_NOT_FOUND_MESSAGE,
  SPACE_ITEM_DELETE_FORBIDDEN_MESSAGE,
  SPACE_ITEM_NOT_A_LINK_MESSAGE,
  SPACE_ITEM_NOT_FOUND_MESSAGE,
} from "../../references/messages.js";
import { spaceOfNote, type StorageSpace } from "../../storage/space.js";
import { lockSpaceInTx, lockSpaceRowInTx } from "../../storage/tx/quota.js";
import { findOrCreateSpaceLinkInTx } from "./links.js";

async function assertLibraryMemberInTx(tx: Tx, userId: string, space: StorageSpace, notFoundMessage: string): Promise<void> {
  const access = await libraryAccess(tx, userId, space);
  if (access === "not_found") throw new TxAbort(404, "not_found", notFoundMessage);
  if (access === "forbidden") throw new TxAbort(403, "forbidden", LIBRARY_FORBIDDEN_MESSAGE);
}

/** `url` and `title` must already be through `normalizeLinkUrl` / `normalizeLinkTitle`. */
export async function addLibraryLinkInTx(
  tx: Tx,
  input: { space: StorageSpace; userId: string; url: string; title: string | null; lockTimeoutMs: number },
  hook?: GroupTestHook,
): Promise<{ itemId: string; created: boolean }> {
  if (!(await lockSpaceRowInTx(tx, input.space))) throw new TxAbort(404, "not_found", LIBRARY_SPACE_NOT_FOUND_MESSAGE);
  await assertLibraryMemberInTx(tx, input.userId, input.space, LIBRARY_SPACE_NOT_FOUND_MESSAGE);
  await lockSpaceInTx(tx, input.space, {
    lockTimeoutMs: input.lockTimeoutMs,
    hook,
    hookCtx: input.space.kind === "group" ? { groupId: input.space.id } : {},
  });
  return findOrCreateSpaceLinkInTx(tx, { space: input.space, url: input.url, title: input.title, createdBy: input.userId });
}

/** `itemId` must already pass `UUID_RE`. */
async function lockItemSpaceInTx(tx: Tx, itemId: string, userId: string): Promise<{ kind: string; createdBy: string | null; space: StorageSpace }> {
  const [peek] = await tx.select({ ownerId: spaceItems.ownerId, groupId: spaceItems.groupId }).from(spaceItems).where(eq(spaceItems.id, itemId));
  if (!peek) throw new TxAbort(404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
  const space = spaceOfNote(peek);
  if (!(await lockSpaceRowInTx(tx, space))) throw new TxAbort(404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
  // Read again after the wait: a group deleted in transfer mode moves its items to the recipient's personal space.
  const [item] = await tx
    .select({ kind: spaceItems.kind, createdBy: spaceItems.createdBy })
    .from(spaceItems)
    .where(and(eq(spaceItems.id, itemId), space.kind === "user" ? eq(spaceItems.ownerId, space.id) : eq(spaceItems.groupId, space.id)));
  if (!item) throw new TxAbort(404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
  await assertLibraryMemberInTx(tx, userId, space, SPACE_ITEM_NOT_FOUND_MESSAGE);
  return { ...item, space };
}

/** `title` must already be through `normalizeLinkTitle`. */
export async function renameLinkInTx(tx: Tx, input: { itemId: string; userId: string; title: string | null }): Promise<void> {
  const item = await lockItemSpaceInTx(tx, input.itemId, input.userId);
  if (item.kind !== "link") throw new TxAbort(400, "invalid_body", SPACE_ITEM_NOT_A_LINK_MESSAGE);
  await tx.update(spaceItems).set({ title: input.title }).where(eq(spaceItems.id, input.itemId));
}

/** Reference rows go with the item (ON DELETE CASCADE). A file's bytes stay on disk until the caller deletes them after commit. */
export async function deleteSpaceItemInTx(tx: Tx, input: { itemId: string; userId: string }): Promise<{ kind: string }> {
  const item = await lockItemSpaceInTx(tx, input.itemId, input.userId);
  if (!(await deleteRightForSpace(tx, input.userId, item.space))(item.createdBy)) {
    throw new TxAbort(403, "forbidden", SPACE_ITEM_DELETE_FORBIDDEN_MESSAGE);
  }
  const [deleted] = await tx.delete(spaceItems).where(eq(spaceItems.id, input.itemId)).returning({ kind: spaceItems.kind });
  if (!deleted) throw new TxAbort(404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
  return { kind: deleted.kind };
}

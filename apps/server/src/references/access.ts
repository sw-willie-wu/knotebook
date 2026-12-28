import { and, eq, sql } from "drizzle-orm";
import { isSpaceLibraryMember } from "@knotebook/shared";
import type { DbOrTx } from "../db/tx.js";
import { groupMembers, groupRoles, noteReferences, notes, spaceItems } from "../db/schema.js";
import { UUID_RE, resolveNoteAccess, trashRightFromRow, trashedAccessQuery } from "../notes/service.js";
import { spaceLockKey, spaceOfNote, type StorageSpace } from "../storage/space.js";

export type ItemReadVia = { noteId: string } | null;
export type ItemReadResult = "ok" | "forbidden" | "not_found";

type SpaceItemRow = typeof spaceItems.$inferSelect;

const roleFlags = { read: groupRoles.canRead, edit: groupRoles.canEdit, delete: groupRoles.canDelete, manageGroup: groupRoles.canManageGroup };

/** Only the role's own flags count: a site admin who is not a member is never a library member. */
async function memberRole(db: DbOrTx, groupId: string, userId: string) {
  const [role] = await db
    .select(roleFlags)
    .from(groupMembers)
    .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
    .limit(1);
  return role;
}

export async function librarySpaceKeys(db: DbOrTx, userId: string, spaces: readonly StorageSpace[]): Promise<Set<string>> {
  const out = new Set<string>();
  const groupIds = new Set<string>();
  for (const s of spaces) {
    if (s.kind === "user") {
      if (s.id.toLowerCase() === userId.toLowerCase()) out.add(spaceLockKey(s));
    } else groupIds.add(s.id.toLowerCase());
  }
  if (groupIds.size === 0) return out;
  const roles = await db
    .select({ groupId: groupMembers.groupId, ...roleFlags })
    .from(groupMembers)
    .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(and(sql`${groupMembers.groupId} = any(${sql.param([...groupIds])}::uuid[])`, eq(groupMembers.userId, userId)));
  for (const { groupId, ...role } of roles) if (isSpaceLibraryMember(role)) out.add(spaceLockKey({ kind: "group", id: groupId }));
  return out;
}

export async function isLibraryMember(db: DbOrTx, userId: string, space: StorageSpace): Promise<boolean> {
  return (await librarySpaceKeys(db, userId, [space])).has(spaceLockKey(space));
}

/** "not_found" for anyone outside the space, a site admin who isn't a group member included; "forbidden" for a group member whose role isn't a library role. `space.id` may be unvalidated input. */
export async function libraryAccess(db: DbOrTx, userId: string, space: StorageSpace): Promise<ItemReadResult> {
  if (space.kind === "user") return space.id.toLowerCase() === userId.toLowerCase() ? "ok" : "not_found";
  if (!UUID_RE.test(space.id)) return "not_found";
  const role = await memberRole(db, space.id, userId);
  if (role === undefined) return "not_found";
  return isSpaceLibraryMember(role) ? "ok" : "forbidden";
}

/** A role that can only delete, without edit or manage, has no right here. One query per space, so a list can ask once and test each row's creator. */
export async function deleteRightForSpace(db: DbOrTx, userId: string, space: StorageSpace): Promise<(createdBy: string | null) => boolean> {
  if (space.kind === "user") {
    const own = space.id.toLowerCase() === userId.toLowerCase();
    return () => own;
  }
  const role = await memberRole(db, space.id, userId);
  if (role === undefined) return () => false;
  // Both branches imply library membership (manage+read, or edit), so no separate membership check is needed.
  const manages = role.manageGroup && role.read;
  return createdBy => manages || (createdBy === userId && role.edit && role.delete);
}

export async function canDeleteSpaceItem(
  db: DbOrTx,
  userId: string,
  item: { ownerId: string | null; groupId: string | null; createdBy: string | null },
): Promise<boolean> {
  return (await deleteRightForSpace(db, userId, spaceOfNote(item)))(item.createdBy);
}

async function readViaNote(db: DbOrTx, userId: string, item: SpaceItemRow, noteId: string, otherSpaceOk = false): Promise<ItemReadResult> {
  if (!UUID_RE.test(noteId)) return "forbidden";
  const [note] = await db
    .select({ ownerId: notes.ownerId, groupId: notes.groupId, trashedAt: notes.deletedAt })
    .from(notes)
    .where(eq(notes.id, noteId))
    .limit(1);
  if (note === undefined) return "forbidden";
  if (!otherSpaceOk && spaceLockKey(spaceOfNote(note)) !== spaceLockKey(spaceOfNote(item))) return "forbidden";
  const [ref] = await db
    .select({ id: noteReferences.id })
    .from(noteReferences)
    .where(and(eq(noteReferences.noteId, noteId), eq(noteReferences.targetItemId, item.id)))
    .limit(1);
  if (ref === undefined) return "forbidden";
  const readable = note.trashedAt === null
    ? (await resolveNoteAccess(db, userId, noteId)).role !== "none"
    : trashRightFromRow((await trashedAccessQuery(db, userId, noteId))[0], userId);
  return readable ? "ok" : "forbidden";
}

export async function loadSpaceItem(db: DbOrTx, itemId: string): Promise<SpaceItemRow | undefined> {
  if (!UUID_RE.test(itemId)) return undefined;
  return (await db.select().from(spaceItems).where(eq(spaceItems.id, itemId)).limit(1))[0];
}

/**
 * `canReadSpaceItem` with `via`, except that a library member also needs the note to reference the item and to be readable: transfer
 * tokens are bound to a note and must stop working when the note stops referencing the item, even for a member.
 */
export async function canReadReferencedSpaceItem(db: DbOrTx, userId: string, itemId: string, noteId: string): Promise<ItemReadResult> {
  const item = await loadSpaceItem(db, itemId);
  if (item === undefined) return "not_found";
  return readViaNote(db, userId, item, noteId, await isLibraryMember(db, userId, spaceOfNote(item)));
}

export async function canReadSpaceItem(db: DbOrTx, userId: string, itemId: string, via: ItemReadVia): Promise<ItemReadResult> {
  const item = await loadSpaceItem(db, itemId);
  if (item === undefined) return "not_found";
  if (await isLibraryMember(db, userId, spaceOfNote(item))) return "ok";
  return via === null ? "forbidden" : readViaNote(db, userId, item, via.noteId);
}

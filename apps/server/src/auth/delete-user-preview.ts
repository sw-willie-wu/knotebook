import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { apiTokens, folders, groupMembers, groupRoles, groups, noteShares, notes, spaceItems, users } from "../db/schema.js";

export interface DeletePreviewNote { id: string; title: string; folderId: string | null; trashed: boolean; sharedWith: number; uploadBytes: number }
export interface DeletePreviewFolder { id: string; parentId: string | null; name: string; noteCount: number }

export interface DeletePreviewDto {
  user: { id: string; email: string; handle: string; displayName: string; disabled: boolean };
  notes: DeletePreviewNote[];
  folders: DeletePreviewFolder[];
  library: { files: number; links: number; bytes: number };
  /** What is removed without a choice. */
  cleanup: { sharedWithUser: number; groups: number; apiTokens: number };
  /** Groups only this person administers: the deletion is refused until someone else does. */
  soleAdminGroups: Array<{ id: string; name: string }>;
}

/** The correlated subqueries spell out table names: in a single-table select drizzle drops the qualifier from column references, and `id` would then resolve to the inner table.
 * Read-only and unlocked: the deletion re-reads and locks everything, so this only informs the admin's choices. Null = no such user. */
export async function readDeletePreview(db: Db, userId: string): Promise<DeletePreviewDto | null> {
  const [user] = await db
    .select({ id: users.id, email: users.email, handle: users.handle, displayName: users.displayName, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) return null;

  const noteRows = await db
    .select({
      id: notes.id,
      title: notes.title,
      folderId: notes.folderId,
      trashed: sql<boolean>`${notes.deletedAt} is not null`,
      sharedWith: sql<number>`(select count(*)::int from note_shares s where s.note_id = notes.id)`,
      uploadBytes: sql<number>`(select coalesce(sum(u.size), 0)::bigint from uploads u where u.note_id = notes.id)`.mapWith(Number),
    })
    .from(notes)
    .where(eq(notes.ownerId, userId))
    .orderBy(asc(notes.title), asc(notes.id));
  const folderRows = await db
    .select({
      id: folders.id,
      parentId: folders.parentId,
      name: folders.name,
      noteCount: sql<number>`(select count(*)::int from notes n where n.folder_id = folders.id)`,
    })
    .from(folders)
    .where(and(eq(folders.kind, "personal"), eq(folders.ownerId, userId)))
    .orderBy(asc(folders.name), asc(folders.id));
  const [lib] = await db
    .select({
      files: sql<number>`count(*) filter (where ${spaceItems.kind} = 'file')::int`,
      links: sql<number>`count(*) filter (where ${spaceItems.kind} = 'link')::int`,
      bytes: sql<number>`coalesce(sum(${spaceItems.size}), 0)::bigint`.mapWith(Number),
    })
    .from(spaceItems)
    .where(eq(spaceItems.ownerId, userId));
  const [shared] = await db.select({ n: sql<number>`count(*)::int` }).from(noteShares).where(eq(noteShares.userId, userId));
  const [apiTokenCount] = await db.select({ n: sql<number>`count(*)::int` }).from(apiTokens).where(eq(apiTokens.userId, userId));
  const memberships = await db
    .select({ id: groups.id, name: groups.name, builtin: groupRoles.builtin })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(eq(groupMembers.userId, userId))
    .orderBy(asc(groups.name), asc(groups.id));
  const soleAdminGroups: Array<{ id: string; name: string }> = [];
  for (const m of memberships) {
    if (m.builtin !== "admin") continue;
    const [admins] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(groupMembers)
      .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
      .where(and(eq(groupMembers.groupId, m.id), eq(groupRoles.builtin, "admin")));
    if ((admins?.n ?? 0) <= 1) soleAdminGroups.push({ id: m.id, name: m.name });
  }

  return {
    user: { id: user.id, email: user.email, handle: user.handle, displayName: user.displayName, disabled: user.disabledAt !== null },
    notes: noteRows,
    folders: folderRows,
    library: { files: lib?.files ?? 0, links: lib?.links ?? 0, bytes: lib?.bytes ?? 0 },
    cleanup: { sharedWithUser: shared?.n ?? 0, groups: memberships.length, apiTokens: apiTokenCount?.n ?? 0 },
    soleAdminGroups,
  };
}

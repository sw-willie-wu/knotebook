import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import type { AccountDeletionPreviewDto } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import {
  aiConversations, apiTokens, folders, groupMembers, groupRoles, groups, noteAiEdits, noteComments, noteFavorites, noteReferenceEvents, noteShares, notes,
  personalAiActions, spaceItems, tags, users,
} from "../db/schema.js";
import { normalizeFolderNameLoose } from "../folders/names.js";
import { readSpaceUsage } from "../storage/usage.js";

/** The correlated subqueries spell out table names: in a single-table select drizzle drops the qualifier from column references, and `id` would then resolve to the inner table.
 * Read-only and unlocked: the deletion re-reads and locks everything, so this only informs the admin's choices. Null = no such user. */
export async function readDeletePreview(db: Db, userId: string, callerId: string): Promise<AccountDeletionPreviewDto | null> {
  const [user] = await db
    .select({ id: users.id, email: users.email, handle: users.handle, displayName: users.displayName, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) return null;

  // `is distinct from`: a group note has no owner, and `<>` would leave references from it uncounted.
  const notOwnedBy = sql`src.owner_id is distinct from ${userId}`;
  const noteRows = await db
    .select({
      id: notes.id,
      title: notes.title,
      folderId: notes.folderId,
      trashed: sql<boolean>`${notes.deletedAt} is not null`,
      // Same arithmetic as `purgeAtExpr` in `trash/list.ts` (change together): a kept trashed note keeps its trash date in the admin's trash. NULL when live or retention is unlimited (`make_interval` is strict).
      purgeAt: sql<Date | null>`${notes.deletedAt} + make_interval(days => (select s.trash_retention_days from site_settings s where s.singleton))`.mapWith(notes.deletedAt),
      sharedWith: sql<number>`(select count(*)::int from note_shares s where s.note_id = notes.id)`,
      publicLink: sql<boolean>`${notes.publicToken} is not null`,
      uploadBytes: sql<number>`(select coalesce(sum(u.size), 0)::bigint from uploads u where u.note_id = notes.id)`.mapWith(Number),
      referencedBy: sql<number>`(select count(*)::int from note_references r join notes src on src.id = r.note_id where r.target_note_id = notes.id and ${notOwnedBy})`,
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
  const itemRows = await db
    .select({
      id: spaceItems.id,
      kind: spaceItems.kind,
      fileName: spaceItems.fileName,
      title: spaceItems.title,
      url: spaceItems.url,
      size: spaceItems.size,
      referencedBy: sql<number>`(select count(*)::int from note_references r join notes src on src.id = r.note_id where r.target_item_id = space_items.id and ${notOwnedBy})`,
      referencedByOwn: sql<number>`(select count(*)::int from note_references r join notes src on src.id = r.note_id where r.target_item_id = space_items.id and src.owner_id = ${userId})`,
    })
    .from(spaceItems)
    .where(eq(spaceItems.ownerId, userId))
    .orderBy(asc(spaceItems.createdAt), asc(spaceItems.id));

  const countRows = async (table: PgTable, where: SQL | undefined): Promise<number> => {
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(table).where(where);
    return row?.n ?? 0;
  };
  // Only history on notes the person doesn't own is sure to stay: on their own notes it stays only if the admin keeps the note.
  const countOnOthersNotes = async (table: PgTable, noteId: AnyPgColumn, by: AnyPgColumn): Promise<number> => {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(table)
      .innerJoin(notes, eq(notes.id, noteId))
      .where(and(eq(by, userId), sql`${notes.ownerId} is distinct from ${userId}`));
    return row?.n ?? 0;
  };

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

  // A caller gone since authentication gets no warning; the deletion re-checks the caller and refuses.
  const usage = await readSpaceUsage(db, { kind: "user", id: callerId });

  return {
    user: { id: user.id, email: user.email, handle: user.handle, displayName: user.displayName, disabled: user.disabledAt !== null },
    topFolderName: normalizeFolderNameLoose(user.displayName, user.handle),
    notes: noteRows.map(n => ({ ...n, purgeAt: n.purgeAt?.toISOString() ?? null })),
    folders: folderRows,
    library: itemRows.map(i => i.kind === "file"
      ? { id: i.id, kind: "file" as const, name: i.fileName ?? "", url: null, size: i.size ?? 0, referencedBy: i.referencedBy, referencedByOwn: i.referencedByOwn }
      : { id: i.id, kind: "link" as const, name: i.title ?? i.url ?? "", url: i.url ?? "", size: null, referencedBy: i.referencedBy, referencedByOwn: i.referencedByOwn }),
    anonymised: {
      comments: await countOnOthersNotes(noteComments, noteComments.noteId, noteComments.authorId),
      aiEdits: await countOnOthersNotes(noteAiEdits, noteAiEdits.noteId, noteAiEdits.userId),
      referenceEvents: await countOnOthersNotes(noteReferenceEvents, noteReferenceEvents.noteId, noteReferenceEvents.userId),
    },
    removed: {
      sharedWithUser: await countRows(noteShares, eq(noteShares.userId, userId)),
      groups: memberships.map(m => ({ id: m.id, name: m.name })),
      apiTokens: await countRows(apiTokens, eq(apiTokens.userId, userId)),
      aiConversations: await countRows(aiConversations, eq(aiConversations.userId, userId)),
      aiActions: await countRows(personalAiActions, eq(personalAiActions.userId, userId)),
      favorites: await countRows(noteFavorites, eq(noteFavorites.userId, userId)),
      tags: await countRows(tags, eq(tags.ownerId, userId)),
    },
    soleAdminGroups,
    room: { callerUsedBytes: usage?.usedBytes ?? 0, callerQuotaBytes: usage?.quotaBytes ?? null },
  };
}

import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { canonicalNotePath, type ChatNoteDto, type ChatNoteFileDto } from "@knotebook/shared";
import type { Db } from "../../../db/index.js";
import { aiChatNotes, aiConversations, aiMessages, groupMembers, groupRoles, groups, noteShares, notes, users } from "../../../db/schema.js";
import { visibleNoteTargets } from "../../../notes/editing/candidates.js";
import { noteAccessFromRow, trashRightFromRow } from "../../../notes/service.js";
import { fileReadSum, readableFileReads, type StoredFileRead } from "../file-reads.js";
import { loadChatReadLookup } from "../record-view.js";
import type { StoredRow } from "../record.js";
import type { ChatNoteSource } from "./content.js";

// One array parameter: a full conversation can name more ids than a statement has parameters.
const among = (column: AnyPgColumn, ids: Iterable<string>) => sql`${column} = any(${sql.param([...new Set(ids)])}::uuid[])`;

export interface ReachableNote { title: string; path: string; trashed: boolean; canDelete: boolean; group: { id: string; name: string } | null }

/** Notes the person can open now, and those they can see in the trash. */
export async function loadReachableNotes(db: Db, userId: string, ids: readonly string[]): Promise<Map<string, ReachableNote>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: notes.id, title: notes.title, slug: notes.slug, deletedAt: notes.deletedAt, ownerHandle: users.handle, groupName: groups.name,
      ownerId: notes.ownerId, groupId: notes.groupId, shareRole: noteShares.role, roleId: groupRoles.id,
      canRead: groupRoles.canRead, canEdit: groupRoles.canEdit, canDelete: groupRoles.canDelete, canManagePublicLink: groupRoles.canManagePublicLink,
    })
    .from(notes)
    .leftJoin(users, eq(users.id, notes.ownerId))
    .leftJoin(groups, eq(groups.id, notes.groupId))
    .leftJoin(noteShares, and(eq(noteShares.noteId, notes.id), eq(noteShares.userId, userId), isNull(notes.groupId)))
    .leftJoin(groupMembers, and(eq(groupMembers.groupId, notes.groupId), eq(groupMembers.userId, userId)))
    .leftJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(among(notes.id, ids));
  const out = new Map<string, ReachableNote>();
  for (const r of rows) {
    const trashed = r.deletedAt !== null;
    const access = noteAccessFromRow(r, userId);
    if (trashed ? !trashRightFromRow(r, userId) : access.role === "none") continue;
    out.set(r.id, { title: r.title, path: canonicalNotePath(r), trashed, canDelete: access.permissions.delete, group: r.groupId === null ? null : { id: r.groupId, name: r.groupName! } });
  }
  return out;
}

/** In the order of `ids`, leaving out notes the person can't read now. */
export async function readableSources(db: Db, userId: string, ids: readonly string[]): Promise<ChatNoteSource[]> {
  const visible = new Map((await visibleNoteTargets(db, userId, ids)).map(n => [n.id, n]));
  return ids.flatMap(id => {
    const n = visible.get(id);
    return n === undefined ? [] : [{ noteId: n.id, title: n.title, groupId: n.groupId }];
  });
}

/** The person's own among `ids` where their role can create notes. */
async function groupsToCreateIn(db: Db, userId: string, ids: readonly string[]): Promise<Map<string, { id: string; name: string }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: groups.id, name: groups.name })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(and(eq(groupMembers.userId, userId), eq(groupRoles.canCreate, true), among(groupMembers.groupId, ids)));
  return new Map(rows.map(g => [g.id, g]));
}

async function readerCounts(db: Db, groupIds: readonly string[]): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const rows = await db
    .select({ id: groupMembers.groupId, n: count() })
    .from(groupMembers)
    .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(and(eq(groupRoles.canRead, true), among(groupMembers.groupId, groupIds)))
    .groupBy(groupMembers.groupId);
  return new Map(rows.map(r => [r.id, r.n]));
}

/**
 * By message id: the files its answer read and didn't read whole. When it read none, those of the newest earlier answer that did, as with source notes.
 * What earlier answers of the conversation read of the same files counts too: the model had those answers before it.
 */
async function loadUnfinishedFiles(db: Db, userId: string, answers: readonly { messageId: string; conversationId: string; seq: number }[]): Promise<Map<string, ChatNoteFileDto[]>> {
  if (answers.length === 0) return new Map();
  const files = sql<unknown>`${aiMessages.readRecord}->'files'`;
  const rows = await db
    .select({ conversationId: aiMessages.conversationId, seq: aiMessages.seq, files })
    .from(aiMessages)
    .where(and(among(aiMessages.conversationId, answers.map(a => a.conversationId)), sql`${files} is not null`))
    .orderBy(asc(aiMessages.seq));
  const records = rows.map(r => ({ ...r, files: readableFileReads(r.files) })).filter(r => r.files.length > 0);
  if (records.length === 0) return new Map();
  const asRow = (f: StoredFileRead): StoredRow =>
    f.source === "upload" ? { step: 0, kind: "attachment", noteId: f.noteId!, uploadId: f.id, readable: true } : { step: 0, kind: "reference_file", noteId: f.noteId, itemId: f.id, readable: true };
  const lookup = await loadChatReadLookup(db, userId, [], records.map(r => ({ rows: r.files.map(asRow) })));
  return new Map(answers.map(a => {
    const upTo = records.filter(r => r.conversationId === a.conversationId && r.seq <= a.seq);
    return [a.messageId, (upTo.at(-1)?.files ?? []).flatMap(f => {
      const sum = fileReadSum(upTo.flatMap(r => r.files.filter(other => other.id === f.id)));
      const fileName = sum === null ? null : f.source === "upload" ? lookup.uploadName(f.id) : lookup.itemName(f.id, f.noteId);
      return sum === null || fileName === null ? [] : [{ fileName, ...sum }];
    })];
  }));
}

/** By message id, only for answers of the person's own conversations. The number of queries doesn't depend on how many there are. */
export async function loadChatNotes(db: Db, userId: string, messageIds: readonly string[], creating: ReadonlySet<string>): Promise<Map<string, ChatNoteDto>> {
  if (messageIds.length === 0) return new Map();
  const before = new Set(creating);
  const rows = await db
    .select({ note: aiChatNotes, conversationId: aiMessages.conversationId, seq: aiMessages.seq })
    .from(aiChatNotes)
    .innerJoin(aiMessages, eq(aiMessages.id, aiChatNotes.messageId))
    .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
    .where(and(eq(aiConversations.userId, userId), among(aiChatNotes.messageId, messageIds)));
  // Looked at on both sides of the query: a creation that starts or ends while it runs can leave a row that still says draft.
  const inProgress = new Set(rows.flatMap(({ note: n }) => (n.state !== "created" && (before.has(n.id) || creating.has(n.id)) ? [n.id] : [])));

  const all = rows.map(r => r.note);
  const reachable = await loadReachableNotes(db, userId, all.flatMap(n => (n.state === "created" && n.noteId !== null ? [n.noteId] : [])));
  const suggested = await groupsToCreateIn(db, userId, all.flatMap(n => (n.state !== "created" && n.groupId !== null ? [n.groupId] : [])));
  const readers = await readerCounts(db, [...suggested.keys(), ...[...reachable.values()].flatMap(n => (n.group === null ? [] : [n.group.id]))]);
  const sources = new Map((await readableSources(db, userId, [...new Set(all.flatMap(n => n.sourceNoteIds))])).map(s => [s.noteId, s]));

  const unfinished = await loadUnfinishedFiles(db, userId, rows.map(r => ({ messageId: r.note.messageId, conversationId: r.conversationId, seq: r.seq })));

  return new Map(all.map((n): [string, ChatNoteDto] => {
    const files = unfinished.get(n.messageId) ?? [];
    const note = n.state === "created" && n.noteId !== null ? reachable.get(n.noteId) : undefined;
    const group = n.state === "created" ? note?.group : n.groupId === null ? undefined : suggested.get(n.groupId);
    const readable = n.sourceNoteIds.flatMap(id => sources.get(id) ?? []);
    return [n.messageId, {
      id: n.id,
      // A cancel that crossed the start of a creation leaves `dropped` on a row whose note is being made.
      ...(inProgress.has(n.id) ? { state: "draft" as const, creating: true as const } : { state: n.state }),
      title: note?.title ?? n.title,
      ...(n.state === "created" ? {} : { markdown: n.markdown }),
      group: group ? { id: group.id, name: group.name, members: readers.get(group.id) ?? 0 } : null,
      leftOut: n.leftOut,
      sources: readable,
      unavailableSources: n.sourceNoteIds.length - readable.length,
      ...(files.length > 0 ? { files } : {}),
      ...(n.automatic ? { automatic: true as const } : {}),
      ...(n.reason !== null ? { reason: n.reason } : {}),
      ...(note !== undefined ? { note: { id: n.noteId!, path: note.path, trashed: note.trashed, canDelete: note.canDelete } } : {}),
    }];
  }));
}

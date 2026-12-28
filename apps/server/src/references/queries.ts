import { and, asc, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { unionAll, type AnyPgColumn } from "drizzle-orm/pg-core";
import {
  canonicalNotePath,
  kindOfMime,
  type NoteReferenceDto,
  type NoteReferencesDto,
  type ReferenceEventAction,
  type ReferenceEventDto,
  type ReferenceEventSource,
  type ReferenceEventsPageDto,
  type ReferenceKind,
  type ReferenceTargetView,
  type SpaceItemDto,
  type SpaceItemReferrersDto,
  type SpaceItemsPageDto,
} from "@knotebook/shared";
import { agentLabelOf } from "../auth/agent-label.js";
import { readAvatarRefs } from "../avatars/read.js";
import { escapeLike } from "../db/like.js";
import { isOutOfRangeCast } from "../db/pg-errors.js";
import type { Db } from "../db/index.js";
import { apiTokens, groupMembers, groupRoles, noteReferenceEvents, noteReferences, noteShares, notes, spaceItems, users } from "../db/schema.js";
import { itemTextUnreadSql } from "../extraction/text-state.js";
import { visibleNoteTargets } from "../notes/editing/candidates.js";
import { visibleNoteBranches } from "../notes/list-query.js";
import { UUID_RE, trashRightFromRow } from "../notes/service.js";
import { spaceLockKey, spaceNotesWhere, spaceOfNote, type StorageSpace } from "../storage/space.js";
import { deleteRightForSpace, isLibraryMember, librarySpaceKeys } from "./access.js";
import type { RestoreFacts } from "./tx/revert.js";

export class InvalidCursorError extends Error {
  constructor() {
    super("Invalid cursor.");
  }
}

/** The note was purged after the caller's access check; routes answer it as they answer a note that doesn't exist. */
export class ReferenceNoteGoneError extends Error {
  constructor() {
    super("The note no longer exists.");
  }
}

const CANDIDATE_LIMIT = 50;
// One IN list per statement stays far below the 65535 parameter cap.
const ID_CHUNK = 5000;

const lower = (ids: Iterable<string>): string[] => [...new Set([...ids].filter(id => UUID_RE.test(id)).map(id => id.toLowerCase()))];

async function visibleTargetsChunked(db: Db, viewerId: string, ids: readonly string[]) {
  const out = new Map<string, Awaited<ReturnType<typeof visibleNoteTargets>>[number]>();
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    for (const t of await visibleNoteTargets(db, viewerId, ids.slice(i, i + ID_CHUNK))) out.set(t.id, t);
  }
  return out;
}

async function loadNoteSpace(db: Db, noteId: string): Promise<StorageSpace> {
  const [row] = await db.select({ ownerId: notes.ownerId, groupId: notes.groupId }).from(notes).where(eq(notes.id, noteId)).limit(1);
  if (row === undefined) throw new ReferenceNoteGoneError();
  return spaceOfNote(row);
}

/** Keys are lower-cased ids; ids that don't exist or aren't uuids map to an empty list. */
export async function listReferencesForNotes(db: Db, viewerId: string, noteIds: readonly string[]): Promise<Map<string, NoteReferenceDto[]>> {
  const ids = lower(noteIds);
  const out = new Map<string, NoteReferenceDto[]>(ids.map(id => [id, []]));
  if (ids.length === 0) return out;
  const spaces = new Map<string, StorageSpace>();
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const rows = await db.select({ id: notes.id, ownerId: notes.ownerId, groupId: notes.groupId }).from(notes).where(inArray(notes.id, ids.slice(i, i + ID_CHUNK)));
    for (const r of rows) spaces.set(r.id, spaceOfNote(r));
  }
  const refs = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    refs.push(...await db
      .select({
        id: noteReferences.id, noteId: noteReferences.noteId, targetNoteId: noteReferences.targetNoteId, addedAt: noteReferences.addedAt,
        itemId: spaceItems.id, itemKind: spaceItems.kind, itemOwnerId: spaceItems.ownerId, itemGroupId: spaceItems.groupId,
        fileName: spaceItems.fileName, mime: spaceItems.mime, size: spaceItems.size, url: spaceItems.url, title: spaceItems.title,
      })
      .from(noteReferences)
      .leftJoin(spaceItems, eq(spaceItems.id, noteReferences.targetItemId))
      .where(inArray(noteReferences.noteId, ids.slice(i, i + ID_CHUNK)))
      .orderBy(asc(noteReferences.addedAt), asc(noteReferences.id)));
  }
  const visible = await visibleTargetsChunked(db, viewerId, lower(refs.flatMap(r => (r.targetNoteId === null ? [] : [r.targetNoteId]))));
  const itemSpaces = refs.flatMap(r => (r.itemId === null ? [] : [spaceOfNote({ ownerId: r.itemOwnerId, groupId: r.itemGroupId })]));
  const memberKeys = await librarySpaceKeys(db, viewerId, itemSpaces);
  const groups = { note: new Map<string, NoteReferenceDto[]>(), file: new Map<string, NoteReferenceDto[]>(), link: new Map<string, NoteReferenceDto[]>() };
  for (const r of refs) {
    let dto: NoteReferenceDto;
    let kind: ReferenceKind;
    if (r.targetNoteId !== null) {
      kind = "note";
      const t = visible.get(r.targetNoteId);
      dto = t === undefined
        ? { id: r.id, kind, accessible: false }
        : { id: r.id, kind, accessible: true, noteId: t.id, title: t.title, path: canonicalNotePath(t) };
    } else {
      kind = r.itemKind === "link" ? "link" : "file";
      const key = spaceLockKey(spaceOfNote({ ownerId: r.itemOwnerId, groupId: r.itemGroupId }));
      const noteSpace = spaces.get(r.noteId);
      const allowed = (noteSpace !== undefined && spaceLockKey(noteSpace) === key) || memberKeys.has(key);
      if (!allowed) dto = { id: r.id, kind, accessible: false };
      else if (kind === "link") dto = { id: r.id, kind, accessible: true, itemId: r.itemId!, url: r.url!, title: r.title };
      else dto = { id: r.id, kind, accessible: true, itemId: r.itemId!, fileName: r.fileName, mime: r.mime!, size: r.size! };
    }
    const bucket = groups[kind];
    const list = bucket.get(r.noteId) ?? [];
    list.push(dto);
    bucket.set(r.noteId, list);
  }
  for (const id of ids) out.set(id, [...(groups.note.get(id) ?? []), ...(groups.file.get(id) ?? []), ...(groups.link.get(id) ?? [])]);
  return out;
}

export async function listNoteReferences(db: Db, viewerId: string, noteId: string): Promise<NoteReferenceDto[]> {
  return (await listReferencesForNotes(db, viewerId, [noteId])).get(noteId.toLowerCase()) ?? [];
}

export async function readNoteReferences(db: Db, viewerId: string, noteId: string, canEdit: boolean): Promise<NoteReferencesDto> {
  const space = await loadNoteSpace(db, noteId);
  return {
    references: await listNoteReferences(db, viewerId, noteId),
    canEdit,
    isLibraryMember: await isLibraryMember(db, viewerId, space),
    space,
  };
}

export async function listReferenceCandidates(
  db: Db,
  viewerId: string,
  noteId: string,
  q: string,
  limit: number,
): Promise<Array<{ id: string; title: string; path: string; referenced: boolean }>> {
  const space = await loadNoteSpace(db, noteId);
  const pattern = `%${escapeLike(q)}%`;
  const { owned, shared, grouped } = visibleNoteBranches(db, viewerId, {
    extraWhere: and(spaceNotesWhere(space), sql`${notes.id} <> ${noteId}::uuid`, sql`${notes.title} ilike ${pattern}`),
  });
  const result = await db.execute<{ id: string; title: string; slug: string; owner_handle: string | null; group_id: string | null }>(sql`
    with vn as (${unionAll(owned, shared, grouped)})
    select id, title, slug, owner_handle, group_id from vn order by updated_at desc, id limit ${Math.min(limit, CANDIDATE_LIMIT)}`);
  const referenced = new Set(
    (await db.select({ id: noteReferences.targetNoteId }).from(noteReferences).where(and(eq(noteReferences.noteId, noteId), isNotNull(noteReferences.targetNoteId)))).map(r => r.id),
  );
  return result.rows.map(r => ({
    id: r.id,
    title: r.title,
    path: canonicalNotePath({ ownerHandle: r.owner_handle, groupId: r.group_id, slug: r.slug }),
    referenced: referenced.has(r.id),
  }));
}

const mimeBase = sql`lower(btrim(split_part(${spaceItems.mime}, ';', 1)))`;

function encodeCursor(value: string, id: string): string {
  return Buffer.from(`${value}|${id}`, "utf8").toString("base64url");
}

function decodeCursor(cursor: string, valuePattern: RegExp): { value: string; id: string } {
  const raw = Buffer.from(cursor, "base64url").toString("utf8");
  const cut = raw.lastIndexOf("|");
  const value = raw.slice(0, cut);
  const id = raw.slice(cut + 1);
  if (cut < 0 || !UUID_RE.test(id) || !valuePattern.test(value) || value.includes("\u0000")) throw new InvalidCursorError();
  return { value, id };
}

/** The format checks in `decodeCursor` can't see every out-of-range value (bigint overflow, 2026-02-30, offset +99): PostgreSQL's cast decides, and its refusal is the cursor's fault. */
async function withCursorCast<T>(cursor: string | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (cursor !== undefined && isOutOfRangeCast(err)) throw new InvalidCursorError();
    throw err;
  }
}

// Also accepts the `::text` form earlier versions issued (space separator, `+00` offset), so cursors a client already holds keep working.
const TIMESTAMP_CURSOR = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d(:?\d\d)?)?$/;
const INTEGER_CURSOR = /^\d+$/;
const ANY_CURSOR = /^[\s\S]*$/;

// Not `::text`: that follows the session's DateStyle, and a non-ISO style would issue cursors TIMESTAMP_CURSOR refuses.
const cursorTimestamp = (column: AnyPgColumn) => sql<string>`to_char(${column} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const itemColumns = {
  id: spaceItems.id, kind: spaceItems.kind, fileName: spaceItems.fileName, mime: spaceItems.mime, size: spaceItems.size,
  url: spaceItems.url, title: spaceItems.title, createdAt: spaceItems.createdAt, createdBy: spaceItems.createdBy, handle: users.handle,
};

type ItemRow = { id: string; kind: string; fileName: string | null; mime: string | null; size: number | null; url: string | null; title: string | null; createdAt: Date; handle: string | null };

function toSpaceItemDto(r: ItemRow, canDelete: boolean): SpaceItemDto {
  const common = { id: r.id, createdAt: r.createdAt.toISOString(), createdByHandle: r.handle, canDelete };
  return r.kind === "link"
    ? { ...common, kind: "link", url: r.url!, title: r.title }
    : { ...common, kind: "file", fileName: r.fileName, mime: r.mime!, size: r.size! };
}

/** No access check: the caller has decided the viewer may see this item. */
export async function readSpaceItem(db: Db, viewerId: string, itemId: string): Promise<SpaceItemDto | null> {
  if (!UUID_RE.test(itemId)) return null;
  const [r] = await db
    .select({ ...itemColumns, ownerId: spaceItems.ownerId, groupId: spaceItems.groupId })
    .from(spaceItems)
    .leftJoin(users, eq(users.id, spaceItems.createdBy))
    .where(eq(spaceItems.id, itemId))
    .limit(1);
  if (r === undefined) return null;
  return toSpaceItemDto(r, (await deleteRightForSpace(db, viewerId, spaceOfNote(r)))(r.createdBy));
}

export async function countNoteReferences(db: Db, noteId: string): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(noteReferences).where(eq(noteReferences.noteId, noteId));
  return row?.n ?? 0;
}

export interface ListSpaceItemsOptions {
  kind: "file" | "link";
  q?: string;
  type?: "document" | "image" | "media" | "other";
  sort: "created" | "size" | "title";
  cursor?: string;
  limit: number;
  referencedBy?: string;
  text?: "unread";
}

export async function listSpaceItems(db: Db, viewerId: string, space: StorageSpace, opts: ListSpaceItemsOptions): Promise<SpaceItemsPageDto> {
  const page = await listSpaceItemsWithCursors(db, viewerId, space, opts);
  const last = page.items[page.items.length - 1];
  return { items: page.items.map(i => i.item), nextCursor: page.hasMore && last !== undefined ? last.cursor : null };
}

/** Each item's `cursor` resumes right after it, so a caller that keeps only a prefix of the page can still continue. */
export async function listSpaceItemsWithCursors(
  db: Db,
  viewerId: string,
  space: StorageSpace,
  opts: ListSpaceItemsOptions,
): Promise<{ items: Array<{ item: SpaceItemDto; cursor: string }>; hasMore: boolean }> {
  const conds: SQL[] = [eq(spaceItems.kind, opts.kind), space.kind === "user" ? eq(spaceItems.ownerId, space.id) : eq(spaceItems.groupId, space.id)];
  if (opts.q !== undefined && opts.q !== "") {
    const pattern = `%${escapeLike(opts.q)}%`;
    conds.push(opts.kind === "file"
      ? sql`${spaceItems.fileName} ilike ${pattern}`
      : sql`(${spaceItems.title} ilike ${pattern} or ${spaceItems.url} ilike ${pattern})`);
  }
  if (opts.type !== undefined && opts.kind === "file") {
    // The classification lives in `kindOfMime`; ask which mimes this space holds and filter by that list so SQL never carries a second copy of the rules.
    const held = await db.selectDistinct({ mime: mimeBase }).from(spaceItems).where(and(...conds));
    const wanted = held.map(r => String(r.mime)).filter(m => {
      const kind = kindOfMime(m);
      return opts.type === "media" ? kind === "audio" || kind === "video" : kind === opts.type;
    });
    conds.push(wanted.length === 0 ? sql`false` : sql`${mimeBase} = any(${sql.param(wanted)}::text[])`);
  }
  if (opts.referencedBy !== undefined) {
    conds.push(sql`exists (select 1 from ${noteReferences} where ${noteReferences.noteId} = ${opts.referencedBy}::uuid and ${noteReferences.targetItemId} = ${spaceItems.id})`);
  }
  if (opts.text === "unread") conds.push(itemTextUnreadSql());
  const descending = opts.sort !== "title";
  const sortExpr = opts.sort === "created"
    ? sql`${spaceItems.createdAt}`
    : opts.sort === "size"
      ? sql`coalesce(${spaceItems.size}, 0)`
      : sql`coalesce(${spaceItems.title}, ${spaceItems.url}, ${spaceItems.fileName}, ${spaceItems.mime})`;
  if (opts.cursor !== undefined) {
    const c = decodeCursor(opts.cursor, opts.sort === "created" ? TIMESTAMP_CURSOR : opts.sort === "size" ? INTEGER_CURSOR : ANY_CURSOR);
    const typed = opts.sort === "created" ? sql`${c.value}::timestamptz` : opts.sort === "size" ? sql`${c.value}::bigint` : sql`${c.value}::text`;
    conds.push(descending ? sql`(${sortExpr}, ${spaceItems.id}) < (${typed}, ${c.id}::uuid)` : sql`(${sortExpr}, ${spaceItems.id}) > (${typed}, ${c.id}::uuid)`);
  }
  const rows = await withCursorCast(opts.cursor, () => db
    .select({ ...itemColumns, sortValue: opts.sort === "created" ? cursorTimestamp(spaceItems.createdAt) : sql<string>`(${sortExpr})::text` })
    .from(spaceItems)
    .leftJoin(users, eq(users.id, spaceItems.createdBy))
    .where(and(...conds))
    .orderBy(descending ? desc(sortExpr) : asc(sortExpr), descending ? desc(spaceItems.id) : asc(spaceItems.id))
    .limit(opts.limit + 1));
  const canDelete = await deleteRightForSpace(db, viewerId, space);
  return {
    items: rows.slice(0, opts.limit).map(r => ({ item: toSpaceItemDto(r, canDelete(r.createdBy)), cursor: encodeCursor(r.sortValue, r.id) })),
    hasMore: rows.length > opts.limit,
  };
}

export async function listItemReferrers(db: Db, viewerId: string, itemId: string, opts: { cursor?: string; limit: number }): Promise<SpaceItemReferrersDto> {
  const conds: SQL[] = [eq(noteReferences.targetItemId, itemId)];
  if (opts.cursor !== undefined) {
    const c = decodeCursor(opts.cursor, TIMESTAMP_CURSOR);
    conds.push(sql`(${noteReferences.addedAt}, ${noteReferences.id}) > (${c.value}::timestamptz, ${c.id}::uuid)`);
  }
  const rows = await withCursorCast(opts.cursor, () => db
    .select({ id: notes.id, trashedAt: notes.deletedAt, refId: noteReferences.id, addedText: cursorTimestamp(noteReferences.addedAt) })
    .from(noteReferences)
    .innerJoin(notes, eq(notes.id, noteReferences.noteId))
    .where(and(...conds))
    .orderBy(asc(noteReferences.addedAt), asc(noteReferences.id))
    .limit(opts.limit + 1));
  const refs = rows.slice(0, opts.limit);
  const live = refs.filter(r => r.trashedAt === null).map(r => r.id);
  const trashed = refs.filter(r => r.trashedAt !== null).map(r => r.id);
  const visible = await visibleTargetsChunked(db, viewerId, live);
  const withTrashRight = new Map<string, string>();
  for (let i = 0; i < trashed.length; i += ID_CHUNK) {
    const rows = await db
      .select({
        id: notes.id, title: notes.title, ownerId: notes.ownerId, groupId: notes.groupId, shareRole: noteShares.role,
        roleId: groupRoles.id, canRead: groupRoles.canRead, canEdit: groupRoles.canEdit, canDelete: groupRoles.canDelete, canManagePublicLink: groupRoles.canManagePublicLink,
      })
      .from(notes)
      .leftJoin(noteShares, and(eq(noteShares.noteId, notes.id), eq(noteShares.userId, viewerId), isNull(notes.groupId)))
      .leftJoin(groupMembers, and(eq(groupMembers.groupId, notes.groupId), eq(groupMembers.userId, viewerId)))
      .leftJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
      .where(and(inArray(notes.id, trashed.slice(i, i + ID_CHUNK)), isNotNull(notes.deletedAt)));
    for (const r of rows) if (trashRightFromRow(r, viewerId)) withTrashRight.set(r.id, r.title);
  }
  const out: SpaceItemReferrersDto["notes"] = [];
  let hiddenCount = 0;
  for (const r of refs) {
    const t = visible.get(r.id);
    if (t !== undefined) out.push({ id: t.id, title: t.title, path: canonicalNotePath(t), trashed: false });
    else if (withTrashRight.has(r.id)) out.push({ id: r.id, title: withTrashRight.get(r.id)!, path: r.id, trashed: true });
    else hiddenCount++;
  }
  const last = refs[refs.length - 1];
  return { notes: out, hiddenCount, nextCursor: rows.length > opts.limit && last !== undefined ? encodeCursor(last.addedText, last.refId) : null };
}

export interface ReferenceTargetLookup {
  noteSpace: StorageSpace;
  visibleNoteTitles: ReadonlyMap<string, string>;
  existingNoteIds: ReadonlySet<string>;
  /** Existing target notes outside the trash, by id, with their space key. */
  liveNoteSpaceKeys: ReadonlyMap<string, string>;
  items: ReadonlyMap<string, { kind: "file" | "link"; space: StorageSpace; label: string }>;
  memberSpaceKeys: ReadonlySet<string>;
  /** Everything the note references now, not only the targets asked about. */
  currentItemRefs: ReadonlySet<string>;
  currentNoteRefs: ReadonlySet<string>;
  referenceCount: number;
}

/** A fixed number of statements however many targets: callers load once per page and map rows with `referenceTargetView`. */
export async function loadReferenceTargetLookup(
  db: Db,
  viewerId: string,
  noteId: string,
  targets: ReadonlyArray<{ kind: ReferenceKind; id: string }>,
): Promise<ReferenceTargetLookup> {
  const noteSpace = await loadNoteSpace(db, noteId);
  const noteIds = lower(targets.filter(t => t.kind === "note").map(t => t.id));
  const itemIds = lower(targets.filter(t => t.kind !== "note").map(t => t.id));
  const visibleNoteTitles = new Map<string, string>();
  const existingNoteIds = new Set<string>();
  const liveNoteSpaceKeys = new Map<string, string>();
  for (let i = 0; i < noteIds.length; i += ID_CHUNK) {
    const chunk = noteIds.slice(i, i + ID_CHUNK);
    const rows = await db.select({ id: notes.id, ownerId: notes.ownerId, groupId: notes.groupId, trashedAt: notes.deletedAt }).from(notes).where(inArray(notes.id, chunk));
    for (const r of rows) {
      existingNoteIds.add(r.id);
      if (r.trashedAt === null) liveNoteSpaceKeys.set(r.id, spaceLockKey(spaceOfNote(r)));
    }
  }
  for (const t of (await visibleTargetsChunked(db, viewerId, noteIds)).values()) visibleNoteTitles.set(t.id, t.title);
  const items = new Map<string, { kind: "file" | "link"; space: StorageSpace; label: string }>();
  for (let i = 0; i < itemIds.length; i += ID_CHUNK) {
    const chunk = itemIds.slice(i, i + ID_CHUNK);
    const rows = await db
      .select({ id: spaceItems.id, kind: spaceItems.kind, ownerId: spaceItems.ownerId, groupId: spaceItems.groupId, fileName: spaceItems.fileName, mime: spaceItems.mime, url: spaceItems.url, title: spaceItems.title })
      .from(spaceItems)
      .where(inArray(spaceItems.id, chunk));
    for (const r of rows) {
      items.set(r.id, r.kind === "link"
        ? { kind: "link", space: spaceOfNote(r), label: r.title ?? r.url! }
        : { kind: "file", space: spaceOfNote(r), label: r.fileName ?? r.mime! });
    }
  }
  const refs = await db
    .select({ noteId: noteReferences.targetNoteId, itemId: noteReferences.targetItemId })
    .from(noteReferences)
    .where(eq(noteReferences.noteId, noteId));
  const currentItemRefs = new Set(refs.flatMap(r => (r.itemId === null ? [] : [r.itemId])));
  const currentNoteRefs = new Set(refs.flatMap(r => (r.noteId === null ? [] : [r.noteId])));
  const memberSpaceKeys = await librarySpaceKeys(db, viewerId, [...items.values()].map(i => i.space));
  return { noteSpace, visibleNoteTitles, existingNoteIds, liveNoteSpaceKeys, items, memberSpaceKeys, currentItemRefs, currentNoteRefs, referenceCount: refs.length };
}

/** The one place that decides what a viewer may see of a log target. An unreadable target carries no id, so a hidden id can never reach the response. */
export function referenceTargetView(target: { kind: ReferenceKind; id: string }, lookup: ReferenceTargetLookup): ReferenceTargetView {
  const id = target.id.toLowerCase();
  if (target.kind === "note") {
    const title = lookup.visibleNoteTitles.get(id);
    if (title !== undefined) return { kind: "note", state: "visible", id, label: title };
    return { kind: "note", state: lookup.existingNoteIds.has(id) ? "inaccessible" : "deleted" };
  }
  const item = lookup.items.get(id);
  if (item === undefined) return { kind: target.kind, state: "deleted" };
  const key = spaceLockKey(item.space);
  const visible = lookup.memberSpaceKeys.has(key) || (key === spaceLockKey(lookup.noteSpace) && lookup.currentItemRefs.has(id));
  return visible ? { kind: item.kind, state: "visible", id, label: item.label } : { kind: item.kind, state: "inaccessible" };
}

/** Both ids must already pass `UUID_RE`. */
export async function isReferenceEventOf(db: Db, noteId: string, eventId: string): Promise<boolean> {
  const rows = await db
    .select({ id: noteReferenceEvents.id })
    .from(noteReferenceEvents)
    .where(and(eq(noteReferenceEvents.id, eventId), eq(noteReferenceEvents.noteId, noteId)))
    .limit(1);
  return rows.length > 0;
}

/** The same facts `revertReferenceEventInTx` reads under the note lock, taken from a lookup loaded for the viewer. */
export function restoreFactsFromLookup(target: { kind: ReferenceKind; id: string }, lookup: ReferenceTargetLookup): RestoreFacts {
  const id = target.id.toLowerCase();
  const noteKey = spaceLockKey(lookup.noteSpace);
  const base = { referenceCount: lookup.referenceCount };
  if (target.kind === "note") {
    return {
      ...base,
      exists: lookup.existingNoteIds.has(id),
      available: lookup.liveNoteSpaceKeys.get(id) === noteKey,
      mayAdd: lookup.visibleNoteTitles.has(id),
      alreadyReferenced: lookup.currentNoteRefs.has(id),
    };
  }
  const item = lookup.items.get(id);
  const itemKey = item === undefined ? undefined : spaceLockKey(item.space);
  return {
    ...base,
    exists: item !== undefined,
    available: itemKey === noteKey,
    mayAdd: itemKey !== undefined && lookup.memberSpaceKeys.has(itemKey),
    alreadyReferenced: lookup.currentItemRefs.has(id),
  };
}

export async function listReferenceEvents(
  db: Db,
  viewerId: string,
  noteId: string,
  opts: { cursor?: string; limit: number; sources?: ReferenceEventSource[] },
): Promise<ReferenceEventsPageDto> {
  const conds: SQL[] = [eq(noteReferenceEvents.noteId, noteId)];
  if (opts.sources !== undefined) conds.push(inArray(noteReferenceEvents.source, opts.sources));
  if (opts.cursor !== undefined) {
    const c = decodeCursor(opts.cursor, TIMESTAMP_CURSOR);
    conds.push(sql`(${noteReferenceEvents.createdAt}, ${noteReferenceEvents.id}) < (${c.value}::timestamptz, ${c.id}::uuid)`);
  }
  const rows = await withCursorCast(opts.cursor, () => db
    .select({
      id: noteReferenceEvents.id, userId: noteReferenceEvents.userId, tokenId: noteReferenceEvents.tokenId, agentLabelSnapshot: noteReferenceEvents.agentLabel,
      action: noteReferenceEvents.action, source: noteReferenceEvents.source, targetKind: noteReferenceEvents.targetKind, targetId: noteReferenceEvents.targetId,
      revertOf: noteReferenceEvents.revertOf, revertedAt: noteReferenceEvents.revertedAt, createdAt: noteReferenceEvents.createdAt,
      createdText: cursorTimestamp(noteReferenceEvents.createdAt), handle: users.handle, tokenName: apiTokens.name, tokenLabel: apiTokens.agentLabel,
    })
    .from(noteReferenceEvents)
    .leftJoin(users, eq(users.id, noteReferenceEvents.userId))
    .leftJoin(apiTokens, eq(apiTokens.id, noteReferenceEvents.tokenId))
    .where(and(...conds))
    .orderBy(desc(noteReferenceEvents.createdAt), desc(noteReferenceEvents.id))
    .limit(opts.limit + 1));
  const page = rows.slice(0, opts.limit);
  const avatars = await readAvatarRefs(db, page.flatMap(r => (r.userId === null ? [] : [r.userId])));
  const lookup = await loadReferenceTargetLookup(db, viewerId, noteId, page.map(r => ({ kind: r.targetKind as ReferenceKind, id: r.targetId })));
  const events: ReferenceEventDto[] = page.map(r => ({
    id: r.id,
    action: r.action as ReferenceEventAction,
    source: r.source as ReferenceEventSource,
    byHandle: r.handle ?? "",
    agentLabel: r.tokenId !== null && r.tokenName !== null ? agentLabelOf({ agentLabel: r.tokenLabel, name: r.tokenName }) : r.agentLabelSnapshot,
    avatar: r.userId === null ? null : (avatars.get(r.userId) ?? null),
    createdAt: r.createdAt.toISOString(),
    target: referenceTargetView({ kind: r.targetKind as ReferenceKind, id: r.targetId }, lookup),
    revertOf: r.revertOf,
    revertedAt: r.revertedAt?.toISOString() ?? null,
  }));
  const last = page[page.length - 1];
  return { events, nextCursor: rows.length > opts.limit && last !== undefined ? encodeCursor(last.createdText, last.id) : null };
}

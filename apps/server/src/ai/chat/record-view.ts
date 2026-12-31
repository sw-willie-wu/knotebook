import { and, sql } from "drizzle-orm";
import { unionAll, type AnyPgColumn } from "drizzle-orm/pg-core";
import { SEARCH_GROUP_KINDS, uploadServedName, type ChatRecordDto, type ChatRecordStepDto, type ChatToolDisplay, type SearchGroupKind } from "@knotebook/shared";
import type { Db } from "../../db/index.js";
import { noteReferences, notes, spaceItems, uploads } from "../../db/schema.js";
import { truncateText } from "../../mcp/limits.js";
import { visibleNoteBranches } from "../../notes/list-query.js";
import { UUID_RE } from "../../notes/service.js";
import { librarySpaceKeys } from "../../references/access.js";
import { spaceLockKey, spaceOfNote } from "../../storage/space.js";
import type { StoredRead, StoredReadRecord, StoredRow } from "./record.js";

interface VisibleNote { title: string; ownerId: string | null; groupId: string | null }
/** What the reader may see now of everything a conversation's messages name. Keys are lowercased ids. */
export interface ChatReadLookup {
  notes: ReadonlyMap<string, VisibleNote>;
  uploadName(uploadId: string): string | null;
  /** `noteId`: the visible note the file was read through; null when it was read without one. */
  itemName(itemId: string, noteId: string | null): string | null;
}

// One array parameter: a full conversation names more notes than a statement has parameters.
const among = (column: AnyPgColumn, ids: Iterable<string>) => sql`${column} = any(${sql.param([...ids].filter(id => UUID_RE.test(id)))}::uuid[])`;
const servedName = (id: string, f: { fileName: string | null; mime: string }) => truncateText(uploadServedName(f.fileName, f.mime, id)).text;

/** A later version, before a rollback, may have written rows this one can't read; they must not cost the conversation. */
const readableRows = (record: StoredReadRecord): StoredRow[] =>
  record.rows.filter(row => typeof row === "object" && row !== null && typeof row.step === "number" && (!("text" in row) || typeof row.text === "string"));

/** The number of queries doesn't depend on how many messages or reads there are. */
export async function loadChatReadLookup(db: Db, userId: string, sourceNoteIds: Iterable<string>, records: readonly StoredReadRecord[]): Promise<ChatReadLookup> {
  const noteIds = new Set(sourceNoteIds);
  const uploadIds = new Set<string>();
  const itemIds = new Set<string>();
  for (const record of records) {
    for (const row of readableRows(record)) {
      if ("noteId" in row && row.noteId !== null) noteIds.add(row.noteId);
      if ("uploadId" in row && row.uploadId !== null) uploadIds.add(row.uploadId);
      if ("itemId" in row && row.itemId !== null) itemIds.add(row.itemId);
    }
  }
  const files = uploadIds.size === 0 ? [] : await db.select({ id: uploads.id, noteId: uploads.noteId, fileName: uploads.fileName, mime: uploads.mime }).from(uploads).where(among(uploads.id, uploadIds));
  for (const f of files) noteIds.add(f.noteId);

  const visible = new Map<string, VisibleNote>();
  if (noteIds.size > 0) {
    const { owned, shared, grouped } = visibleNoteBranches(db, userId, { extraWhere: among(notes.id, noteIds) });
    for (const n of await unionAll(owned, shared, grouped)) visible.set(n.id, n);
  }

  const items = itemIds.size === 0
    ? []
    : await db.select({ id: spaceItems.id, ownerId: spaceItems.ownerId, groupId: spaceItems.groupId, fileName: spaceItems.fileName, mime: spaceItems.mime }).from(spaceItems).where(among(spaceItems.id, itemIds));
  const memberOf = await librarySpaceKeys(db, userId, items.map(spaceOfNote));
  const foreign = items.filter(i => !memberOf.has(spaceLockKey(spaceOfNote(i)))).map(i => i.id);
  const referenced = new Set(
    foreign.length === 0
      ? []
      : (await db
          .select({ noteId: noteReferences.noteId, itemId: noteReferences.targetItemId })
          .from(noteReferences)
          .where(and(among(noteReferences.targetItemId, foreign), among(noteReferences.noteId, visible.keys())))
        ).map(r => `${r.noteId}:${r.itemId}`),
  );

  const uploadById = new Map(files.map(f => [f.id, f]));
  const itemById = new Map(items.map(i => [i.id, i]));
  return {
    notes: visible,
    uploadName(id) {
      const f = uploadById.get(id);
      return f === undefined || !visible.has(f.noteId) ? null : servedName(id, f);
    },
    itemName(id, noteId) {
      const item = itemById.get(id);
      if (item === undefined || item.mime === null) return null;
      const space = spaceLockKey(spaceOfNote(item));
      if (!memberOf.has(space)) {
        // Outside the library, the file opens only through a note of its space that still references it.
        const note = noteId === null ? undefined : visible.get(noteId);
        if (note === undefined || spaceLockKey(spaceOfNote(note)) !== space || !referenced.has(`${noteId}:${id}`)) return null;
      }
      return servedName(id, { fileName: item.fileName, mime: item.mime });
    },
  };
}

function displayOf(read: StoredRead, lookup: ChatReadLookup): ChatToolDisplay | null {
  const titleOf = (noteId: string): string | null => {
    const note = lookup.notes.get(noteId);
    return note === undefined ? null : truncateText(note.title).text;
  };
  switch (read.kind) {
    case "conversation_references":
    case "search":
    case "list":
    case "failed":
      return read;
    case "outline":
    case "section":
    case "sections":
    case "references": {
      const title = titleOf(read.noteId);
      return title === null ? { kind: "unavailable", target: "note", readable: true } : { ...read, title };
    }
    case "search_file": {
      const { query, count, noteId } = read;
      const source = "uploadId" in read ? "attachment" : "library";
      const id = "uploadId" in read ? read.uploadId : read.itemId;
      const fileName = id === null ? null : source === "attachment" ? lookup.uploadName(id) : lookup.itemName(id, noteId);
      if (fileName === null) return { kind: "unavailable", target: "file", readable: true };
      return { kind: "search_file", fileName, query, count, noteId: noteId !== null && lookup.notes.has(noteId) ? noteId : null, source };
    }
    case "attachment": {
      const { uploadId, ...rest } = read;
      const title = titleOf(read.noteId);
      const fileName = uploadId === null ? null : lookup.uploadName(uploadId);
      return title === null || fileName === null ? { kind: "unavailable", target: "file", readable: read.readable } : { ...rest, title, fileName };
    }
    case "reference_file": {
      const { itemId, ...rest } = read;
      const title = read.noteId === null ? null : titleOf(read.noteId);
      const fileName = itemId === null ? null : lookup.itemName(itemId, read.noteId);
      return (read.noteId !== null && title === null) || fileName === null ? { kind: "unavailable", target: "file", readable: read.readable } : { ...rest, title, fileName };
    }
    // Written by a later version, before a rollback.
    default:
      return null;
  }
}

/** The files the answer could read, by the names the reader may see now. */
export function readFileNames(record: StoredReadRecord, lookup: ChatReadLookup): string[] {
  return readableRows(record).flatMap(row => {
    if (!("kind" in row) || (row.kind !== "attachment" && row.kind !== "reference_file") || !row.readable) return [];
    const name = row.kind === "attachment" ? row.uploadId !== null && lookup.uploadName(row.uploadId) : row.itemId !== null && lookup.itemName(row.itemId, row.noteId);
    return name ? [name] : [];
  });
}

/** Undefined when everything was. */
export function searchCutOf(record: StoredReadRecord | null): SearchGroupKind[] | undefined {
  const stored: unknown = record?.searchCut;
  const kinds = Array.isArray(stored) ? SEARCH_GROUP_KINDS.filter(kind => stored.includes(kind)) : [];
  return kinds.length > 0 ? kinds : undefined;
}

export function chatRecordDto(record: StoredReadRecord, lookup: ChatReadLookup): ChatRecordDto {
  const steps: ChatRecordStepDto[] = [];
  for (const { step, ...row } of readableRows(record)) {
    let at = steps.at(-1);
    if (at?.step !== step) steps.push((at = { step, text: "", tools: [] }));
    if ("text" in row) at.text = row.text;
    else {
      const display = displayOf(row as StoredRead, lookup);
      if (display !== null) at.tools.push(display);
    }
  }
  return { steps, ...(record.cut ? { cut: record.cut } : {}) };
}

import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { TOP_SECTION_ID, YDOC_FRAGMENT, canonicalNotePath, sectionize, type ChatEditState, type ChatNoteEditsDto, type EditSuggestionDto } from "@knotebook/shared";
import type { CollabServer } from "../../collab/server.js";
import type { Db } from "../../db/index.js";
import { aiEditSuggestions, groupMembers, groupRoles, groups, noteAiEdits, noteShares, notes, users } from "../../db/schema.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";
import { truncateCodeUnits } from "../../mcp/limits.js";
import { checkTarget } from "../../notes/editing/edit-target.js";
import { topLevelFingerprints } from "../../notes/editing/fingerprint.js";
import { loadNoteDoc } from "../../notes/editing/read.js";
import type { Anchor } from "../../notes/editing/revert-core.js";
import { noteAccessFromRow } from "../../notes/service.js";
import type { EditTarget } from "./types.js";

type SuggestionRow = typeof aiEditSuggestions.$inferSelect;

export function targetOf(r: Pick<SuggestionRow, "kind" | "baseIds" | "baseFps" | "prevId" | "nextId">): EditTarget {
  return r.kind === "insert" ? { kind: "insert", prevId: r.prevId, nextId: r.nextId } : { kind: r.kind, ids: r.baseIds, fps: r.baseFps };
}

/** Where the place is among the blocks there are now; between two blocks for an insert, at the end when nothing of it is left. */
function positionOf(r: SuggestionRow, at: ReadonlyMap<string | null, number>): number {
  if (r.kind !== "insert") return r.baseIds.map(id => at.get(id)).find(i => i !== undefined) ?? at.size;
  if (r.prevId === null) return -0.5;
  const prev = at.get(r.prevId);
  if (prev !== undefined) return prev + 0.5;
  const next = r.nextId === null ? undefined : at.get(r.nextId);
  return next === undefined ? at.size : next - 0.5;
}

/**
 * The person's own undecided suggestions for a note, in document order. Those in `applying` are left out: the note may already show them.
 * The caller has checked that they can read the note.
 */
export async function loadEditSuggestions(
  deps: { db: Db; collab?: CollabServer; applying: ReadonlySet<string> },
  userId: string,
  noteId: string,
): Promise<EditSuggestionDto[]> {
  // Looked at on both sides of the query: a write that starts or ends while it runs can leave a row that still says pending.
  const before = new Set(deps.applying);
  const rows = (await deps.db
    .select()
    .from(aiEditSuggestions)
    .where(and(eq(aiEditSuggestions.userId, userId), eq(aiEditSuggestions.noteId, noteId), eq(aiEditSuggestions.state, "pending")))
    .orderBy(asc(aiEditSuggestions.createdAt), asc(aiEditSuggestions.ord)))
    .filter(r => !before.has(r.id) && !deps.applying.has(r.id));
  if (rows.length === 0) return [];

  const { doc } = await loadNoteDoc(deps, noteId);
  const fragment = doc.getXmlFragment(YDOC_FRAGMENT);
  const prints = topLevelFingerprints(fragment);
  const at = new Map(prints.ids.map((id, i) => [id, i]));
  return rows
    .map(r => ({ r, position: positionOf(r, at) }))
    .sort((a, b) => a.position - b.position)
    .map(({ r }) => ({
      id: r.id, kind: r.kind, baseIds: r.baseIds, prevId: r.prevId, nextId: r.nextId, blocks: r.blocks, leftOut: r.leftOut,
      stale: !checkTarget(fragment, targetOf(r), prints).ok,
    }));
}

/** The notes of the person's own suggestions among `ids`. */
export async function suggestionNoteIds(db: Db, userId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .selectDistinct({ noteId: aiEditSuggestions.noteId })
    .from(aiEditSuggestions)
    .where(and(eq(aiEditSuggestions.userId, userId), inArray(aiEditSuggestions.id, [...ids])));
  return rows.map(r => r.noteId);
}

/** Notes the person can open now; one in the trash can't be opened. */
async function loadOpenNotes(db: Db, userId: string, ids: readonly string[]): Promise<Map<string, NonNullable<ChatNoteEditsDto["note"]>>> {
  const rows = await db
    .select({
      id: notes.id, title: notes.title, slug: notes.slug, ownerHandle: users.handle, groupName: groups.name,
      ownerId: notes.ownerId, groupId: notes.groupId, shareRole: noteShares.role, roleId: groupRoles.id,
      canRead: groupRoles.canRead, canEdit: groupRoles.canEdit, canDelete: groupRoles.canDelete, canManagePublicLink: groupRoles.canManagePublicLink,
    })
    .from(notes)
    .leftJoin(users, eq(users.id, notes.ownerId))
    .leftJoin(groups, eq(groups.id, notes.groupId))
    .leftJoin(noteShares, and(eq(noteShares.noteId, notes.id), eq(noteShares.userId, userId), isNull(notes.groupId)))
    .leftJoin(groupMembers, and(eq(groupMembers.groupId, notes.groupId), eq(groupMembers.userId, userId)))
    .leftJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(and(inArray(notes.id, [...ids]), isNull(notes.deletedAt)));
  return new Map(rows.flatMap(r => {
    const access = noteAccessFromRow(r, userId);
    if (access.role === "none") return [];
    const note = { id: r.id, title: r.title, path: canonicalNotePath(r), groupName: r.groupName, own: r.groupId === null && r.ownerId === userId, canEdit: access.permissions.edit };
    return [[r.id, note] as const];
  }));
}

/** Reading a note's document takes time, and a long conversation can have changed many. */
const NOTES_WITH_SECTIONS_MAX = 20;
const HEADING_SHOWN_MAX = 100;

/** By block id, the heading its section begins with; "" before the first one. Blocks under an empty heading are left out. */
async function loadSectionNames(deps: { db: Db; collab?: CollabServer }, noteId: string): Promise<Map<string, string>> {
  const { doc } = await loadNoteDoc(deps, noteId);
  return new Map(sectionize(doc.getXmlFragment(YDOC_FRAGMENT)).flatMap(s => {
    const name = truncateCodeUnits(s.heading.trim(), HEADING_SHOWN_MAX).text;
    return name === "" && s.sectionId !== TOP_SECTION_ID ? [] : s.blockIds.map(id => [id, name] as const);
  }));
}

/**
 * By message id, the changes each of the person's answers asked for, one entry per note. An answer whose notes were all deleted for good
 * has none. `messageIds` is oldest first. The number of queries doesn't depend on how many there are, except for `sections`: the answers whose places are to name
 * their section.
 */
export async function loadChatEdits(
  db: Db,
  userId: string,
  messageIds: readonly string[],
  applying: ReadonlySet<string>,
  sections?: { of: ReadonlySet<string>; collab?: CollabServer; log: Pick<FastifyBaseLogger, "warn"> },
): Promise<Map<string, ChatNoteEditsDto[]>> {
  if (messageIds.length === 0) return new Map();
  // Looked at on both sides of the query, as in `loadEditSuggestions`.
  const before = new Set(applying);
  const rows = await db
    .select({
      s: {
        id: aiEditSuggestions.id, noteId: aiEditSuggestions.noteId, messageId: aiEditSuggestions.messageId, kind: aiEditSuggestions.kind,
        baseIds: aiEditSuggestions.baseIds, prevId: aiEditSuggestions.prevId, nextId: aiEditSuggestions.nextId, leftOut: aiEditSuggestions.leftOut,
        state: aiEditSuggestions.state, automatic: aiEditSuggestions.automatic, reason: aiEditSuggestions.reason, editId: aiEditSuggestions.editId,
      },
      // Not `before_blocks`: a whole copy of what was there.
      edit: { afterBlockIds: noteAiEdits.afterBlockIds, anchor: noteAiEdits.anchor, revertedAt: noteAiEdits.revertedAt },
    })
    .from(aiEditSuggestions)
    .leftJoin(noteAiEdits, eq(noteAiEdits.id, aiEditSuggestions.editId))
    .where(and(eq(aiEditSuggestions.userId, userId), inArray(aiEditSuggestions.messageId, [...messageIds])))
    .orderBy(asc(aiEditSuggestions.ord));
  if (rows.length === 0) return new Map();
  const held = new Set(rows.flatMap(({ s }) => (before.has(s.id) || applying.has(s.id) ? [s.id] : [])));
  const open = await loadOpenNotes(db, userId, [...new Set(rows.map(r => r.s.noteId))]);

  const namesOf = new Map<string, Map<string, string>>();
  const position = new Map(messageIds.map((id, i) => [id, i]));
  // The newest answers first: they are the ones on screen when there are too many notes.
  const newestFirst = [...rows].sort((a, b) => position.get(b.s.messageId!)! - position.get(a.s.messageId!)!);
  const named = new Set(newestFirst.flatMap(({ s }) => (sections?.of.has(s.messageId!) && open.has(s.noteId) ? [s.noteId] : [])));
  for (const noteId of [...named].slice(0, NOTES_WITH_SECTIONS_MAX)) {
    try {
      namesOf.set(noteId, await loadSectionNames({ db, collab: sections?.collab }, noteId));
    } catch (err) {
      // The changes can be shown without them.
      sections?.log.warn({ noteId, ...errorSummaryFields(err) }, "AI chat could not name the sections of changes");
    }
  }

  const byMessage = new Map<string, Map<string, typeof rows>>();
  for (const row of rows) {
    const byNote = byMessage.get(row.s.messageId!) ?? new Map<string, typeof rows>();
    byMessage.set(row.s.messageId!, byNote);
    const list = byNote.get(row.s.noteId) ?? [];
    byNote.set(row.s.noteId, list);
    list.push(row);
  }

  return new Map([...byMessage].map(([messageId, byNote]) => [messageId, [...byNote].map(([noteId, list]): ChatNoteEditsDto => {
    const note = open.get(noteId);
    const reason = list.find(({ s }) => s.state === "pending" && s.reason !== null)?.s.reason;
    return {
      ...(note ? { note } : {}),
      ...(list.some(({ s }) => held.has(s.id)) ? { applying: true as const } : {}),
      automatic: list.some(({ s }) => s.automatic),
      ...(reason ? { reason } : {}),
      leftOut: list.reduce((sum, { s }) => sum + s.leftOut, 0),
      places: list.map(({ s, edit }) => {
        const state: ChatEditState = s.state === "applied" && edit?.revertedAt ? "reverted" : s.state;
        const written = state === "applied" && edit ? (edit.afterBlockIds[0] ?? (edit.anchor as Anchor | null)?.block_id) : undefined;
        const planned = s.kind === "insert" ? (s.prevId ?? s.nextId) : (s.baseIds[0] ?? null);
        // What was deleted leaves only a neighbour, which can be in another section.
        const inSection = state === "applied" ? edit?.afterBlockIds[0] : planned;
        const names = sections?.of.has(messageId) ? namesOf.get(noteId) : undefined;
        // What is put before everything will be above the first heading, although the block it goes before can be that heading.
        const first = state !== "applied" && s.kind === "insert" && s.prevId === null;
        const section = first ? names && "" : inSection ? names?.get(inSection) : undefined;
        return {
          id: s.id,
          state,
          blockId: note ? (written ?? planned) : null,
          canRevert: state === "applied" && edit !== null && note?.canEdit === true,
          ...(section === undefined ? {} : { section }),
        };
      }),
    };
  })]));
}

import { and, desc, eq, lt, ne, sql } from "drizzle-orm";
import type { ChatNoteCreatedDto, ChatNoteDto, ErrorCode } from "@knotebook/shared";
import type { Db } from "../../../db/index.js";
import { aiChatNotes, aiConversations, aiMessages, groups } from "../../../db/schema.js";
import { FOLDER_NOT_FOUND_MESSAGE, NOTE_FOLDER_CROSS_SPACE_MESSAGE, NOTE_FOLDER_ROLE_FORBIDDEN_MESSAGE } from "../../../folders/messages.js";
import { GROUP_NOT_FOUND_MESSAGE } from "../../../groups/queries.js";
import { errorSummaryFields } from "../../../lib/redact-db-error.js";
import type { McpToolCtx } from "../../../mcp/context.js";
import { FOLDER_NEEDS_EDIT_MESSAGE, NEW_NOTE_FOLDER_CROSS_SPACE_MESSAGE } from "../../../mcp/folder-messages.js";
import type { ToolErrorPayload } from "../../../mcp/tool-result.js";
import { createNote } from "../../../mcp/tools/create-note.js";
import { chatNoteVia } from "./content.js";
import { withCheckedNoteLinks } from "./links.js";
import { loadReachableNotes, readableSources } from "./view.js";

/** Drafts being created, by draft id. One object for both route files, made in `app.ts`. */
export type CreatingNotes = Set<string>;
export interface NotePlace { groupId: string | null; folderId: string | null }
export type CreateChatNoteFailure = { ok: false; status: number; code: ErrorCode; message: string };
export type CreateChatNoteOutcome = { ok: true; created: ChatNoteCreatedDto } | CreateChatNoteFailure;

export interface ChatNoteDeps {
  db: Db;
  creating: CreatingNotes;
  /** Test-only: awaited after a request found the draft and before it looks at `creating`. */
  draftFoundTestHook?: () => Promise<void>;
}

const failure = (status: number, code: ErrorCode, message: string): CreateChatNoteFailure => ({ ok: false, status, code, message });
export const DRAFT_NOT_FOUND = failure(404, "not_found", "No draft with that id.");
export const DRAFT_BUSY = failure(409, "server_busy", "This note is being created right now. Try again in a moment.");
export const ANSWER_NOT_FOUND = failure(404, "not_found", "No answer with that id that can be saved as a note.");
const NOTE_GONE = failure(409, "conflict", "A note was already created from this draft, and it no longer exists or you can't open it any more.");
const INTERNAL = failure(500, "internal", "Couldn't create the note.");

export interface OwnDraft { messageId: string; state: ChatNoteDto["state"]; markdown: string; sourceNoteIds: string[]; noteId: string | null; leftOut: number }

/** Null for a missing draft and for someone else's. */
export async function findOwnDraft(db: Db, userId: string, draftId: string): Promise<OwnDraft | null> {
  const [row] = await db
    .select({ messageId: aiChatNotes.messageId, state: aiChatNotes.state, markdown: aiChatNotes.markdown, sourceNoteIds: aiChatNotes.sourceNoteIds, noteId: aiChatNotes.noteId, leftOut: aiChatNotes.leftOut })
    .from(aiChatNotes)
    .innerJoin(aiMessages, eq(aiMessages.id, aiChatNotes.messageId))
    .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
    .where(and(eq(aiChatNotes.id, draftId), eq(aiConversations.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** The notes read for an answer; when it read none, those of the newest earlier answer that read any. Without `beforeSeq`, every stored answer counts as earlier. */
export async function answerSourceIds(db: Db, a: { conversationId: string; own: readonly string[]; beforeSeq?: number }): Promise<string[]> {
  if (a.own.length > 0) return [...a.own];
  const [earlier] = await db
    .select({ ids: aiMessages.sourceNoteIds })
    .from(aiMessages)
    .where(and(eq(aiMessages.conversationId, a.conversationId), sql`cardinality(${aiMessages.sourceNoteIds}) > 0`, a.beforeSeq === undefined ? undefined : lt(aiMessages.seq, a.beforeSeq)))
    .orderBy(desc(aiMessages.seq))
    .limit(1);
  return earlier?.ids ?? [];
}

/** `createNote` answers a model; people get the codes, statuses and, where it speaks of tools, the words of the REST routes. */
export function refusalToHttp({ code, message }: Pick<ToolErrorPayload, "code" | "message">): CreateChatNoteFailure {
  switch (code) {
    // Only a folder can be missing there: a group has its own code.
    case "not_found": return failure(404, "folder_not_found", FOLDER_NOT_FOUND_MESSAGE);
    case "group_not_found": return failure(404, "group_not_found", GROUP_NOT_FOUND_MESSAGE);
    case "forbidden": return failure(403, "forbidden", message === FOLDER_NEEDS_EDIT_MESSAGE ? NOTE_FOLDER_ROLE_FORBIDDEN_MESSAGE : "Your role in this group can't create notes.");
    case "server_busy": return failure(409, "server_busy", "The server is busy. Try again in a moment.");
    case "too_many_requests": return failure(429, "too_many_requests", "Too many writes. Wait a moment and try again.");
    case "note_too_large": return failure(413, code, message);
    case "internal": return INTERNAL;
    case "invalid_body":
      return message === NEW_NOTE_FOLDER_CROSS_SPACE_MESSAGE
        ? failure(400, "folder_cross_space", NOTE_FOLDER_CROSS_SPACE_MESSAGE)
        : failure(400, "invalid_body", "This deployment cannot create a note with content.");
    default: return failure(400, code, message);
  }
}

async function writeNote(ctx: McpToolCtx, n: { title: string; text: string; sourceNoteIds: readonly string[]; place: NotePlace }): Promise<CreateChatNoteOutcome> {
  const { groupId, folderId } = n.place;
  const sources = await readableSources(ctx.db, ctx.userId, n.sourceNoteIds);
  const { via, leftOut } = chatNoteVia({ sources, title: n.title, groupId, base: ctx.publicOrigin });
  // Only here is it certain where the note goes, and so who will read the titles.
  const content = await withCheckedNoteLinks(ctx.db, ctx.userId, n.text, ctx.publicOrigin, { groupId });
  const result = await createNote(
    { title: n.title, content, ...(groupId !== null ? { group_id: groupId } : {}), ...(folderId !== null ? { folder_id: folderId } : {}) },
    ctx,
    via,
  );
  if (result.isError === true) return refusalToHttp(result.structuredContent as ToolErrorPayload);
  const { note } = result.structuredContent as { note: { id: string; url: string } };
  // Not the title of the result: that one is cut for a model.
  return { ok: true, created: { note: { id: note.id, title: n.title, path: note.url }, leftOut: leftOut() } };
}

function unexpected(ctx: McpToolCtx, err: unknown): CreateChatNoteFailure {
  // Only the summary: the message of a non-database error can carry note text.
  ctx.log.error({ userId: ctx.userId, ...errorSummaryFields(err) }, "AI chat note could not be created");
  return INTERNAL;
}

/** The note exists by now, so a failure here must not read as "not created". */
async function markCreated(d: ChatNoteDeps, ctx: McpToolCtx, draftId: string, made: ChatNoteCreatedDto, i: { groupId: string | null; automatic: boolean }): Promise<void> {
  // Looked up rather than set: the group can be gone by now, and a failing foreign key would leave the row a draft.
  const groupId = sql`(select ${groups.id} from ${groups} where ${groups.id} = ${i.groupId}::uuid)`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // Whatever the state: a cancel can have crossed the start of the creation. No row is fine too, the conversation may be gone.
      await d.db.update(aiChatNotes).set({ state: "created", noteId: made.note.id, groupId, automatic: i.automatic, leftOut: made.leftOut, reason: null }).where(eq(aiChatNotes.id, draftId));
      return;
    } catch (err) {
      ctx.log.error({ userId: ctx.userId, draftId, noteId: made.note.id, attempt, ...errorSummaryFields(err) }, "AI chat draft could not be marked as created");
    }
  }
}

async function recordFailure(d: ChatNoteDeps, ctx: McpToolCtx, draftId: string): Promise<void> {
  try {
    await d.db.update(aiChatNotes).set({ reason: "failed" }).where(and(eq(aiChatNotes.id, draftId), ne(aiChatNotes.state, "created")));
  } catch (err) {
    ctx.log.error({ userId: ctx.userId, draftId, ...errorSummaryFields(err) }, "AI chat draft could not be marked as failed");
  }
}

interface CreateFromDraftInput { ctx: McpToolCtx; draftId: string; title: string; place: NotePlace; automatic: boolean }

/** The draft must already be in `creating`: a state read before that can be out of date. */
async function createHeldDraft(d: ChatNoteDeps, i: CreateFromDraftInput): Promise<CreateChatNoteOutcome> {
  const { ctx, draftId } = i;
  const draft = await findOwnDraft(d.db, ctx.userId, draftId);
  if (draft === null) return DRAFT_NOT_FOUND;
  if (draft.state === "created") {
    const note = draft.noteId === null ? undefined : (await loadReachableNotes(d.db, ctx.userId, [draft.noteId])).get(draft.noteId);
    return note === undefined ? NOTE_GONE : { ok: true, created: { note: { id: draft.noteId!, title: note.title, path: note.path }, leftOut: draft.leftOut } };
  }
  const out = await writeNote(ctx, { title: i.title, text: draft.markdown, sourceNoteIds: draft.sourceNoteIds, place: i.place });
  if (out.ok) await markCreated(d, ctx, draftId, out.created, { groupId: i.place.groupId, automatic: i.automatic });
  return out;
}

/**
 * Never rejects. `title` is already checked; `draftId` is a lowercased UUID.
 * `automatic`: the caller has already put the draft into `creating`; from this call on, taking it out is done here. A failure is then also stored as the draft's reason.
 */
export async function createFromDraft(d: ChatNoteDeps, i: CreateFromDraftInput): Promise<CreateChatNoteOutcome> {
  const { ctx, draftId } = i;
  if (!i.automatic) {
    try {
      // Before `creating` is looked at, so that someone else's draft is always 404 and never held up by a stranger's request.
      if ((await findOwnDraft(d.db, ctx.userId, draftId)) === null) return DRAFT_NOT_FOUND;
      await d.draftFoundTestHook?.();
    } catch (err) {
      return unexpected(ctx, err);
    }
    // No await between the look and the add.
    if (d.creating.has(draftId)) return DRAFT_BUSY;
    d.creating.add(draftId);
  }
  try {
    const out = await createHeldDraft(d, i).catch(err => unexpected(ctx, err));
    // Before the draft leaves the set, so a reader who no longer sees it being created sees why it wasn't.
    if (!out.ok && i.automatic) await recordFailure(d, ctx, draftId);
    return out;
  } finally {
    d.creating.delete(draftId);
  }
}

/** Never rejects. `title` is already checked; `messageId` is a lowercased UUID. */
export async function saveAnswerAsNote(d: Pick<ChatNoteDeps, "db">, i: { ctx: McpToolCtx; messageId: string; title: string; place: NotePlace }): Promise<CreateChatNoteOutcome> {
  const { ctx } = i;
  try {
    const [m] = await d.db
      .select({ role: aiMessages.role, status: aiMessages.status, text: aiMessages.text, seq: aiMessages.seq, conversationId: aiMessages.conversationId, sourceNoteIds: aiMessages.sourceNoteIds })
      .from(aiMessages)
      .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
      .where(and(eq(aiMessages.id, i.messageId), eq(aiConversations.userId, ctx.userId)))
      .limit(1);
    if (m === undefined || m.role !== "assistant" || m.status === "error" || m.text.trim() === "") return ANSWER_NOT_FOUND;
    const sourceNoteIds = await answerSourceIds(d.db, { conversationId: m.conversationId, own: m.sourceNoteIds, beforeSeq: m.seq });
    return await writeNote(ctx, { title: i.title, text: m.text, sourceNoteIds, place: i.place });
  } catch (err) {
    return unexpected(ctx, err);
  }
}

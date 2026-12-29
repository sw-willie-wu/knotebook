import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { ChatEditReason, ChatWriteMode } from "@knotebook/shared";
import type { Db } from "../../db/index.js";
import { notes } from "../../db/schema.js";
import type { FixedWindowLimiter } from "../../http/rate-limit.js";
import { knowledgeFieldViewForNote } from "../../knowledge/fields/queries.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";
import type { McpToolCtx } from "../../mcp/context.js";
import { visibleNoteTargets } from "../../notes/editing/candidates.js";
import { DOC_TOO_COMPLEX } from "../../notes/editing/doc-jobs.js";
import { siteOriginOf } from "../../notes/editing/markdown.js";
import { docAsk, loadNoteState } from "../../notes/editing/read.js";
import { loadChatPreferences } from "../chat/notes/plan.js";
import { decideNoteEdits, pointsAtNote } from "./decide.js";
import type { EditPlanner } from "./tool.js";
import type { NoteSuggestions, PlannedNoteEdits } from "./types.js";

/** Plans as `ctx.userId`, on the note as it is now. */
export function noteEditPlanner(ctx: Pick<McpToolCtx, "db" | "collab" | "editing" | "userId">): EditPlanner {
  const { db, collab, editing, userId } = ctx;
  if (editing === undefined) throw new Error("noteEditPlanner: this deployment has no editing runtime; check ctx.writes.available first");
  return async (noteId, edits, groupId, signal) => {
    const candidates = await visibleNoteTargets(db, userId);
    const fields = await knowledgeFieldViewForNote(db, noteId);
    const { state } = await loadNoteState({ db, collab }, noteId);
    // A job that has been handed over can't be called back.
    signal.throwIfAborted();
    const budgetMs = editing.parser.fileBudget().remainingMs;
    const result = await editing.runDoc(
      userId,
      { kind: "editPlan", state: new Uint8Array(state), owner: userId, edits, groupId, candidates, siteOrigin: siteOriginOf(editing.baseUrl), budgetMs, fields },
      {
        ask: docAsk(db, userId),
        extraWeight: edits.reduce((n, e) => n + e.markdown.length + (e.find?.length ?? 0), 0),
        // The parsing budget, plus one time limit for exporting the whole note first.
        timeoutMs: budgetMs + editing.parser.timeoutMs(),
      },
    );
    return result === DOC_TOO_COMPLEX ? { ok: false, code: "too_complex" } : result;
  };
}

/**
 * Called after the model has answered, so that a switch, a choice or a right changed meanwhile counts. Never rejects: the answer must be
 * stored whatever happens here. For a note that comes back automatic, the hourly limit has been charged.
 * `question` is only what the person typed. `openNoteId` and `referenceNoteIds` as the question began, only notes they could read.
 * `signal`: aborted once the person has stopped or gone.
 */
export async function planChatEdits(
  d: { db: Db; limiter: Pick<FixedWindowLimiter, "consume">; log: FastifyBaseLogger },
  i: { userId: string; conversationId: string; notes: readonly PlannedNoteEdits[]; mode: ChatWriteMode; question: string; openNoteId: string | null; referenceNoteIds: ReadonlySet<string>; signal: AbortSignal },
): Promise<NoteSuggestions[]> {
  const { userId, mode } = i;
  const planned = i.notes.map(n => ({ noteId: n.noteId.toLowerCase(), places: n.edits.map(e => ({ ...e, id: randomUUID() })), leftOut: n.leftOut }));
  const waiting = (reason: ChatEditReason | null) => ({ automatic: false, reason });
  const undecided = waiting(mode === "ask" ? null : "failed");
  try {
    const { writing } = await loadChatPreferences(d.db, userId);
    const visible = await visibleNoteTargets(d.db, userId);
    const titles = new Map(visible.map(t => [t.id, t.title]));
    const own = new Set(
      (await d.db.select({ id: notes.id }).from(notes).where(and(inArray(notes.id, planned.map(n => n.noteId)), eq(notes.ownerId, userId), isNull(notes.groupId), isNull(notes.deletedAt)))).map(n => n.id),
    );
    const decide = (noteId: string): Pick<NoteSuggestions, "automatic" | "reason"> => {
      const title = titles.get(noteId);
      if (title === undefined) return undecided;
      const note = { id: noteId, title, own: own.has(noteId) };
      const decision = decideNoteEdits({
        mode,
        choices: { own: writing.editOwnNote, shared: writing.editSharedNote },
        own: note.own,
        siteAllowsShared: writing.groupsAutomatic,
        pointedAt: pointsAtNote({ note, openNoteId: i.openNoteId, referenceNoteIds: i.referenceNoteIds, question: i.question, visibleTitles: [...titles.values()] }),
      });
      if (!decision.automatic) return decision;
      if (i.signal.aborted) return waiting(null);
      return d.limiter.consume(userId) ? { automatic: true, reason: null } : waiting("limit");
    };
    return planned.map(n => ({ ...n, ...decide(n.noteId) }));
  } catch (err) {
    d.log.error({ userId, conversationId: i.conversationId, ...errorSummaryFields(err) }, "AI chat changes could not be decided on");
    return planned.map(n => ({ ...n, ...undecided }));
  }
}

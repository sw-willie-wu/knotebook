import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { ChatWriteMode, ChatWritingDto } from "@knotebook/shared";
import type { Db } from "../../../db/index.js";
import { siteSettings, users } from "../../../db/schema.js";
import type { FixedWindowLimiter } from "../../../http/rate-limit.js";
import { errorSummaryFields } from "../../../lib/redact-db-error.js";
import type { ProposedNote } from "../loop.js";
import type { NewChatNote } from "../tx/notes.js";
import { answerSourceIds } from "./create.js";
import { decideNewNote } from "./decide.js";
import { hasConfirmedGroup, loadAskedPlace } from "./place.js";

export async function loadChatPreferences(db: Db, userId: string): Promise<{ referencesOnly: boolean; writing: ChatWritingDto }> {
  const [row] = await db
    .select({ referencesOnly: users.chatReferencesOnly, mode: users.chatWriteMode, newOwnNote: users.chatNewOwnNote, newGroupNote: users.chatNewGroupNote, editOwnNote: users.chatEditOwnNote, editSharedNote: users.chatEditSharedNote, groupsAutomatic: siteSettings.aiChatAutoGroupWrites })
    .from(users)
    .leftJoin(siteSettings, eq(siteSettings.singleton, true))
    .where(eq(users.id, userId));
  // Without a row nothing may be written unasked.
  return {
    referencesOnly: row?.referencesOnly ?? false,
    writing: { mode: row?.mode ?? "ask", newOwnNote: row?.newOwnNote ?? "ask", newGroupNote: row?.newGroupNote ?? "ask", editOwnNote: row?.editOwnNote ?? "ask", editSharedNote: row?.editSharedNote ?? "ask", groupsAutomatic: row?.groupsAutomatic ?? false },
  };
}

export interface ChatNotePlan {
  draft: Omit<NewChatNote, "messageId">;
  /** Create the note at once; the hourly limit has been charged. */
  create: boolean;
}

/**
 * Called after the model has answered, so that a switch, a choice or a right changed meanwhile counts. Never rejects: the answer must be stored whatever happens here.
 * `question` is only what the person typed. `signal`: aborted once the person has stopped or gone.
 */
export async function planChatNote(
  d: { db: Db; limiter: Pick<FixedWindowLimiter, "consume">; log: FastifyBaseLogger },
  i: { userId: string; conversationId: string; note: ProposedNote; mode: ChatWriteMode; question: string; ownSourceIds: readonly string[]; signal: AbortSignal },
): Promise<ChatNotePlan> {
  const { note, mode, userId } = i;
  const base = { id: randomUUID(), title: note.title, markdown: note.content, leftOut: note.leftOut };
  try {
    const sourceNoteIds = await answerSourceIds(d.db, { conversationId: i.conversationId, own: i.ownSourceIds });
    const { writing } = await loadChatPreferences(d.db, userId);
    const { place, groupId } = await loadAskedPlace(d.db, userId, note.group, i.question);
    const draft = { ...base, groupId, sourceNoteIds };
    let decision = decideNewNote({ writing, mode, place });
    if (decision.reason === "group_first" && place.kind === "group" && groupId !== null) {
      decision = decideNewNote({ writing, mode, place: { ...place, confirmed: await hasConfirmedGroup(d.db, userId, groupId) } });
    }
    if (!decision.create) return { create: false, draft: { ...draft, reason: decision.reason ?? null } };
    if (i.signal.aborted) return { create: false, draft: { ...draft, reason: null } };
    if (!d.limiter.consume(userId)) return { create: false, draft: { ...draft, reason: "limit" } };
    return { create: true, draft: { ...draft, reason: null } };
  } catch (err) {
    d.log.error({ userId, conversationId: i.conversationId, ...errorSummaryFields(err) }, "AI chat note could not be decided on");
    return { create: false, draft: { ...base, groupId: null, sourceNoteIds: i.ownSourceIds, reason: mode === "ask" ? null : "failed" } };
  }
}

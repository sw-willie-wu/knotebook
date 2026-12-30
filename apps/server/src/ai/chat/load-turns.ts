import { and, asc, eq, ne } from "drizzle-orm";
import type { Db } from "../../db/index.js";
import { aiChatNotes, aiMessages } from "../../db/schema.js";
import type { ApplyingEdits } from "../edits/service.js";
import { loadChatEdits } from "../edits/view.js";
import { storedTurnEdits, type SeqTurn } from "./context.js";
import { readStoredUsage } from "./stored-usage.js";
import type { MessageUsage } from "./usage-view.js";

/**
 * The conversation as the model is told of it, oldest first. The caller has checked that it is the user's. `except`: the question being asked.
 * `tellEdits` false: the changes proposed in it aren't listed to the model.
 */
export async function loadTurns(db: Db, userId: string, conversationId: string, o: { applying: ApplyingEdits; except?: string; tellEdits: boolean }): Promise<Array<SeqTurn & MessageUsage>> {
  const rows = await db
    .select({ id: aiMessages.id, seq: aiMessages.seq, role: aiMessages.role, text: aiMessages.text, usage: aiMessages.usage, note: { title: aiChatNotes.title, markdown: aiChatNotes.markdown, state: aiChatNotes.state, noteId: aiChatNotes.noteId } })
    .from(aiMessages)
    .leftJoin(aiChatNotes, eq(aiChatNotes.messageId, aiMessages.id))
    .where(and(eq(aiMessages.conversationId, conversationId), o.except === undefined ? undefined : ne(aiMessages.id, o.except)))
    .orderBy(asc(aiMessages.seq));
  // Loaded also for a page that isn't told about them: which answers count as answers must not depend on the page.
  const earlierEdits = await loadChatEdits(db, userId, rows.flatMap(r => (r.role === "assistant" ? [r.id] : [])), o.applying);
  return rows.map(({ id, seq, role, text, usage, note }): SeqTurn & MessageUsage => {
    const edits = earlierEdits.get(id)?.map(storedTurnEdits);
    return { seq, role: role as SeqTurn["role"], text, usage: readStoredUsage(usage), ...(note !== null ? { note } : {}), ...(edits !== undefined ? { edits, editsUntold: !o.tellEdits } : {}) };
  });
}

import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { aiEditSuggestions, notes } from "../../../db/schema.js";
import type { Tx } from "../../../db/tx.js";
import type { EditTarget, NoteSuggestions } from "../types.js";

/** The person's undecided suggestions that a new one for `target` replaces: same blocks, or an insert after the same block. */
function replacedBy(target: EditTarget) {
  if (target.kind !== "insert") return sql`${aiEditSuggestions.baseIds} && ${sql.param(target.ids)}::text[]`;
  return and(eq(aiEditSuggestions.kind, "insert"), sql`${aiEditSuggestions.prevId} is not distinct from ${target.prevId}`);
}

/**
 * Runs in the transaction that stores the answer. Older undecided suggestions over the same place are dropped, except those in
 * `applying`: dropped while being written, a place would have changed the note with nothing left to revert it from.
 */
export async function storeSuggestionsInTx(
  tx: Tx,
  s: { userId: string; messageId: string | null; notes: readonly NoteSuggestions[]; applying: ReadonlySet<string> },
): Promise<void> {
  if (s.notes.length === 0) return;
  // A note can be deleted for good since the change was planned; a failing foreign key would cost the answer too.
  const found = await tx.select({ id: notes.id }).from(notes).where(inArray(notes.id, s.notes.map(n => n.noteId))).for("key share");
  const there = new Set(found.map(n => n.id));
  const kept = s.notes.filter(n => there.has(n.noteId));
  const held = [...s.applying];

  // All before the first insert, so that no new place replaces another of the same answer.
  // In one order of notes: two answers of one person can be stored at once, and a deadlock would cost one of them its answer.
  for (const n of [...kept].sort((a, b) => (a.noteId < b.noteId ? -1 : 1))) {
    for (const p of n.places) {
      await tx
        .update(aiEditSuggestions)
        .set({ state: "dropped", blocks: [], updatedAt: sql`now()` })
        .where(and(
          eq(aiEditSuggestions.userId, s.userId), eq(aiEditSuggestions.noteId, n.noteId), eq(aiEditSuggestions.state, "pending"),
          replacedBy(p.target), held.length > 0 ? notInArray(aiEditSuggestions.id, held) : undefined,
        ));
    }
  }

  let ord = 0;
  const rows = kept.flatMap(n => {
    // What was removed from places that nothing else was left of has no row of its own.
    const unplaced = Math.max(0, n.leftOut - n.places.reduce((sum, p) => sum + p.leftOut, 0));
    return n.places.map(({ id, target, blocks, leftOut }, i) => ({
      id, userId: s.userId, noteId: n.noteId, messageId: s.messageId, ord: ord++, kind: target.kind,
      ...(target.kind === "insert" ? { prevId: target.prevId, nextId: target.nextId } : { baseIds: target.ids, baseFps: target.fps }),
      blocks: blocks as unknown[], leftOut: leftOut + (i === 0 ? unplaced : 0), automatic: n.automatic, reason: n.reason,
    }));
  });
  if (rows.length > 0) await tx.insert(aiEditSuggestions).values(rows);
}

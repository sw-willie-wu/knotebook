import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { REFERENCE_EVENTS_RETENTION, type ReferenceEventAction, type ReferenceKind } from "@knotebook/shared";
import { foreignKeyViolationConstraint } from "../../db/pg-errors.js";
import type { Tx } from "../../db/tx.js";
import { noteReferenceEvents } from "../../db/schema.js";
import type { ReferenceActor } from "./write.js";

// The name drizzle generated in the migration.
const REFERENCE_EVENTS_TOKEN_FK = "note_reference_events_token_id_api_tokens_id_fk";

/**
 * The actor's credential was deleted (revoked) after the request authenticated with it, so the event row can't point at it. Only this
 * constraint means that; any other foreign key failure is a target deleted under the write.
 */
export function isActorTokenRevoked(err: unknown): boolean {
  return foreignKeyViolationConstraint(err) === REFERENCE_EVENTS_TOKEN_FK;
}

export interface ReferenceEventRow {
  actor: ReferenceActor;
  action: ReferenceEventAction;
  referenceId: string | null;
  targetKind: ReferenceKind;
  targetId: string;
  revertOf?: string;
}

/**
 * The caller holds the note's row lock, which is what keeps the trim below exact. `clock_timestamp()` rather than the default `now()`:
 * `now()` is the transaction start, so a writer that waited on the note lock would be stamped older than the writer it waited for and
 * the trim could drop the newest row. Trimming a revert's original cascades to the revert row through `revert_of`.
 */
export async function recordReferenceEventsInTx(tx: Tx, noteId: string, rows: ReferenceEventRow[]): Promise<string[]> {
  if (rows.length === 0) return [];
  const inserted = await tx
    .insert(noteReferenceEvents)
    .values(rows.map(r => ({
      noteId,
      userId: r.actor.userId,
      tokenId: r.actor.tokenId,
      agentLabel: r.actor.agentLabel,
      action: r.action,
      source: r.actor.source,
      referenceId: r.referenceId,
      targetKind: r.targetKind,
      targetId: r.targetId,
      revertOf: r.revertOf ?? null,
      createdAt: sql`clock_timestamp()`,
    })))
    .returning({ id: noteReferenceEvents.id });
  const keep = tx
    .select({ id: noteReferenceEvents.id })
    .from(noteReferenceEvents)
    .where(eq(noteReferenceEvents.noteId, noteId))
    .orderBy(desc(noteReferenceEvents.createdAt), desc(noteReferenceEvents.id))
    .limit(REFERENCE_EVENTS_RETENTION);
  await tx.delete(noteReferenceEvents).where(and(eq(noteReferenceEvents.noteId, noteId), notInArray(noteReferenceEvents.id, keep)));
  return inserted.map(r => r.id);
}

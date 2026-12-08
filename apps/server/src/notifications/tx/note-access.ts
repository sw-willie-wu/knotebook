import { sql } from "drizzle-orm";
import type { NoteAccessRemovedReason } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";

export interface NoteAccessActor {
  userId: string;
  agentLabel: string | null;
}

export type NoteAccessEvent = { kind: "note_shared" } | { kind: "note_access_removed"; reason: NoteAccessRemovedReason };

export interface NoteAccessTarget {
  noteId: string;
  title: string;
  userId: string;
}

/**
 * Distinct recipient ids written; targets equal to the actor are skipped (the table forbids a person's own action). A failed insert fails the
 * caller's transaction on purpose: it must not be wrapped in a savepoint.
 */
export async function writeNoteAccessNotificationsInTx(
  tx: Tx,
  input: { event: NoteAccessEvent; actor: NoteAccessActor; targets: readonly NoteAccessTarget[] },
): Promise<string[]> {
  if (input.targets.length === 0) return [];
  const { event, actor, targets } = input;
  const reason = event.kind === "note_access_removed" ? event.reason : null;
  const res = await tx.execute<{ user_id: string }>(sql`
    insert into notifications (user_id, kind, note_id, actor_id, actor_agent_label, note_title, reason)
    select distinct on (t.user_id, t.note_id) t.user_id, ${event.kind}::text, t.note_id, ${actor.userId}::uuid, ${actor.agentLabel}::text, t.title, ${reason}::text
    from unnest(${sql.param(targets.map(t => t.userId))}::uuid[], ${sql.param(targets.map(t => t.noteId))}::uuid[], ${sql.param(targets.map(t => t.title))}::text[]) as t(user_id, note_id, title)
    where t.user_id <> ${actor.userId}::uuid
    returning user_id
  `);
  return [...new Set(res.rows.map(r => r.user_id))];
}

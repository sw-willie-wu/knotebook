import { inArray, sql } from "drizzle-orm";
import type { NoteAccessRemovedReason } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { noteShares } from "../../db/schema.js";
import type { CreatedNotification } from "../created.js";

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

const ACCESS_COLUMNS = sql`user_id, kind, note_id, actor_id, actor_agent_label, note_title, reason`;

/**
 * The rows written; targets equal to the actor are skipped (the table forbids a person's own action). A failed insert fails the
 * caller's transaction on purpose: it must not be wrapped in a savepoint.
 */
export async function writeNoteAccessNotificationsInTx(
  tx: Tx,
  input: { event: NoteAccessEvent; actor: NoteAccessActor; targets: readonly NoteAccessTarget[] },
): Promise<CreatedNotification[]> {
  if (input.targets.length === 0) return [];
  const { event, actor, targets } = input;
  const reason = event.kind === "note_access_removed" ? event.reason : null;
  const res = await tx.execute<{ id: string; user_id: string }>(sql`
    insert into notifications (${ACCESS_COLUMNS})
    select distinct on (t.user_id, t.note_id) t.user_id, ${event.kind}::text, t.note_id, ${actor.userId}::uuid, ${actor.agentLabel}::text, t.title, ${reason}::text
    from unnest(${sql.param(targets.map(t => t.userId))}::uuid[], ${sql.param(targets.map(t => t.noteId))}::uuid[], ${sql.param(targets.map(t => t.title))}::text[]) as t(user_id, note_id, title)
    where t.user_id <> ${actor.userId}::uuid
    returning id, user_id
  `);
  return res.rows.map(r => ({ id: r.id, userId: r.user_id, agentLabel: null }));
}

/**
 * One `trashed` row per sharee of each note, written with the trash UPDATE's own rows so the titles are the ones that were trashed. Returns the
 * rows written; a failed insert fails the caller's transaction on purpose (no savepoint).
 */
export async function writeTrashedNoteNotificationsInTx(
  tx: Tx,
  input: { actor: NoteAccessActor; notes: readonly { id: string; title: string }[] },
): Promise<CreatedNotification[]> {
  if (input.notes.length === 0) return [];
  const titles = new Map(input.notes.map(n => [n.id, n.title]));
  const shares = await tx.select({ noteId: noteShares.noteId, userId: noteShares.userId }).from(noteShares).where(inArray(noteShares.noteId, [...titles.keys()]));
  return writeNoteAccessNotificationsInTx(tx, {
    event: { kind: "note_access_removed", reason: "trashed" },
    actor: input.actor,
    targets: shares.map(s => ({ noteId: s.noteId, userId: s.userId, title: titles.get(s.noteId)! })),
  });
}

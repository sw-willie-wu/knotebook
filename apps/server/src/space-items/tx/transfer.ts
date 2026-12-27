import { and, asc, eq, sql } from "drizzle-orm";
import type { Tx } from "../../db/tx.js";
import { noteReferenceEvents, noteReferences, spaceItems } from "../../db/schema.js";
import { findSpaceLinkInTx } from "./links.js";

/**
 * The caller holds the source space's row (the group row FOR UPDATE, or the owner's `users` row FOR NO KEY UPDATE, which doesn't block an insert's KEY SHARE: safe because library
 * inserts into a personal space come through the note row lock or the owner's own session, and a deleted account is disabled) and the recipient's space lock; the recipient's links are only read through `findSpaceLinkInTx`, a transfer never creates one. */
export async function mergeAndMoveSpaceItemsInTx(tx: Tx, source: { groupId: string } | { ownerId: string }, recipientId: string): Promise<void> {
  const from = () => ("groupId" in source ? eq(spaceItems.groupId, source.groupId) : eq(spaceItems.ownerId, source.ownerId));
  const groupLinks = await tx
    .select({ id: spaceItems.id, url: spaceItems.url })
    .from(spaceItems)
    .where(and(from(), eq(spaceItems.kind, "link")))
    .orderBy(asc(spaceItems.id));
  for (const g of groupLinks) {
    const r = await findSpaceLinkInTx(tx, { kind: "user", id: recipientId }, g.url!);
    if (!r) continue;
    // A note holding both keeps the earlier row; equal timestamps fall back to id so exactly one survives.
    await tx.execute(sql`
      delete from ${noteReferences} x using ${noteReferences} y
      where x.note_id = y.note_id
        and ((x.target_item_id = ${g.id} and y.target_item_id = ${r.id}) or (x.target_item_id = ${r.id} and y.target_item_id = ${g.id}))
        and (x.added_at, x.id) > (y.added_at, y.id)`);
    await tx.update(noteReferences).set({ targetItemId: r.id }).where(eq(noteReferences.targetItemId, g.id));
    // Reference rows before event rows, the order a revert and a note purge (`deleteNotesInTx`) lock them in; the reverse can deadlock
    // with a revert or a purge of a note already moved out of the source space, neither of which takes the source lock.
    await tx.update(noteReferenceEvents).set({ targetId: r.id }).where(and(eq(noteReferenceEvents.targetId, g.id), eq(noteReferenceEvents.targetKind, "link")));
    await tx.delete(spaceItems).where(eq(spaceItems.id, g.id));
  }
  await tx.update(spaceItems).set({ ownerId: recipientId, groupId: null }).where(from());
}

/**
 * Lock order: the caller holds the note (FOR UPDATE for a move, KEY SHARE for a copy) and the target group's row FOR KEY SHARE; then the referenced items
 * and the reused copies FOR KEY SHARE in one ascending-id statement, before any space lock: deleting a group or an account locks its items FOR UPDATE in
 * ascending id before its space lock. Then the target's space lock, the new rows, the reference rows, and last the event rows (the order of every other path).
 * The target's existing links are not locked: one deleted before a reference points at it surfaces as a foreign key violation, which callers answer as busy.
 */
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { CopiedFileRef, ReferenceCopiesDto } from "@knotebook/shared";
import { foreignKeyViolationConstraint } from "../../db/pg-errors.js";
import type { Tx } from "../../db/tx.js";
import { noteReferences, spaceItems } from "../../db/schema.js";
import { TxAbort } from "../../http/tx-abort.js";
import { findOrCreateSpaceLinkInTx } from "../../space-items/tx/links.js";
import { loadCopyCandidates, type CopyCandidate } from "../copy-candidates.js";
import { reusableCopies, targetLibraryRefusal, type PreparedReferenceCopies } from "../copy-to-space.js";
import { REFERENCE_BUSY_MESSAGE } from "../messages.js";
import { recordReferenceEventsInTx, type ReferenceEventRow } from "./events.js";
import type { ReferenceActor } from "./write.js";

// The name drizzle generated in the migration.
const REFERENCE_TARGET_ITEM_FK = "note_references_target_item_id_space_items_id_fk";

/** The target's own link was deleted between finding it and pointing at it. */
export function isReferenceTargetGone(err: unknown): boolean {
  return foreignKeyViolationConstraint(err) === REFERENCE_TARGET_ITEM_FK;
}

export interface LockedReferenceCopies {
  prepared: PreparedReferenceCopies;
  /** Read under the lock, every state. */
  candidates: readonly CopyCandidate[];
  /** New files only. */
  incomingBytes: number;
  /** True when a file or link may be created. */
  needsSpaceLock: boolean;
  /** Every item the note references now. */
  liveItemIds: readonly string[];
}

/** Must run before the note's row changes space: the read rule compares items with the note's current space. */
export async function lockReferenceCopiesInTx(tx: Tx, input: { noteId: string; userId: string; prepared: PreparedReferenceCopies }): Promise<LockedReferenceCopies> {
  const { prepared } = input;
  const refs = await tx.select({ itemId: noteReferences.targetItemId }).from(noteReferences).where(eq(noteReferences.noteId, input.noteId));
  const wanted = [...new Set([...refs.flatMap(r => (r.itemId === null ? [] : [r.itemId])), ...prepared.reuse.map(p => p.toItemId)])];
  const locked = new Set(
    wanted.length === 0
      ? []
      : (await tx.select({ id: spaceItems.id }).from(spaceItems).where(inArray(spaceItems.id, wanted)).orderBy(asc(spaceItems.id)).for("key share")).map(i => i.id),
  );
  const refusal = await targetLibraryRefusal(tx, input.userId, prepared.target);
  if (refusal !== null) throw refusal;

  const candidates = await loadCopyCandidates(tx, { noteIds: [input.noteId], userId: input.userId, target: prepared.target });
  const reuse = await reusableCopies(tx, { pairs: prepared.reuse, candidates, userId: input.userId, target: prepared.target });
  const settled = new Set([...prepared.files.map(p => p.fromItemId), ...reuse.map(p => p.fromItemId), ...prepared.missing]);
  // A reference added since the preparation, or since the read above: its file has no copy yet, or its item isn't locked. A retry sees it.
  if (candidates.some(c => !locked.has(c.itemId) || (c.kind === "file" && c.state === "copy" && !settled.has(c.itemId)))) {
    throw new TxAbort(409, "server_busy", REFERENCE_BUSY_MESSAGE);
  }
  const sizes = new Map(candidates.filter(c => c.kind === "file" && c.state === "copy").map(c => [c.itemId, c.size ?? 0]));
  const fresh = prepared.files.filter(p => sizes.has(p.fromItemId));
  return {
    prepared: { ...prepared, reuse },
    candidates,
    incomingBytes: fresh.reduce((sum, p) => sum + sizes.get(p.fromItemId)!, 0),
    needsSpaceLock: fresh.length > 0 || candidates.some(c => c.kind === "link" && c.state === "copy"),
    liveItemIds: [...new Set(candidates.map(c => c.itemId))],
  };
}

export interface CreatedReferenceCopies {
  map: Map<string, string>;
  result: ReferenceCopiesDto;
  /** The part of `result.files` that isn't a reused copy. */
  newFiles: CopiedFileRef[];
  unusedFileIds: string[];
}

/**
 * The caller holds the target's space lock when `needsSpaceLock`. `map` is original item id -> target item id. `unusedFileIds` are prepared files that
 * nothing references any more; they are on disk without a row, and the caller deletes them after the commit.
 */
export async function createItemCopiesInTx(tx: Tx, locked: LockedReferenceCopies, userId: string): Promise<CreatedReferenceCopies> {
  const { target, files: prepared, reuse } = locked.prepared;
  const wanted = new Map(locked.candidates.filter(c => c.state === "copy").map(c => [c.itemId, c]));
  const map = new Map<string, string>();
  const newFiles: CopiedFileRef[] = [];
  const unusedFileIds: string[] = [];
  const rows: Array<typeof spaceItems.$inferInsert> = [];
  for (const p of prepared) {
    const source = wanted.get(p.fromItemId);
    if (source === undefined) {
      unusedFileIds.push(p.toItemId);
      continue;
    }
    rows.push({
      id: p.toItemId, ...(target.kind === "user" ? { ownerId: target.id } : { groupId: target.id }),
      kind: "file", createdBy: userId, mime: source.mime, size: source.size, fileName: source.fileName,
    });
    newFiles.push(p);
    map.set(p.fromItemId, p.toItemId);
  }
  if (rows.length > 0) await tx.insert(spaceItems).values(rows);
  for (const p of reuse) map.set(p.fromItemId, p.toItemId);
  const linkItemIds = new Set<string>();
  for (const c of wanted.values()) {
    if (c.kind !== "link") continue;
    const { itemId } = await findOrCreateSpaceLinkInTx(tx, { space: target, url: c.url!, title: c.title, createdBy: userId });
    linkItemIds.add(itemId);
    map.set(c.itemId, itemId);
  }
  const left = locked.candidates.filter(c => c.state !== "in_target" && !map.has(c.itemId)).length;
  return { map, result: { files: [...newFiles, ...reuse], linkItemIds: [...linkItemIds], left }, newFiles, unusedFileIds };
}

/** The caller holds the note's row lock. A reference keeps its id and `added_at`, so the panel keeps its order and an earlier change can still be reverted. */
export async function repointReferencesInTx(tx: Tx, input: { noteId: string; map: ReadonlyMap<string, string>; actor: ReferenceActor }): Promise<void> {
  if (input.map.size === 0) return;
  const refs = await tx
    .select({ id: noteReferences.id, itemId: spaceItems.id, kind: spaceItems.kind })
    .from(noteReferences)
    .innerJoin(spaceItems, eq(spaceItems.id, noteReferences.targetItemId))
    .where(eq(noteReferences.noteId, input.noteId))
    .orderBy(asc(noteReferences.addedAt), asc(noteReferences.id));
  const taken = new Set(refs.map(r => r.itemId));
  const dropped: typeof refs = [];
  const moved: Array<{ id: string; to: string; kind: string }> = [];
  for (const r of refs) {
    const to = input.map.get(r.itemId);
    if (to === undefined) continue;
    if (taken.has(to)) dropped.push(r);
    else {
      taken.add(to);
      moved.push({ id: r.id, to, kind: r.kind });
    }
  }
  if (dropped.length > 0) await tx.delete(noteReferences).where(inArray(noteReferences.id, dropped.map(r => r.id)));
  if (moved.length > 0) {
    await tx.execute(sql`
      update note_references r set target_item_id = m.to_id
      from unnest(${sql.param(moved.map(m => m.id))}::uuid[], ${sql.param(moved.map(m => m.to))}::uuid[]) as m(id, to_id)
      where r.id = m.id`);
  }
  const eventKind = (kind: string) => (kind === "link" ? "link" : "file") as "link" | "file";
  await recordReferenceEventsInTx(tx, input.noteId, [
    ...dropped.map((r): ReferenceEventRow => ({ actor: input.actor, action: "remove", referenceId: null, targetKind: eventKind(r.kind), targetId: r.itemId })),
    ...moved.map((m): ReferenceEventRow => ({ actor: input.actor, action: "add", referenceId: m.id, targetKind: eventKind(m.kind), targetId: m.to })),
  ]);
}

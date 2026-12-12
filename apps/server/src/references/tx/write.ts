/**
 * Lock order for every reference write, which the upload and revert paths share: (1) the group row FOR KEY SHARE when the note is a
 * group note (a new `space_items` row's foreign key takes the same lock, and group deletion takes the group FOR UPDATE and then its
 * notes, so taking the note first would run the opposite way round); (2) the note row FOR NO KEY UPDATE, which queues writers of the
 * same note so the reference limit is counted exactly and conflicts with the FOR UPDATE that trashing takes; (3) the space advisory
 * lock, taken by link adds and by uploads (quota). Content saves also take FOR NO KEY UPDATE on the note row and so queue with these writes;
 * attachment uploads take KEY SHARE, which doesn't conflict. Adding a reference holds the source note NO KEY UPDATE and the insert's foreign key then takes KEY SHARE on each target note;
 * folder delete (the only caller that trashes several notes at once) locks notes FOR UPDATE in ascending id, so when the target id is lower the two can deadlock (40P01 →
 * 409 `server_busy`, the same as the note-links writer).
 * `*InTx` bodies here take only `tx`, plain data and the test hook (see test/unit/tx-nested-pool-borrow-structure.test.ts).
 */
import { and, eq, isNull } from "drizzle-orm";
import {
  MAX_NOTE_REFERENCES,
  type ReferenceEventSource,
  type ReferenceKind,
} from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { groups, noteReferences, notes, spaceItems } from "../../db/schema.js";
import type { GroupTestHook } from "../../groups/test-hook.js";
import { TxAbort } from "../../http/tx-abort.js";
import { accessQuery, noteAccessFromRow } from "../../notes/service.js";
import { findOrCreateSpaceLinkInTx, findSpaceLinkInTx } from "../../space-items/tx/links.js";
import { spaceLockKey, spaceOfNote, type StorageSpace } from "../../storage/space.js";
import { lockSpaceInTx } from "../../storage/tx/quota.js";
import { isLibraryMember } from "../access.js";
import {
  REFERENCE_EDIT_FORBIDDEN_MESSAGE,
  REFERENCE_LIMIT_MESSAGE,
  REFERENCE_NOT_FOUND_MESSAGE,
  REFERENCE_NOTE_NOT_FOUND_MESSAGE,
  REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE,
  REFERENCE_TARGET_NOTE_NOT_FOUND_MESSAGE,
} from "../messages.js";
import { recordReferenceEventsInTx, type ReferenceEventRow } from "./events.js";

export type ReferenceActor = { userId: string; tokenId: string | null; agentLabel: string | null; source: ReferenceEventSource };
export type ReferenceTargetInput = { kind: "note"; noteId: string } | { kind: "item"; itemId: string };

export interface AddReferencesResult {
  added: Array<{ referenceId: string; target: ReferenceTargetInput; kind: ReferenceKind }>;
  alreadyPresent: Array<{ referenceId: string; target: ReferenceTargetInput; kind: ReferenceKind }>;
}
export interface AddLinkReferenceResult { itemId: string; referenceId: string; created: boolean; alreadyReferenced: boolean }

const notFound = () => new TxAbort(404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);

/** Ids that differ only in case are one target; the first spelling's position wins. */
export function dedupeReferenceTargets(targets: readonly ReferenceTargetInput[]): ReferenceTargetInput[] {
  const seen = new Set<string>();
  const out: ReferenceTargetInput[] = [];
  for (const t of targets) {
    const key = t.kind === "note" ? `note:${t.noteId.toLowerCase()}` : `item:${t.itemId.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t.kind === "note" ? { kind: "note", noteId: t.noteId.toLowerCase() } : { kind: "item", itemId: t.itemId.toLowerCase() });
  }
  return out;
}

/** Steps 1-2 of the lock order. `noteId` must already pass `UUID_RE` and be lowercased. */
export async function lockNoteForReferencesInTx(tx: Tx, noteId: string, userId: string): Promise<{ space: StorageSpace }> {
  const [peek] = await tx.select({ groupId: notes.groupId }).from(notes).where(and(eq(notes.id, noteId), isNull(notes.deletedAt)));
  if (!peek) throw notFound();
  if (peek.groupId !== null) {
    const [group] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, peek.groupId)).for("key share");
    if (!group) throw notFound();
  }
  // Re-evaluated after a wait: a note trashed or moved to another space meanwhile no longer matches and turns into a 404.
  const [row] = await tx
    .select({ ownerId: notes.ownerId, groupId: notes.groupId })
    .from(notes)
    .where(and(eq(notes.id, noteId), isNull(notes.deletedAt), peek.groupId === null ? isNull(notes.groupId) : eq(notes.groupId, peek.groupId)))
    .for("no key update");
  if (!row) throw notFound();
  const access = noteAccessFromRow((await accessQuery(tx, userId, noteId))[0], userId);
  if (access.role === "none") throw notFound();
  if (access.role === "viewer") throw new TxAbort(403, "forbidden", REFERENCE_EDIT_FORBIDDEN_MESSAGE);
  return { space: spaceOfNote(row) };
}

type ExistingRef = { id: string; targetNoteId: string | null; targetItemId: string | null };

async function loadReferences(tx: Tx, noteId: string): Promise<ExistingRef[]> {
  return tx
    .select({ id: noteReferences.id, targetNoteId: noteReferences.targetNoteId, targetItemId: noteReferences.targetItemId })
    .from(noteReferences)
    .where(eq(noteReferences.noteId, noteId));
}

type ResolvedTarget = { input: ReferenceTargetInput; id: string; eventKind: ReferenceKind };

/** `targets` must already be de-duplicated and lower-cased (`dedupeReferenceTargets`): two equal targets in one insert would end in 23505. */
export async function addReferencesInTx(
  tx: Tx,
  input: { noteId: string; actor: ReferenceActor; targets: ReferenceTargetInput[]; lockTimeoutMs: number },
): Promise<AddReferencesResult> {
  const { space } = await lockNoteForReferencesInTx(tx, input.noteId, input.actor.userId);
  const spaceKey = spaceLockKey(space);
  const existing = await loadReferences(tx, input.noteId);
  const existingByNote = new Map(existing.flatMap(r => (r.targetNoteId === null ? [] : [[r.targetNoteId, r.id] as const])));
  const existingByItem = new Map(existing.flatMap(r => (r.targetItemId === null ? [] : [[r.targetItemId, r.id] as const])));

  let member: boolean | undefined;
  const alreadyPresent: AddReferencesResult["alreadyPresent"] = [];
  const fresh: ResolvedTarget[] = [];
  for (const target of input.targets) {
    let resolved: ResolvedTarget;
    if (target.kind === "note") {
      const noteId = target.noteId;
      const [t] = noteId === input.noteId
        ? []
        : await tx.select({ ownerId: notes.ownerId, groupId: notes.groupId }).from(notes).where(and(eq(notes.id, noteId), isNull(notes.deletedAt)));
      if (!t || spaceLockKey(spaceOfNote(t)) !== spaceKey) throw new TxAbort(404, "not_found", REFERENCE_TARGET_NOTE_NOT_FOUND_MESSAGE);
      const access = noteAccessFromRow((await accessQuery(tx, input.actor.userId, noteId))[0], input.actor.userId);
      if (access.role === "none") throw new TxAbort(404, "not_found", REFERENCE_TARGET_NOTE_NOT_FOUND_MESSAGE);
      resolved = { input: target, id: noteId, eventKind: "note" };
    } else {
      const [item] = await tx
        .select({ ownerId: spaceItems.ownerId, groupId: spaceItems.groupId, kind: spaceItems.kind })
        .from(spaceItems)
        .where(eq(spaceItems.id, target.itemId));
      if (!item || spaceLockKey(spaceOfNote(item)) !== spaceKey) throw new TxAbort(404, "not_found", REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE);
      member ??= await isLibraryMember(tx, input.actor.userId, space);
      if (!member) throw new TxAbort(404, "not_found", REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE);
      resolved = { input: target, id: target.itemId, eventKind: item.kind === "file" ? "file" : "link" };
    }
    const present = target.kind === "note" ? existingByNote.get(resolved.id) : existingByItem.get(resolved.id);
    if (present !== undefined) alreadyPresent.push({ referenceId: present, target, kind: resolved.eventKind });
    else fresh.push(resolved);
  }
  if (fresh.length === 0) return { added: [], alreadyPresent };
  if (existing.length + fresh.length > MAX_NOTE_REFERENCES) throw new TxAbort(409, "reference_limit_reached", REFERENCE_LIMIT_MESSAGE);

  const rows = await tx
    .insert(noteReferences)
    .values(fresh.map(f => ({
      noteId: input.noteId,
      addedBy: input.actor.userId,
      ...(f.input.kind === "note" ? { targetNoteId: f.id } : { targetItemId: f.id }),
    })))
    .returning({ id: noteReferences.id, targetNoteId: noteReferences.targetNoteId, targetItemId: noteReferences.targetItemId });
  const idByTarget = new Map(rows.map(r => [r.targetNoteId ?? r.targetItemId!, r.id]));
  const added = fresh.map(f => ({ referenceId: idByTarget.get(f.id)!, target: f.input, kind: f.eventKind }));
  await recordReferenceEventsInTx(
    tx,
    input.noteId,
    fresh.map((f, i): ReferenceEventRow => ({ actor: input.actor, action: "add", referenceId: added[i]!.referenceId, targetKind: f.eventKind, targetId: f.id })),
  );
  return { added, alreadyPresent };
}

export async function removeReferenceInTx(tx: Tx, input: { noteId: string; referenceId: string; actor: ReferenceActor }): Promise<void> {
  await lockNoteForReferencesInTx(tx, input.noteId, input.actor.userId);
  const [ref] = await tx
    .select({ targetNoteId: noteReferences.targetNoteId, targetItemId: noteReferences.targetItemId, itemKind: spaceItems.kind })
    .from(noteReferences)
    .leftJoin(spaceItems, eq(spaceItems.id, noteReferences.targetItemId))
    .where(and(eq(noteReferences.id, input.referenceId), eq(noteReferences.noteId, input.noteId)));
  if (!ref) throw new TxAbort(404, "not_found", REFERENCE_NOT_FOUND_MESSAGE);
  await tx.delete(noteReferences).where(eq(noteReferences.id, input.referenceId));
  const targetKind: ReferenceKind = ref.targetNoteId !== null ? "note" : ref.itemKind === "file" ? "file" : "link";
  await recordReferenceEventsInTx(tx, input.noteId, [
    { actor: input.actor, action: "remove", referenceId: null, targetKind, targetId: (ref.targetNoteId ?? ref.targetItemId)! },
  ]);
}

/** `url` and `title` must already be through `normalizeLinkUrl` / `normalizeLinkTitle`. */
export async function addLinkReferenceInTx(
  tx: Tx,
  input: { noteId: string; url: string; title: string | null; actor: ReferenceActor; lockTimeoutMs: number },
  hook?: GroupTestHook,
): Promise<AddLinkReferenceResult> {
  const { space } = await lockNoteForReferencesInTx(tx, input.noteId, input.actor.userId);
  await lockSpaceInTx(tx, space, {
    lockTimeoutMs: input.lockTimeoutMs,
    hook,
    hookCtx: { noteId: input.noteId, ...(space.kind === "group" ? { groupId: space.id } : {}) },
  });
  const existing = await loadReferences(tx, input.noteId);
  const found = await findSpaceLinkInTx(tx, space, input.url);
  if (found) {
    const already = existing.find(r => r.targetItemId === found.id);
    if (already) return { itemId: found.id, referenceId: already.id, created: false, alreadyReferenced: true };
  }
  if (existing.length >= MAX_NOTE_REFERENCES) throw new TxAbort(409, "reference_limit_reached", REFERENCE_LIMIT_MESSAGE);
  const link = found
    ? { itemId: found.id, created: false }
    : await findOrCreateSpaceLinkInTx(tx, { space, url: input.url, title: input.title, createdBy: input.actor.userId });
  const [ref] = await tx
    .insert(noteReferences)
    .values({ noteId: input.noteId, targetItemId: link.itemId, addedBy: input.actor.userId })
    .returning({ id: noteReferences.id });
  await recordReferenceEventsInTx(tx, input.noteId, [
    { actor: input.actor, action: "add_link", referenceId: ref!.id, targetKind: "link", targetId: link.itemId },
  ]);
  return { itemId: link.itemId, referenceId: ref!.id, created: link.created, alreadyReferenced: false };
}

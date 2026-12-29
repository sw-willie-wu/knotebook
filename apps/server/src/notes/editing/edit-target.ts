import type * as Y from "yjs";
import { topLevelBlocks, type EditOp } from "@knotebook/shared";
import type { EditTarget } from "../../ai/edits/types.js";
import { isLoneEmptyParagraph } from "../../transfer/decide.js";
import { topLevelFingerprints } from "./fingerprint.js";
import { containerItems, type MergeGuard } from "./live-watch.js";

/** A result of its own: only a write with a `target` can end this way, so the callers that name a section needn't handle it. */
export type TargetChanged = { ok: false; code: "target_changed"; detail?: undefined; knowledge?: undefined };

/** Both sides null: the note was empty, so the insert replaces what it has. */
const intoEmptyNote = (target: EditTarget): boolean => target.kind === "insert" && target.prevId === null && target.nextId === null;

export function opForTarget(target: EditTarget): EditOp {
  if (target.kind === "rewrite") return "replace_section";
  if (target.kind === "delete") return "delete_section";
  return intoEmptyNote(target) ? "replace_all" : "insert_after";
}

/** `blockIds`: the blocks to rewrite or delete, or the one to insert after (none: the start of the note). Reads only the Yjs structure, so it also runs where no editor can be mounted. */
export function checkTarget(
  fragment: Y.XmlFragment,
  target: EditTarget,
  // Of this same `fragment`: whoever checks several places computes them once, since each time is a pass over the whole note.
  known?: ReturnType<typeof topLevelFingerprints>,
): { ok: true; blockIds: string[] } | { ok: false } {
  if (intoEmptyNote(target)) return topLevelBlocks(fragment).length === 0 || isLoneEmptyParagraph(fragment) ? { ok: true, blockIds: [] } : { ok: false };
  const { ids, fps } = known ?? topLevelFingerprints(fragment);
  if (target.kind === "insert") {
    const { prevId, nextId } = target;
    const next = prevId === null ? 0 : ids.indexOf(prevId) + 1;
    // A missing `prevId` also gives 0.
    if (prevId !== null && next === 0) return { ok: false };
    return (ids[next] ?? null) === nextId ? { ok: true, blockIds: prevId === null ? [] : [prevId] } : { ok: false };
  }
  const start = target.ids.length === 0 ? -1 : ids.indexOf(target.ids[0]!);
  if (start === -1 || !target.ids.every((id, i) => ids[start + i] === id && fps[start + i] === target.fps[i])) return { ok: false };
  // The write finds blocks by id and takes the first match, which with a repeated id may not be the one checked here.
  const wanted = new Set(target.ids);
  if (ids.filter(id => wanted.has(id)).length !== target.ids.length) return { ok: false };
  return { ok: true, blockIds: target.ids };
}

export function guardForTarget(fragment: Y.XmlFragment, target: EditTarget): MergeGuard {
  if (intoEmptyNote(target)) return { kind: "any" };
  if (target.kind === "insert") return { kind: "blocks", items: [], anchors: containerItems(fragment, [target.prevId, target.nextId].filter(id => id !== null)) };
  return { kind: "blocks", items: containerItems(fragment, target.ids), anchors: [] };
}

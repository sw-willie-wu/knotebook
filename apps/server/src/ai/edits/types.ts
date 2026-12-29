import type { PartialBlock } from "@blocknote/core";
import type { ChatEditReason } from "@knotebook/shared";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple; repo convention
export type AnyPartialBlock = PartialBlock<any, any, any>;

/**
 * The place of one change among a note's top-level blocks, found again by id and fingerprint. An insert sits between two blocks that must
 * still be adjacent (null: that end of the note; both null: the note was empty).
 */
export type EditTarget =
  | { kind: "rewrite" | "delete"; ids: string[]; fps: string[] }
  | { kind: "insert"; prevId: string | null; nextId: string | null };

export interface PlannedEdit { target: EditTarget; blocks: AnyPartialBlock[]; leftOut: number }

/**
 * One note's changes as they are stored with an answer. `id`s are chosen by the caller, which needs them before the commit to hold the
 * ones it is about to write. `leftOut` is the plan's total, so it can exceed the sum over `places`.
 */
export interface NoteSuggestions {
  noteId: string;
  places: Array<PlannedEdit & { id: string }>;
  leftOut: number;
  automatic: boolean;
  reason: ChatEditReason | null;
}

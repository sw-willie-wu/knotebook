import type { PartialBlock } from "@blocknote/core";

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

/** What an answer changes in one note. `leftOut` also counts outside media whose place isn't in `edits` because nothing else was left of it. */
export interface PlannedNoteEdits { noteId: string; edits: PlannedEdit[]; leftOut: number }

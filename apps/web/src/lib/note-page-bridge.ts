import { createContext, useContext, useLayoutEffect, useMemo, useState } from "react";
import { NO_BLOCK_ANCHOR, type BlockAnchorApi } from "@/hooks/block-anchor-context";
import type { NotePageControls, SplitSide } from "@/lib/note-page-controls";

/**
 * The sidebar lives outside the note views but needs each open note's controls and block-anchor API, so every view
 * registers them with the outer layer. In-view descendants read the in-view providers directly to avoid render delay.
 */
export interface NotePageEntry {
  /** Null while the view resolves its note; the anchor API is registered all the same. */
  controls: NotePageControls | null;
  anchors: BlockAnchorApi;
}

export interface NotePageBridge {
  /** The returned clean-up removes this entry only: a newer registration for the same side is left alone. */
  register: (side: SplitSide, entry: NotePageEntry) => () => void;
}

export interface OpenNotePage extends NotePageControls {
  anchors: BlockAnchorApi;
}

export interface NotePageRegistry {
  bridge: NotePageBridge;
  pages: readonly OpenNotePage[];
  firstAnchors: BlockAnchorApi;
}

const SIDES: readonly SplitSide[] = ["first", "second"];
const NO_OPEN_PAGES: readonly OpenNotePage[] = [];

export const NotePageBridgeContext = createContext<NotePageBridge | null>(null);
export const OpenNotePagesContext = createContext<readonly OpenNotePage[]>(NO_OPEN_PAGES);

export function useNotePageRegistry(): NotePageRegistry {
  const [entries, setEntries] = useState<Partial<Record<SplitSide, NotePageEntry>>>({});
  const bridge = useMemo<NotePageBridge>(
    () => ({
      register: (side, entry) => {
        setEntries((previous) => (previous[side] === entry ? previous : { ...previous, [side]: entry }));
        return () =>
          setEntries((previous) => {
            if (previous[side] !== entry) return previous;
            const { [side]: _removed, ...rest } = previous;
            return rest;
          });
      },
    }),
    [],
  );
  const pages = useMemo(
    () =>
      SIDES.flatMap((side) => {
        const entry = entries[side];
        return entry?.controls ? [{ ...entry.controls, anchors: entry.anchors }] : [];
      }),
    [entries],
  );
  return { bridge, pages, firstAnchors: entries.first?.anchors ?? NO_BLOCK_ANCHOR };
}

/** `controls.side`, when set, equals `side`. */
export function useRegisterNotePage(side: SplitSide, controls: NotePageControls | null, anchors: BlockAnchorApi): void {
  const bridge = useContext(NotePageBridgeContext);
  useLayoutEffect(() => {
    if (bridge === null) return;
    return bridge.register(side, { controls, anchors });
  }, [bridge, side, controls, anchors]);
}

/** First before second; only views whose note is resolved. */
export function useOpenNotePages(): readonly OpenNotePage[] {
  return useContext(OpenNotePagesContext);
}

export function findOpenNotePage(pages: readonly OpenNotePage[], noteId: string): OpenNotePage | undefined {
  const id = noteId.toLowerCase();
  return pages.find((page) => page.noteId.toLowerCase() === id);
}

/**
 * For a deletion that took the notes of `leaving` (each `leavingRef` already set): when that is every open page, go home
 * once, so the caller's single toast stays the only one; otherwise each page leaves on its own.
 */
export function leaveOpenPages(open: readonly OpenNotePage[], leaving: readonly OpenNotePage[], goHome: () => void): void {
  if (leaving.length === 0) return;
  if (open.every((page) => leaving.some((gone) => gone.side === page.side))) {
    goHome();
    return;
  }
  for (const page of leaving) page.leave();
}

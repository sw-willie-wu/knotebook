import { useSyncExternalStore } from "react";
import { trackPosition, type BlockNoteEditor } from "@blocknote/core";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's three generic parameters (repo convention)
type AnyEditor = BlockNoteEditor<any, any, any>;

export interface CellImageAnchor {
  left: number;
  top: number;
  bottom: number;
}

export type CellImagePanelState =
  | { open: false }
  | { open: true; editor: AnyEditor; position: () => number; anchor: CellImageAnchor };

const CLOSED: CellImagePanelState = { open: false };
let state: CellImagePanelState = CLOSED;
const listeners = new Set<() => void>();

function set(next: CellImagePanelState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function caretAnchor(editor: AnyEditor, pos: number): CellImageAnchor {
  try {
    const { left, top, bottom } = editor.prosemirrorView!.coordsAtPos(pos);
    return { left, top, bottom };
  } catch {
    const rect = editor.domElement?.getBoundingClientRect();
    return { left: rect?.left ?? 0, top: rect?.top ?? 0, bottom: rect?.top ?? 0 };
  }
}

// Tracked rather than read at pick time: choosing a file can take a while, and other people keep editing the table meanwhile.
export function openCellImagePanel(editor: AnyEditor): void {
  const from = editor.prosemirrorState.selection.from;
  set({ open: true, editor, position: trackPosition(editor, from), anchor: caretAnchor(editor, from) });
}

export function closeCellImagePanel(): void {
  if (state.open) set(CLOSED);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const cellImagePanelState = (): CellImagePanelState => state;

export function useCellImagePanel(): CellImagePanelState {
  return useSyncExternalStore(subscribe, cellImagePanelState, () => CLOSED);
}

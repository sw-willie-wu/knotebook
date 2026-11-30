import { removeAndInsertBlocks, type BlockNoteEditor, type ComputeDropPositionContext } from "@blocknote/core";
import { INLINE_IMAGE_DEFAULT_WIDTH, INLINE_IMAGE_TYPE, clampSizePx, isSafeMediaUrl } from "@knotebook/shared";
import type { EditorView } from "prosemirror-view";
import type { DraggedBlocks } from "@/collab/columns/drag-geometry";
import { draggedBlocksOf } from "@/collab/columns/drag-source";
import { collapseNodeSelection, computeDropPosition, isBlockMove } from "@/collab/columns/edge-drop";
import { isGutterMovedDrop } from "@/collab/columns/paste-rule";
import { textSelectionNear } from "@/collab/columns/edge-drop-insert";
import { findNodeById, type PMNodeLike } from "@/collab/columns/position";
import { asUndoStep } from "@/collab/columns/undo-step";
import { collabUndoManager } from "@/collab/undo";
import { isInTableParagraph } from "./insert";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's three generic parameters (repo convention)
type AnyEditor = BlockNoteEditor<any, any, any>;
type PMNode = EditorView["state"]["doc"];
type Transaction = EditorView["state"]["tr"];

const BLOCK_CONTAINER = "blockContainer";

const findBlock = (doc: PMNode, id: string): { node: PMNode; pos: number } | null =>
  findNodeById(doc as unknown as PMNodeLike, id, BLOCK_CONTAINER) as { node: PMNode; pos: number } | null;

// The raw mouse position, not PM's `dropPoint`: for a block slice `dropPoint` always climbs out of the table.
export function cellImageDropTarget(
  view: EditorView,
  event: DragEvent,
  dragged: DraggedBlocks | null,
  editor: AnyEditor | null,
): { pos: number; image: PMNode; blockId: string } | null {
  if (!editor || isGutterMovedDrop(event) || !isBlockMove(editor, view, event, dragged) || dragged.ids.length !== 1) return null;
  const blockId = dragged.ids[0]!;
  const hit = findBlock(view.state.doc, blockId);
  const image = hit?.node.firstChild;
  // A second child is the nested blockGroup.
  if (!hit || hit.node.childCount !== 1 || image?.type.name !== "image") return null;
  const url = image.attrs.url;
  // A cell image whose address fails this can't be written back over the API, while an image block with it can.
  if (typeof url !== "string" || url === "" || !isSafeMediaUrl(url, document.baseURI) || image.attrs.showPreview === false) return null;
  let pos: number | undefined;
  try {
    pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
  } catch {
    return null;
  }
  if (pos === undefined || !isInTableParagraph(view.state.doc.resolve(pos))) return null;
  return { pos, image, blockId };
}

function loadedNaturalWidth(view: EditorView, blockPos: number): number | null {
  const dom = view.nodeDOM(blockPos);
  const img = dom instanceof HTMLElement ? dom.querySelector("img") : null;
  return img && img.complete && img.naturalWidth > 0 ? img.naturalWidth : null;
}

function removeImageBlock(tr: Transaction, blockId: string): void {
  removeAndInsertBlocks(tr, [blockId], [], { fixColumns: false });
  tr.setMeta("preventAutolink", true);
}

// Same two-transaction shape as the column moves in `edge-drop.ts`, for the same y-prosemirror reason.
export function cellImageDrop(editor: AnyEditor | null, view: EditorView, event: DragEvent): boolean {
  const target = cellImageDropTarget(view, event, draggedBlocksOf(view), editor);
  if (!editor || !target) return false;
  const block = findBlock(view.state.doc, target.blockId);
  if (!block) return false;
  const natural = loadedNaturalWidth(view, block.pos) ?? INLINE_IMAGE_DEFAULT_WIDTH;
  const width = clampSizePx(Math.min(INLINE_IMAGE_DEFAULT_WIDTH, natural)) ?? INLINE_IMAGE_DEFAULT_WIDTH;
  const name = typeof target.image.attrs.name === "string" ? target.image.attrs.name : "";
  const attrs = { url: target.image.attrs.url as string, name, width, uploadKey: "" };

  const predicted = view.state.tr;
  removeImageBlock(predicted, target.blockId);
  if (!isInTableParagraph(predicted.doc.resolve(predicted.mapping.map(target.pos)))) return false;
  // Only after validation: once the selection changes, a `return false` would let PM's default drop `deleteSelection()` the wrong thing.
  collapseNodeSelection(view);
  asUndoStep(editor, () => {
    let at = target.pos;
    editor.transact((tr) => {
      removeImageBlock(tr, target.blockId);
      at = tr.mapping.map(target.pos);
    });
    editor.transact((tr) => {
      if (!isInTableParagraph(tr.doc.resolve(at))) throw new Error("cell-image drop: target cell vanished after pre-validation");
      const node = tr.doc.type.schema.nodes[INLINE_IMAGE_TYPE]!.create(attrs);
      tr.insert(at, node);
      const caret = textSelectionNear(tr.selection, tr.doc.resolve(at + node.nodeSize));
      if (caret) tr.setSelection(caret);
      tr.setMeta("preventAutolink", true);
    });
  });
  view.focus();
  return true;
}

// A dragged cell image is moved by ProseMirror's own drop, and an edit made within Yjs's capture window after it would join the same undo step.
// Always false: the drop itself still falls through to ProseMirror; the boundary is set once ProseMirror has dispatched it.
export function separateCellImageDropUndo(editor: AnyEditor | null, view: EditorView): false {
  const content = view.dragging?.slice.content;
  if (!editor || content?.childCount !== 1 || content.firstChild?.type.name !== INLINE_IMAGE_TYPE) return false;
  const manager = collabUndoManager(editor);
  queueMicrotask(() => manager?.stopCapturing());
  return false;
}

export function computeCellAwareDropPosition(ctx: ComputeDropPositionContext): ReturnType<typeof computeDropPosition> {
  const view = ctx.view as unknown as EditorView;
  const target = cellImageDropTarget(view, ctx.event, draggedBlocksOf(view), ctx.editor as AnyEditor);
  if (target) return { pos: target.pos, orientation: "inline" };
  return computeDropPosition(ctx);
}

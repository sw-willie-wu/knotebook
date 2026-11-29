import type { BlockNoteEditor } from "@blocknote/core";
import { isNodeSelection } from "@tiptap/core";
import { INLINE_IMAGE_DEFAULT_WIDTH, INLINE_IMAGE_TYPE, type InlineImageAttrs } from "@knotebook/shared";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's three generic parameters (repo convention)
type AnyEditor = BlockNoteEditor<any, any, any>;
type PMSelection = AnyEditor["prosemirrorState"]["selection"];

// apps/web can't get prosemirror-state values, so the base Selection class is found from the current selection's prototype chain.
function selectionClass(sel: PMSelection): { fromJSON(doc: unknown, json: unknown): PMSelection } {
  let ctor = sel.constructor as unknown as object;
  for (let parent = Object.getPrototypeOf(ctor); parent && parent !== Function.prototype; parent = Object.getPrototypeOf(ctor)) ctor = parent;
  return ctor as { fromJSON(doc: unknown, json: unknown): PMSelection };
}

export function isInTableParagraph($pos: { parent: { type: { name: string } } }): boolean {
  return $pos.parent.type.name === "tableParagraph";
}

export function isCellImageSelection({ selection }: { selection: PMSelection }): boolean {
  return isNodeSelection(selection) && selection.node.type.name === INLINE_IMAGE_TYPE;
}

/**
 * `at === null` replaces the current selection. Returns false, leaving the document alone, when the target isn't inside one table cell's
 * paragraph. Callers wrap it in `asUndoStep`.
 */
export function insertInlineImages(editor: AnyEditor, at: number | null, items: ReadonlyArray<Partial<InlineImageAttrs>>): boolean {
  if (items.length === 0) return false;
  const state = editor.prosemirrorState;
  if (at === null) {
    const { $from, $to } = state.selection;
    // A selection reaching another cell would be deleted across cell boundaries.
    if (!isInTableParagraph($from) || !$from.sameParent($to)) return false;
  } else if (at < 0 || at > state.doc.content.size || !isInTableParagraph(state.doc.resolve(at))) {
    return false;
  }
  editor.transact((tr) => {
    let pos = at ?? tr.selection.from;
    if (at === null) {
      tr.deleteSelection();
      pos = tr.selection.from;
    }
    const type = tr.doc.type.schema.nodes[INLINE_IMAGE_TYPE]!;
    for (const item of items) {
      const image = type.create({ url: "", name: "", width: INLINE_IMAGE_DEFAULT_WIDTH, uploadKey: "", ...item });
      tr.insert(pos, image);
      pos += image.nodeSize;
    }
    tr.setSelection(selectionClass(tr.selection).fromJSON(tr.doc, { type: "text", anchor: pos, head: pos }));
  });
  return true;
}

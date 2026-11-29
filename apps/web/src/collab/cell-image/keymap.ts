import { Extension, type Editor } from "@tiptap/core";
import { INLINE_IMAGE_TYPE } from "@knotebook/shared";
import { isInTableParagraph } from "./insert";

// Core and PM leave a caret-adjacent atom to the browser's native delete, which differs between engines.
function deleteAdjacentImage(tiptap: Editor, dir: -1 | 1): boolean {
  const { selection } = tiptap.state;
  if (!selection.empty) return false;
  const { $from } = selection;
  if (!isInTableParagraph($from)) return false;
  const neighbour = dir < 0 ? $from.nodeBefore : $from.nodeAfter;
  if (neighbour?.type.name !== INLINE_IMAGE_TYPE) return false;
  const pos = $from.pos;
  tiptap.view.dispatch(tiptap.state.tr.delete(dir < 0 ? pos - 1 : pos, dir < 0 ? pos : pos + 1));
  return true;
}

export function createCellImageKeymapExtension(): Extension {
  return Extension.create({
    name: "knotebookCellImageKeymap",
    // Must run before core's Backspace/Delete chain (50); return false to hand back.
    priority: 1000,
    addKeyboardShortcuts() {
      return {
        Backspace: ({ editor }) => deleteAdjacentImage(editor, -1),
        Delete: ({ editor }) => deleteAdjacentImage(editor, 1),
      };
    },
  });
}

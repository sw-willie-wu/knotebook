import { Extension, isNodeSelection } from "@tiptap/core";
import type { EditorRef } from "@/components/wikilink/menu";
import { asUndoStep } from "./columns/undo-step";

/**
 * Enter with a whole block selected (a blockContainer NodeSelection, left by Ctrl+click, a ⋮⋮ drag start or the selection restored
 * after undo/redo) adds an empty paragraph right after that block. Core's own Enter for node selections inserts at `$to.after()`,
 * which for a block is after its parent: inside a column that makes a new column, at the top level it throws.
 * Content node selections (an image and the like) are left to core, where `$to.after()` is after the block.
 */
export function createNodeSelectionEnterExtension(opts: { editorRef: EditorRef }): Extension {
  return Extension.create({
    name: "knotebookNodeSelectionEnter",
    // Before core's node-selection keyboard plugin.
    priority: 1000,
    addKeyboardShortcuts() {
      return {
        Enter: ({ editor: tiptap }) => {
          const editor = opts.editorRef.current;
          if (!editor || !editor.isEditable || tiptap.view.composing) return false;
          const { selection } = tiptap.state;
          if (!isNodeSelection(selection) || selection.node.type.name !== "blockContainer") return false;
          const id = selection.node.attrs.id as string;
          asUndoStep(editor, () =>
            editor.transact(() => {
              const [inserted] = editor.insertBlocks([{ type: "paragraph" }], id, "after");
              editor.setTextCursorPosition(inserted.id, "start");
            }),
          );
          return true;
        },
      };
    },
  });
}

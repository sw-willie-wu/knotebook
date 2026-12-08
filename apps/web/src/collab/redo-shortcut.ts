import { Extension } from "@tiptap/core";
import type { EditorRef } from "@/components/wikilink/menu";

/**
 * Takes Ctrl/Cmd+Shift+Z before BlockNote's binding. That binding returns false when the redo stack is empty, and prosemirror-keymap
 * then retries a Shift-held letter without Shift, which is the undo binding.
 */
export function createRedoShortcutExtension(opts: { editorRef: EditorRef }): Extension {
  return Extension.create({
    name: "knotebookRedoShortcut",
    // Above BlockNote's own shortcuts (50).
    priority: 100,
    addKeyboardShortcuts() {
      return {
        "Shift-Mod-z": () => {
          opts.editorRef.current?.redo();
          return true;
        },
      };
    },
  });
}

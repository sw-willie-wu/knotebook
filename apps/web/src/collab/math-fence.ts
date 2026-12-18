import { Extension } from "@tiptap/core";
import { MATH_LANGUAGE } from "@knotebook/shared";
import { requestMathEdit } from "@/components/math/auto-edit";
import { convertTypedFence, swapForLeafBlock, type TypedFence } from "./mermaid-fence";
import { createPmPlugin } from "./pm-plugin";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- EditorState/Transaction types can't be imported: prosemirror-state isn't an apps/web dependency
type Any = any;

const MATH_FENCE: TypedFence = { language: MATH_LANGUAGE, nodeName: MATH_LANGUAGE, requestEdit: requestMathEdit };

/**
 * `$$` alone on an empty line, then Enter or a space, opens an empty formula block. BlockNote has no input rule for it, so this is a key / text-input
 * handler instead of an `appendTransaction`: it only runs for the local user's own keystroke, never for a remote update, and it makes the one transaction
 * that swaps the paragraph, so the swap and the keystroke that triggered it are one change. How undo groups it with the typing before it is up to the editor's undo manager: typing `$$` and pressing Enter in quick succession is normally undone as one step.
 * Only a plain `paragraph` whose whole text is `$$` with the caret at its end counts (a selection does not): headings, list items, table cells, code blocks and `a $$` never match.
 */
function convertTypedDollars(view: Any): boolean {
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) return false;
  const { $head } = selection;
  if ($head.parent.type.name !== "paragraph" || $head.parent.textContent !== "$$" || $head.parentOffset !== 2) return false;
  const id = $head.node($head.depth - 1).attrs.id;
  if (typeof id !== "string") return false;
  const tr = state.tr;
  swapForLeafBlock(tr, state, $head, MATH_LANGUAGE);
  MATH_FENCE.requestEdit(id);
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function createMathFenceExtension(): Extension {
  return Extension.create({
    name: "knotebookMathFence",
    addProseMirrorPlugins() {
      return [
        createPmPlugin({
          appendTransaction: (trs, oldState, newState) => convertTypedFence(MATH_FENCE, trs, oldState, newState),
          props: {
            handleKeyDown: (view: Any, event: KeyboardEvent) => event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && convertTypedDollars(view),
            handleTextInput: (view: Any, from: number, to: number, text: string) => text === " " && from === to && convertTypedDollars(view),
          },
        }) as never,
      ];
    },
  });
}

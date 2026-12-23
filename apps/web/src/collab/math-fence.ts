import { Extension } from "@tiptap/core";
import { MATH_LANGUAGE, displayMathSource } from "@knotebook/shared";
import { requestMathEdit } from "@/components/math/auto-edit";
import { convertTypedFence, swapForLeafBlock, type TypedFence } from "./mermaid-fence";
import { collabUndoManagerOfState } from "./undo";
import { createPmPlugin } from "./pm-plugin";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- EditorState/Transaction types can't be imported: prosemirror-state isn't an apps/web dependency
type Any = any;

const MATH_FENCE: TypedFence = { language: MATH_LANGUAGE, nodeName: MATH_LANGUAGE, requestEdit: requestMathEdit };

/**
 * `$$` alone on an empty line, then Enter or a space, opens an empty formula block; a whole formula on one line (`$$x^2$$`), then Enter, becomes that
 * formula, drawn, since there is nothing left to type (#689). A space never finishes a whole formula: spaces are normal in one still being typed.
 * The whole-formula test is the paste's (`displayMathSource` on one unformatted run, see `paragraphDisplayMath` in `mermaid-paste.ts`), so typing and
 * pasting the same line agree; a formatted run means an input rule already ate characters (underscores became italic), and converting would lose them.
 * BlockNote has no input rule for either, so this is a key / text-input handler instead of an `appendTransaction`: it only runs for the local user's own
 * keystroke, never for a remote update, and it makes the one transaction that swaps the paragraph, so the swap and the keystroke that triggered it are one change.
 * In a collaborative note that change is an undo step of its own, as for a typed fence (`convertTypedFence`): the first Ctrl+Z gives the typed text back.
 * The trigger is swallowed and the dispatch writes the swap to the Y.Doc before it returns, so stopping capture right before and right after it is enough.
 * Only a plain `paragraph` with the caret at the end of its text counts (a selection does not): headings, list items, table cells, code blocks and `a $$` never match.
 */
function typedTex($head: Any, enter: boolean): string | null {
  const paragraph = $head.parent;
  if (paragraph.type.name !== "paragraph") return null;
  if (paragraph.textContent === "$$") return $head.parentOffset === 2 ? "" : null;
  if (!enter || $head.parentOffset !== paragraph.content.size || paragraph.childCount !== 1) return null;
  const run = paragraph.firstChild;
  if (!run.isText || run.marks.length > 0) return null;
  return displayMathSource(run.text);
}

function convertTypedDollars(view: Any, enter: boolean): boolean {
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) return false;
  const { $head } = selection;
  const tex = typedTex($head, enter);
  if (tex === null) return false;
  const id = $head.node($head.depth - 1).attrs.id;
  if (typeof id !== "string") return false;
  const tr = state.tr;
  swapForLeafBlock(tr, state, $head, MATH_LANGUAGE, { attrs: { tex }, newLine: tex !== "" });
  if (tex === "") MATH_FENCE.requestEdit(id);
  const manager = collabUndoManagerOfState(state);
  manager?.stopCapturing();
  view.dispatch(tr.scrollIntoView());
  manager?.stopCapturing();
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
            handleKeyDown: (view: Any, event: KeyboardEvent) =>
              event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && convertTypedDollars(view, true),
            handleTextInput: (view: Any, from: number, to: number, text: string) => text === " " && from === to && convertTypedDollars(view, false),
          },
        }) as never,
      ];
    },
  });
}

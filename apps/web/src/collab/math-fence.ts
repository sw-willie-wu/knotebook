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
  const stepsBefore = manager?.undoStack.length ?? 0;
  view.dispatch(tr.scrollIntoView());
  if (manager && tex !== "") returnCaretOnUndo(manager, view, id, stepsBefore);
  manager?.stopCapturing();
  return true;
}

const blockIdOfStep = new WeakMap<object, string>();
const liveView = new WeakMap<object, Any>();
const popHandlers = new WeakMap<object, (event: { stackItem: object; type: "undo" | "redo" }) => void>();

/**
 * An undo here leaves the caret where the current one maps to: y-prosemirror 1.3.7 keeps the selection with the step, but yjs 13.6.32 emits
 * `stack-item-popped` only after the undo has been drawn, so that selection is never applied to it. With the formula typed above other text the
 * caret would land in that text, so the end of the restored line is set here. Yjs makes a new step each time a step moves between the undo and
 * redo stacks, so the record moves with it.
 * A view remount destroys the manager's listeners and the same manager is re-armed, so the handler is added again on every conversion
 * (lib0 keeps listeners in a Set) and the view is the latest one seen for the manager.
 */
function returnCaretOnUndo(manager: Any, view: Any, blockId: string, stepsBefore: number): void {
  if (manager.undoStack.length !== stepsBefore + 1) return;
  blockIdOfStep.set(manager.undoStack[stepsBefore], blockId);
  liveView.set(manager, view);
  let handler = popHandlers.get(manager);
  if (handler === undefined) {
    handler = ({ stackItem, type }) => {
      const id = blockIdOfStep.get(stackItem);
      if (id === undefined) return;
      const moved = type === "undo" ? manager.redoStack.at(-1) : manager.undoStack.at(-1);
      if (moved !== undefined) blockIdOfStep.set(moved, id);
      if (type === "undo") putCaretAtEndOf(liveView.get(manager), id);
    };
    popHandlers.set(manager, handler);
  }
  manager.on("stack-item-popped", handler);
}

function putCaretAtEndOf(view: Any, blockId: string): void {
  if (view === undefined || view.isDestroyed) return;
  const { state } = view;
  let end = -1;
  state.doc.descendants((node: Any, pos: number) => {
    if (end !== -1) return false;
    if (node.attrs.id !== blockId) return true;
    if (node.firstChild?.type.name === "paragraph") end = pos + 2 + node.firstChild.content.size;
    return false;
  });
  if (end === -1) return;
  view.dispatch(state.tr.setSelection(state.selection.constructor.near(state.doc.resolve(end))));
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

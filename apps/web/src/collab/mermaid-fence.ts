import { Extension } from "@tiptap/core";
import { requestMermaidEdit } from "@/components/mermaid/auto-edit";
import { collabUndoManagerOfState } from "@/collab/undo";
import { createPmPlugin } from "./pm-plugin";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- EditorState/Transaction types can't be imported: prosemirror-state isn't an apps/web dependency
type Any = any;

/** What a typed fence turns into. `mermaid-fence.ts`, `math-fence.ts` and `frame-fence.ts` each supply one. */
export interface TypedFence {
  /** The fence language as its canonical lowercase id. The typed name matches it whole and without regard to case (#590): ```Math matches ```math, ```latex and ```mathematica never do. Must not contain regex special characters: it is put into a `RegExp` unescaped. */
  language: string;
  /** Name of the leaf block node the fence becomes. */
  nodeName: string;
  /** Asks the new block's view to open its source editor once it mounts. */
  requestEdit(blockId: string): void;
}

const MERMAID_FENCE: TypedFence = { language: "mermaid", nodeName: "mermaid", requestEdit: requestMermaidEdit };

/**
 * Turns the textblock at `$head` (resolved in the document `tr` is editing) into a leaf block, empty unless `attrs` gives its props, and puts the caret somewhere typeable.
 * Only the content node is swapped, like BlockNote's own rule: the block id, nested children and column structure stay.
 * The caret must be a text selection: the leaf is not typeable, so a node selection would let typing replace it (or a following image or divider). It goes into the first child, else the next block when that is a textblock, else a new empty paragraph.
 * With `newLine` the next block takes the caret only when it is an empty paragraph: no source editor opens to take the keystrokes that follow, and they must not land in the text after the leaf.
 */
export function swapForLeafBlock(tr: Any, state: Any, $head: Any, nodeName: string, options: { attrs?: Record<string, unknown>; newLine?: boolean } = {}): void {
  const containerDepth = $head.depth - 1;
  const container = $head.node(containerDepth);
  const leaf = state.schema.nodes[nodeName].create(options.attrs);
  tr.replaceWith($head.before(), $head.after(), leaf);

  const containerPos = $head.before(containerDepth);
  const containerEnd = containerPos + tr.doc.nodeAt(containerPos).nodeSize;
  const Selection = state.selection.constructor;
  const hasChildren = container.childCount > 1;
  let selection = hasChildren ? Selection.findFrom(tr.doc.resolve($head.before() + leaf.nodeSize), 1, true) : null;
  if (selection === null) {
    const found = Selection.findFrom(tr.doc.resolve(containerEnd), 1, true);
    const next = tr.doc.resolve(containerEnd).nodeAfter;
    const nextTakesCaret = !options.newLine || (next?.firstChild?.type.name === "paragraph" && next.firstChild.content.size === 0);
    if (found !== null && next !== null && found.from < containerEnd + next.nodeSize && nextTakesCaret) {
      selection = found;
    } else {
      tr.insert(containerEnd, state.schema.nodes.blockContainer.createAndFill());
      selection = Selection.findFrom(tr.doc.resolve(containerEnd), 1, true);
    }
  }
  if (selection !== null) tr.setSelection(selection);
}

/** The paragraph text that holds a typed fence and its trigger (`\`\`\`math ` or `\`\`\`math\n`), compiled once per fence: it is tested twice on every keystroke. */
const fencePatterns = new WeakMap<TypedFence, RegExp>();
function fencePattern(fence: TypedFence): RegExp {
  let pattern = fencePatterns.get(fence);
  if (!pattern) {
    pattern = new RegExp(`^\`\`\`\\s*${fence.language}\\s$`, "i");
    fencePatterns.set(fence, pattern);
  }
  return pattern;
}

/**
 * BlockNote's own "```lang" input rule always makes a `codeBlock`; for the language of a `TypedFence` the user means a leaf block instead:
 * `mermaid` a diagram (`MERMAID_FENCE` below), `math` a formula (`math-fence.ts`), `frame` an HTML frame (`frame-fence.ts`). Pasting already converts them, see `mermaid-paste.ts`.
 * The typed name is matched whole and without regard to case (#590): ```Mermaid, ```Math and ```MATH convert, because code block language
 * normalization stores them as the lowercase id this compares with; ```latex or ```mathx stay code blocks.
 * Done in `appendTransaction` so the conversion is part of the same dispatch as the input rule, and only for a transaction whose previous
 * selection sat in a paragraph holding the fence: a remote update, or a code block switched to that language through the language dropdown, never matches.
 *
 * In a collaborative note the conversion is an undo step of its own, so the first Ctrl+Z gives the typed fence back and a later one undoes the
 * typing; otherwise Yjs merges the two (changes within `captureTimeout` are one step). The input rule dispatches the trigger (the space, or
 * Enter as "\n") on its own and then the rule, so the step starts at the trigger and undoing it takes the trigger away too. y-prosemirror writes
 * a dispatch to the Y.Doc only after `appendTransaction` returns: the stop in the trigger's dispatch lands before the trigger is written, and the
 * stop after the conversion waits for a microtask, until the conversion is written, to keep typing that follows out of the step.
 * Non-collab editors (the `history` extension) have no UndoManager.
 */
export function convertTypedFence(fence: TypedFence, trs: readonly Any[], oldState: Any, newState: Any): Any {
  if (!trs.some((tr) => tr.docChanged)) return null;
  // Best-effort: the y-sync origin marker of remote updates (a duplicated y-prosemirror copy uses another key, the paragraph check below still holds).
  if (trs.some((tr) => tr.getMeta("y-sync$")?.isChangeOrigin === true)) return null;

  const pattern = fencePattern(fence);
  const holdsFence = ($pos: Any): boolean => $pos.parent.type.name === "paragraph" && pattern.test($pos.parent.textContent);
  const { $head } = newState.selection;
  if (!holdsFence(oldState.selection.$head)) {
    // The trigger just completed the fence and the rule's dispatch follows; if it doesn't, this is only an extra undo boundary.
    if (holdsFence($head)) collabUndoManagerOfState(newState)?.stopCapturing();
    return null;
  }

  if ($head.parent.type.name !== "codeBlock" || $head.parent.attrs.language !== fence.language || $head.parent.content.size !== 0) return null;
  const id = $head.node($head.depth - 1).attrs.id;
  if (typeof id !== "string") return null;

  const tr = newState.tr;
  swapForLeafBlock(tr, newState, $head, fence.nodeName);
  fence.requestEdit(id);
  const manager = collabUndoManagerOfState(newState);
  if (manager) queueMicrotask(() => manager.stopCapturing());
  return tr;
}

export function createMermaidFenceExtension(): Extension {
  return Extension.create({
    name: "knotebookMermaidFence",
    addProseMirrorPlugins() {
      return [createPmPlugin({ appendTransaction: (trs, oldState, newState) => convertTypedFence(MERMAID_FENCE, trs, oldState, newState) }) as never];
    },
  });
}

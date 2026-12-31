/**
 * #94: both paste paths first become `codeBlock(language="mermaid" | "math" | "frame")` (markdown / plain text via `tryParseMarkdownToBlocks`; HTML because BlockNote's built-in `pre` rule outranks a custom block's `parse`,
 * which is why the mermaid, math and frame specs have no `parse` rule), so the conversion happens on blocks after BlockNote finishes inserting.
 * Only newly inserted blocks (ids not present before the paste) are converted: users can convert a diagram, formula or frame back to code and keep it, and scanning the whole document would override that.
 * A paragraph that is only a `$$…$$` formula is converted on the same scan (see `paragraphDisplayMath`).
 * It runs on the local paste path only: with a global change handler, two clients would convert the same block at once and fight over it in Yjs.
 */

import { FRAME_LANGUAGE, displayMathSource, fenceBlockFor, frameHtmlTooLarge } from "@knotebook/shared";
import { replaceBlocksKeepColumns } from "./columns/keep-columns";

interface MinimalBlock {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: MinimalBlock[];
}

export interface MermaidPasteEditor {
  document: MinimalBlock[];
  // `tr` is any: `paste.ts`'s `PasteTargetEditor` overrides `transact` with a narrow type, and writing BlockNote's Transaction would give TS2430 under strictFunctionTypes.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
  transact: <T>(callback: (tr: any) => T) => T;
}

export function collectBlockIds(blocks: MinimalBlock[]): Set<string> {
  const ids = new Set<string>();
  // Iterative: recursion would throw a RangeError on a very deeply nested list (same as the server's `collab/store.ts`).
  const stack = [...blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    ids.add(block.id);
    if (Array.isArray(block.children)) stack.push(...block.children);
  }
  return ids;
}

function codeBlockText(block: MinimalBlock): string {
  if (!Array.isArray(block.content)) return "";
  return block.content
    .map((node) => (typeof (node as { text?: unknown }).text === "string" ? (node as { text: string }).text : ""))
    .join("");
}

// HTML paste has no markdown parse, so `<p>$$tex$$</p>` arrives as one paragraph with the text untouched. Only a single unstyled text run counts:
// a styled run means markdown already ate characters (underscores became italic), and converting would lose them. Children would be dropped by the replacement.
function paragraphDisplayMath(block: MinimalBlock): string | null {
  if (Array.isArray(block.children) && block.children.length > 0) return null;
  const content = block.content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const run = content[0] as { type?: unknown; text?: unknown; styles?: unknown };
  if (run.type !== "text" || typeof run.text !== "string") return null;
  if (typeof run.styles === "object" && run.styles !== null && Object.keys(run.styles).length > 0) return null;
  return displayMathSource(run.text);
}

export interface PastedFenceTarget {
  id: string;
  block: { type: string; props: Record<string, string | number>; content?: string };
}

// The language -> block table lives in shared (`fenceBlockFor`), the same one import and AI edits read.
// `dollarParagraphs: false` after a markdown paste: the string rule (`fenceDisplayMath`) already decided every $$ paragraph before the parse, and the parse can
// produce a bare `$$x$$` paragraph that was not one in the source (BlockNote has no indented code block, so `    $$x$$` arrives as a plain paragraph).
export function findPastedFenceBlocks(
  document: MinimalBlock[],
  idsBeforePaste: Set<string>,
  emptyCaretBlockId: string | null = null,
  options: { dollarParagraphs?: boolean } = {},
): PastedFenceTarget[] {
  const dollarParagraphs = options.dollarParagraphs !== false;
  const found: PastedFenceTarget[] = [];
  const stack = [...document];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (Array.isArray(block.children)) stack.push(...block.children);
    // BlockNote merges the first pasted paragraph into the block under the caret, which keeps its id: that block counts only if it was an empty paragraph before the paste.
    const isNew = !idsBeforePaste.has(block.id);
    if (dollarParagraphs && block.type === "paragraph" && (isNew || block.id === emptyCaretBlockId)) {
      const tex = paragraphDisplayMath(block);
      if (tex !== null) found.push({ id: block.id, block: { type: "math", props: { tex } } });
      continue;
    }
    if (!isNew) continue;
    // Pasted editor HTML keeps a frame block whatever its size; over the cap it must not stay one, and the source is kept as a code block.
    if (block.type === "frame") {
      const html = block.props?.html;
      if (typeof html === "string" && frameHtmlTooLarge(html)) {
        found.push({ id: block.id, block: { type: "codeBlock", props: { language: FRAME_LANGUAGE }, content: html } });
      }
      continue;
    }
    if (block.type !== "codeBlock") continue;
    const source = codeBlockText(block);
    if (source.trim().length === 0) continue; // converting an empty code block to an empty diagram or formula would be a downgrade for the user
    const target = fenceBlockFor(block.props?.language, source);
    if (target !== null) found.push({ id: block.id, block: target });
  }
  return found;
}

// Keeps its original name (it now converts math and frame fences too) so existing callers and tests stay untouched.
// ⚠ Never throws: it runs after the paste has completed, and throwing would make a successful paste look broken. Blocks are replaced one by one so one failure doesn't affect the others.
export function convertPastedMermaidBlocks(
  editor: MermaidPasteEditor,
  idsBeforePaste: Set<string>,
  emptyCaretBlockId: string | null = null,
  options: { dollarParagraphs?: boolean } = {},
): number {
  let converted = 0;
  let targets: PastedFenceTarget[];
  try {
    targets = findPastedFenceBlocks(editor.document, idsBeforePaste, emptyCaretBlockId, options);
  } catch {
    return 0;
  }
  for (const target of targets) {
    try {
      replaceBlocksKeepColumns(editor, [target.id], [target.block]);
      converted += 1;
    } catch {
      /* this one can't be converted; carry on with the next */
    }
  }
  return converted;
}

/**
 * Id of the block under the caret when it is an empty paragraph without children, else null; call it before the paste.
 * Read from the ProseMirror selection rather than `getTextCursorPosition()`, which converts the surrounding blocks and can throw. Never throws.
 */
export function emptyParagraphCaretId(editor: MermaidPasteEditor): string | null {
  try {
    // `type.name === "paragraph"` and `childCount === 1` below are redundant with the paragraph / children checks in findPastedFenceBlocks; kept as defense.
    return editor.transact((tr: { selection: { $from: CaretPos } }) => {
      const $from = tr.selection.$from;
      const container = $from.node($from.depth - 1);
      const id = container.attrs?.id;
      const empty = $from.parent.type.name === "paragraph" && $from.parent.content.size === 0 && container.childCount === 1;
      return empty && typeof id === "string" ? id : null;
    });
  } catch {
    return null;
  }
}

interface CaretPos {
  depth: number;
  parentOffset: number;
  parent: { type: { name: string }; content: { size: number } };
  node(depth: number): { attrs?: { id?: unknown }; childCount: number };
}

/**
 * Whether text sits before the selection start / after the selection end inside the textblock being pasted into; call it before the paste.
 * A paste merges its first block into the text before and its last block into the text after, so a block that merges must not become a math block.
 * If the selection can't be read, both are reported true (nothing is converted at the merging ends).
 */
export function caretTextAround(editor: MermaidPasteEditor): { before: boolean; after: boolean } {
  try {
    return editor.transact((tr: { selection: { $from: CaretPos; $to: CaretPos } }) => {
      const { $from, $to } = tr.selection;
      // A table cell flattens a pasted fence into plain cell text, which would drop the $$ (and its tail).
      if ($from.parent.type.name === "tableParagraph") return { before: true, after: true };
      return { before: $from.parentOffset > 0, after: $to.parentOffset < $to.parent.content.size };
    });
  } catch {
    return { before: true, after: true };
  }
}

import { FRAME_HTML_MAX_BYTES, frameHtmlBytes } from "./frame-block.js";
import { withoutOneLineIndent } from "./display-math.js";

// The one table of code-fence languages that become a block of their own. Import, AI edits and paste all read it,
// so a language is added or removed in exactly one place. Keys are canonical lowercase ids, and a fence language is
// trimmed and lowercased before the lookup, like every other code block language (#590): ```Math and ```MERMAID
// match, a prefix such as ```mathx does not. `latex` is deliberately absent (a ```latex fence stays a code block)
// and a lookup never reaches Object.prototype.
// The names are literals, not MERMAID_LANGUAGE / MATH_LANGUAGE / FRAME_LANGUAGE: note-schema-config -> site-link -> note-markdown
// -> this file would be an import cycle (fence-blocks.test.ts pins that they match the constants).
// `maxBytes`: a longer source is not a block, so an over-cap fence stays a code block and nothing is lost or truncated.
export const FENCE_BLOCKS: ReadonlyMap<string, { type: string; prop: string; maxBytes?: number }> = new Map([
  ["mermaid", { type: "mermaid", prop: "code" }],
  ["math", { type: "math", prop: "tex" }],
  ["frame", { type: "frame", prop: "html", maxBytes: FRAME_HTML_MAX_BYTES }],
]);

export function fenceBlockFor(language: unknown, source: string): { type: string; props: Record<string, string> } | null {
  if (typeof language !== "string") return null;
  const target = FENCE_BLOCKS.get(language.trim().toLowerCase());
  if (target === undefined) return null;
  if (target.maxBytes !== undefined && frameHtmlBytes(source) > target.maxBytes) return null;
  // A fence indented outside a list keeps its own indentation in its text (BlockNote's Markdown tokenizer does not remove it there),
  // so a formula of one line would start with it. The `$$` paragraph route applies the same rule in `displayMathSource`.
  const value = target.type === "math" ? withoutOneLineIndent(source) : source;
  return { type: target.type, props: { [target.prop]: value } };
}

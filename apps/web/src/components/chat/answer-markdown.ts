import markdownit from "markdown-it";
import type { MarkdownIt, StateInline, Token } from "markdown-it";
import type { AnswerTree, MdBlock, MdInline } from "./answer-tree";
import { MARKDOWN_LINK_RE } from "./chat-text";

// With `maxNesting: 17` markdown-it drops content only past this level, so a token here or deeper is where formatting stops.
const MAX_LEVEL = 16;
// Header and body cells, the empty cells markdown-it pads short rows with included.
const MAX_TABLE_CELLS = 1000;
// For the whole answer: padded cells cost no characters, so small tables could otherwise fill 40,000 characters with
// over 100,000 cells to render.
const MAX_ANSWER_CELLS = 5000;
let answerCellsLeft = MAX_ANSWER_CELLS;

const LINK_AT_RE = new RegExp(MARKDOWN_LINK_RE.source, "y");

const ALIGN: Record<string, "left" | "center" | "right"> = {
  "text-align:left": "left",
  "text-align:center": "center",
  "text-align:right": "right",
};

// Keeps a whole Markdown link one piece of text, so `*`, `_`, `~~` or backticks in its label or address cannot split it
// before `segmentChatText` reads it.
function linkText(state: StateInline, silent: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x5b) return false;
  LINK_AT_RE.lastIndex = state.pos;
  const m = LINK_AT_RE.exec(state.src);
  if (m === null || state.pos + m[0].length > state.posMax) return false;
  if (!silent) state.pending += m[0];
  state.pos += m[0].length;
  return true;
}

// Must split as markdown-it's table rule does: a `|` right after `\` is inside a cell, even after `\\`, and an empty first
// or last cell is dropped.
function rowCells(line: string): number {
  let cells = 1;
  for (let i = 0; i < line.length; i++) if (line[i] === "|" && line[i - 1] !== "\\") cells++;
  if (line.startsWith("|")) cells--;
  if (line.length > 1 && line.endsWith("|") && line[line.length - 2] !== "\\") cells--;
  return cells;
}

// markdown-it drops the cells of a body row past the header's width without a trace, so such a table is shown as written.
function flagWideTables(md: MarkdownIt): void {
  const rule = md.block.ruler.__rules__.find((r) => r.name === "table")!;
  const table = rule.fn;
  md.block.ruler.at(
    "table",
    (state, startLine, endLine, silent) => {
      const at = state.tokens.length;
      if (!table(state, startLine, endLine, silent)) return false;
      if (silent) return true;
      const open = state.tokens[at]!;
      let header = 0;
      for (let i = at; state.tokens[i]!.type !== "thead_close"; i++) if (state.tokens[i]!.type === "th_open") header++;
      // The line without the markers of an enclosing quote or list, which is what the table rule splits.
      for (let l = open.map![0] + 2; l < open.map![1]; l++) {
        if (rowCells(state.src.slice(state.bMarks[l]! + state.tShift[l]!, state.eMarks[l]).trim()) > header) {
          open.meta = { wide: true };
          break;
        }
      }
      return true;
    },
    // `at` also replaces the chains a rule may interrupt; without them a table could not start right after a paragraph line.
    { alt: rule.alt.slice() },
  );
}

export function createAnswerParser(): MarkdownIt {
  const md = markdownit({ html: false, linkify: false, typographer: false, breaks: false, maxNesting: 17 });
  md.disable(["link", "image", "autolink", "reference", "entity", "html_inline", "html_block", "linkify"]);
  md.inline.ruler.before("emphasis", "chat_link_text", linkText);
  flagWideTables(md);
  return md;
}

const answerParser = createAnswerParser();

const AS_SOURCE = Symbol("as source");

function afterClose(tokens: Token[], i: number): number {
  let depth = 0;
  let j = i;
  do {
    depth += tokens[j]!.nesting;
    j++;
  } while (depth > 0);
  return j;
}

function lastChar(s: string): string | undefined {
  return s === "" ? undefined : s[s.length - 1];
}

function asText(text: string): MdInline[] {
  return text === "" ? [] : [{ k: "text", text }];
}

function inlineTree(children: Token[]): MdInline[] {
  const root: MdInline[] = [];
  const open: MdInline[][] = [];
  let out = root;
  let before: string | undefined;
  const pushText = (text: string) => {
    if (text === "") return;
    const last = out[out.length - 1];
    if (last?.k === "text") last.text += text;
    else out.push(before === undefined ? { k: "text", text } : { k: "text", text, before });
    before = lastChar(text);
  };
  for (const t of children) {
    switch (t.type) {
      case "text":
        pushText(t.content);
        break;
      case "softbreak":
        pushText("\n");
        break;
      case "hardbreak":
        out.push({ k: "br" });
        before = "\n";
        break;
      case "code_inline":
        out.push({ k: "code", text: t.content });
        before = lastChar(t.markup);
        break;
      case "em_open":
      case "strong_open":
      case "s_open": {
        const node: Extract<MdInline, { children: MdInline[] }> = { k: t.type === "em_open" ? "em" : t.type === "strong_open" ? "strong" : "del", children: [] };
        out.push(node);
        open.push(out);
        out = node.children;
        before = lastChar(t.markup);
        break;
      }
      case "em_close":
      case "strong_close":
      case "s_close": {
        const parent = open.pop();
        if (parent === undefined) throw AS_SOURCE;
        out = parent;
        before = lastChar(t.markup);
        break;
      }
      default:
        throw AS_SOURCE;
    }
  }
  if (open.length > 0) throw AS_SOURCE;
  return root;
}

function inlines(run: Token | undefined): MdInline[] {
  if (run?.type !== "inline") throw AS_SOURCE;
  const children = run.children ?? [];
  if (children.some((c) => c.level >= MAX_LEVEL)) return asText(run.content);
  try {
    return inlineTree(children);
  } catch (e) {
    if (e === AS_SOURCE) return asText(run.content);
    throw e;
  }
}

function dropFinalNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function blocks(tokens: Token[], from: number, to: number): MdBlock[] {
  const out: MdBlock[] = [];
  for (let i = from; i < to; i = afterClose(tokens, i)) out.push(block(tokens, i, afterClose(tokens, i)));
  return out;
}

function list(tokens: Token[], i: number, end: number): MdBlock {
  const open = tokens[i]!;
  const items: MdBlock[][] = [];
  let tight = true;
  for (let j = i + 1; j < end - 1; j = afterClose(tokens, j)) {
    if (tokens[j]!.type !== "list_item_open") throw AS_SOURCE;
    const itemEnd = afterClose(tokens, j);
    for (let c = j + 1; c < itemEnd - 1; c = afterClose(tokens, c)) {
      if (tokens[c]!.type === "paragraph_open" && !tokens[c]!.hidden) tight = false;
    }
    items.push(blocks(tokens, j + 1, itemEnd - 1));
  }
  const ordered = open.type === "ordered_list_open";
  return { k: "list", ordered, start: ordered ? Number(open.attrGet("start") ?? 1) : null, tight, items };
}

const TABLE_STRUCTURE = new Set(["thead_open", "thead_close", "tbody_open", "tbody_close", "tr_close", "th_close", "td_close"]);

function table(tokens: Token[], i: number, end: number): MdBlock {
  if (tokens[i]!.meta?.wide === true) throw AS_SOURCE;
  let cells = 0;
  for (let j = i + 1; j < end - 1; j++) if (tokens[j]!.type === "th_open" || tokens[j]!.type === "td_open") cells++;
  if (cells > MAX_TABLE_CELLS || cells > answerCellsLeft) throw AS_SOURCE;
  answerCellsLeft -= cells;
  const align: ("left" | "center" | "right" | null)[] = [];
  const head: MdInline[][] = [];
  const rows: MdInline[][][] = [];
  let inBody = false;
  for (let j = i + 1; j < end - 1; j++) {
    const t = tokens[j]!;
    if (t.type === "th_open") {
      align.push(ALIGN[String(t.attrGet("style"))] ?? null);
      head.push(inlines(tokens[++j]));
    } else if (t.type === "td_open") {
      const row = rows[rows.length - 1];
      if (!inBody || row === undefined) throw AS_SOURCE;
      row.push(inlines(tokens[++j]));
    } else if (t.type === "tr_open") {
      if (inBody) rows.push([]);
    } else if (TABLE_STRUCTURE.has(t.type)) {
      if (t.type === "tbody_open") inBody = true;
    } else {
      throw AS_SOURCE;
    }
  }
  return { k: "table", align, head, rows };
}

function paragraphInline(tokens: Token[], i: number, end: number): MdInline[] {
  if (end !== i + 3) throw AS_SOURCE;
  return inlines(tokens[i + 1]);
}

function block(tokens: Token[], i: number, end: number): MdBlock {
  const t = tokens[i]!;
  switch (t.type) {
    case "paragraph_open":
      return { k: "p", children: paragraphInline(tokens, i, end) };
    case "heading_open":
      return { k: "h", level: Number(t.tag.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6, children: paragraphInline(tokens, i, end) };
    case "fence":
      return { k: "code", text: dropFinalNewline(t.content), info: t.info.trim() };
    case "code_block":
      return { k: "code", text: dropFinalNewline(t.content), info: "" };
    case "hr":
      return { k: "hr" };
    case "blockquote_open":
      return { k: "quote", children: blocks(tokens, i + 1, end - 1) };
    case "bullet_list_open":
    case "ordered_list_open":
      return list(tokens, i, end);
    case "table_open":
      return table(tokens, i, end);
    default:
      throw AS_SOURCE;
  }
}

// A block that cannot be formatted, anywhere inside a top-level block, shows that whole top-level block as written.
function topBlock(tokens: Token[], i: number, end: number): MdBlock | null {
  for (let j = i; j < end; j++) if (tokens[j]!.level >= MAX_LEVEL) return null;
  try {
    return block(tokens, i, end);
  } catch (e) {
    if (e === AS_SOURCE) return null;
    throw e;
  }
}

/** `null` when the answer cannot be parsed: show it as plain text. `parser` is for tests; the default is the one answer parser. */
export function parseAnswerTree(src: string, parser: MarkdownIt = answerParser): AnswerTree | null {
  answerCellsLeft = MAX_ANSWER_CELLS;
  try {
    // Normalised as markdown-it does, so a block's `map` line numbers index these lines.
    const text = src.replace(/\r\n?/g, "\n").replace(/\0/g, "\uFFFD");
    const lines = text.split("\n");
    const tokens = parser.parse(text, {});
    const out: AnswerTree["blocks"] = [];
    for (let i = 0; i < tokens.length; i = afterClose(tokens, i)) {
      const end = afterClose(tokens, i);
      const map = tokens[i]!.map!;
      const blockSrc = lines.slice(map[0], map[1]).join("\n");
      out.push({ src: blockSrc, block: topBlock(tokens, i, end) ?? { k: "source", text: blockSrc } });
    }
    return { blocks: out };
  } catch {
    return null;
  }
}

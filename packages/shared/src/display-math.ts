// The one rule for "a paragraph that is only a $$ formula". The string form (import, MCP / REST, AI edits, markdown paste)
// and the block form (HTML paste, where there is no markdown parse) both read `displayMathSource`.
// Deliberately narrow: a formula must stand alone as its own paragraph, so prose, amounts like "$5" and a lone `$x$` are never touched.

const BLANK = /^\s*$/;
// Mirrors the fence rules of BlockNote's markdown tokenizer (0-3 leading spaces), which is what decides what a fence is.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/;
const MAX_INDENT = 3;

/** TeX of a paragraph that is exactly one `$$…$$` formula (single line, or `$$` / lines / `$$`), else null. */
export function displayMathSource(text: string): string | null {
  const lines = text.split("\n");
  if (lines.length === 1) {
    const m = /^\$\$([\s\S]*)\$\$$/.exec(text.trim());
    if (m === null) return null;
    const tex = m[1]!.trim();
    // `$$a$$ and $$b$$` and `$$$x$$$` are not one formula; a trailing backslash would split an escaped `\$` from the closer; a fence-looking tex would end the fence we emit
    if (tex === "" || tex.includes("$$") || tex.startsWith("$") || tex.endsWith("$") || endsInOddBackslashes(tex) || FENCE_LINE.test(tex)) return null;
    return tex;
  }
  if (lines.length < 3 || lines[0]!.trim() !== "$$" || lines[lines.length - 1]!.trim() !== "$$") return null;
  const body = lines.slice(1, -1);
  // a fence-looking body line would end the fence we emit early
  if (body.some((line) => BLANK.test(line) || FENCE_LINE.test(line) || line.includes("$$"))) return null;
  return withoutOneLineIndent(body.join("\n"));
}

/**
 * A formula source without the spaces and tabs before its only line: they are indentation from how the formula was written
 * (an indented fence, an indented `$$` body line), not TeX. Blank lines at the end (line breaks, spaces, tabs) don't make a
 * second line. Other whitespace (a no-break space, U+3000) changes what KaTeX draws and stays. A source of more than one line is returned as is.
 */
export function withoutOneLineIndent(tex: string): string {
  const firstBreak = tex.indexOf("\n");
  if (firstBreak !== -1 && /[^ \t\n]/.test(tex.slice(firstBreak))) return tex;
  return tex.replace(/^[ \t]+/, "");
}

// An odd run of trailing backslashes escapes the closing `$`; an even run (`\\\\`, a TeX line break) does not.
function endsInOddBackslashes(tex: string): boolean {
  const run = /\\+$/.exec(tex);
  return run !== null && run[0].length % 2 === 1;
}

// Columns of leading whitespace. A tab reaches the next multiple of four, as in Markdown, so a tab-indented line is indented code and stays text.
function indentOf(line: string): number {
  const end = line.length - line.trimStart().length;
  let columns = 0;
  for (let k = 0; k < end; k += 1) columns = line[k] === "\t" ? columns + 4 - (columns % 4) : columns + 1;
  return columns;
}

/** Rewrites each standalone `$$…$$` paragraph as a ```math fence; everything else is returned as is. */
export function fenceDisplayMath(markdown: string, options: { leaveFirstBlock?: boolean; leaveLastBlock?: boolean } = {}): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  // A paste merges its first block into the text before the caret and its last block into the text after it, so either end may be asked to stay text.
  let seenContent = false;
  // Computed once: scanning the remaining lines per candidate is quadratic on a long paste.
  let lastContentIndex = lines.length - 1;
  if (options.leaveLastBlock === true) while (lastContentIndex >= 0 && BLANK.test(lines[lastContentIndex]!)) lastContentIndex -= 1;
  const standaloneBefore = (i: number): boolean => i === 0 || BLANK.test(lines[i - 1]!);
  const standaloneAfter = (j: number): boolean => j === lines.length - 1 || BLANK.test(lines[j + 1]!);

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (fence !== null) {
      const close = new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`);
      if (close.test(line)) fence = null;
      out.push(line);
      i += 1;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open !== null) {
      fence = { char: open[1]![0]!, len: open[1]!.length };
      seenContent = true;
      out.push(line);
      i += 1;
      continue;
    }
    if (line.trimStart().startsWith("$$") && indentOf(line) <= MAX_INDENT && standaloneBefore(i) && (seenContent || options.leaveFirstBlock !== true)) {
      let end = i;
      if (line.trim() === "$$") {
        end = i + 1;
        while (end < lines.length && lines[end]!.trim() !== "$$" && !BLANK.test(lines[end]!)) end += 1;
        if (end >= lines.length || lines[end]!.trim() !== "$$" || indentOf(lines[end]!) > MAX_INDENT) end = -1;
      }
      if (end !== -1 && standaloneAfter(end) && !(options.leaveLastBlock === true && end >= lastContentIndex)) {
        const tex = displayMathSource(lines.slice(i, end + 1).join("\n"));
        if (tex !== null) {
          // The fence keeps the `$$` line's indentation: at column 0 a formula on a list item's continuation line would leave the item and split the list.
          const indent = indentOf(line);
          const pad = " ".repeat(indent);
          if (end === i) out.push(`${pad}\`\`\`math`, pad + tex, `${pad}\`\`\``);
          else {
            const body = lines.slice(i + 1, end);
            // Body lines are written as they are unless one is indented less than the fence: inside a list item such a line would end the item (and the fence with it), so the whole body moves right.
            const shift = " ".repeat(Math.max(0, indent - body.reduce((least, bodyLine) => Math.min(least, indentOf(bodyLine)), indent)));
            out.push(`${pad}\`\`\`math`, ...body.map((bodyLine) => shift + bodyLine), `${pad}\`\`\``);
          }
          i = end + 1;
          continue;
        }
      }
    }
    if (!BLANK.test(line)) seenContent = true;
    out.push(line);
    i += 1;
  }
  return out.join("\n");
}

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Source guard for the table-cell image section of `index.css`. BlockNote's CSS loads later and neither is layered, so a rule not anchored on
 * `.bn-editor` loses at equal specificity and jsdom stays green. Whether the rules reach the build output is checked by grepping `dist/assets/*.css`.
 */

const css = readFileSync(`${process.cwd()}/src/index.css`, "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");

function rules(text = css): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push([m[1].trim(), m[2]]);
  return out;
}

/** Contents of the last rule whose selector list is verbatim `selector`. */
const block = (selector: string, text = css): string | undefined => rules(text).filter(([s]) => s === selector).at(-1)?.[1];

/** The items of a selector list: commas inside `()`, `[]` or quotes don't split. */
function selectorItems(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "," && depth === 0) {
      out.push(list.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(list.slice(from).trim());
  return out;
}

/** Index of the rule whose selector list has exactly these items, in any order and layout; -1 when there is none. */
function ruleIndex(items: string[], text = css): number {
  const want = [...items].sort().join("|");
  return rules(text).findIndex(([s]) => selectorItems(s).sort().join("|") === want);
}

/** `[start, end)` of each `@media <query> { … }` block and its body, cut by counting braces (`rules()` can't tell a nested rule from a top-level one). */
function mediaBlocks(query = ""): Array<{ start: number; end: number; body: string }> {
  const out: Array<{ start: number; end: number; body: string }> = [];
  const head = `@media ${query}`;
  for (let at = css.indexOf(head); at !== -1; at = css.indexOf(head, at + head.length)) {
    const open = css.indexOf("{", at);
    if (query !== "" && css.slice(at + head.length, open).trim() !== "") continue;
    let depth = 1;
    let i = open + 1;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
    }
    out.push({ start: at, end: i, body: css.slice(open + 1, i - 1) });
  }
  return out;
}

const outsideMedia = (): string => {
  let text = "";
  let from = 0;
  for (const { start, end } of mediaBlocks()) {
    if (start < from) continue;
    text += css.slice(from, start);
    from = end;
  }
  return text + css.slice(from);
};

const HANDLE = '.bn-editor .kb-cell-image [data-kb-cell-image-part="handle"]';
const SIZED_CELL =
  ':is(td, th)[colwidth]:not([colwidth=""], [colwidth^=","], [colwidth$=","], [colwidth*=",,"], [colwidth^="0"], [colwidth$=",0"], [colwidth*=",0,"], [colwidth*="N"])';

function declarations(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of body.split(";")) {
    const i = decl.indexOf(":");
    if (i > 0) out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
  }
  return out;
}

describe("index.css table-cell image section", () => {
  it("CG1 every rule mentioning kb-cell-image is anchored on .bn-editor, and read-only hides the placeholder", () => {
    const selectors = rules()
      .map(([s]) => s)
      .filter((s) => s.includes("kb-cell-image"))
      .flatMap(selectorItems);
    expect(selectors.length).toBeGreaterThan(0);
    for (const part of selectors) expect(part, part).toMatch(/^\.bn-editor[\s[]/);
    const readOnly = block('.bn-editor[contenteditable="false"] .kb-cell-image[data-kb-pending]');
    expect(readOnly).toBeDefined();
    expect(declarations(readOnly!).display).toBe("none");
    const handle = block('.bn-editor[contenteditable="false"] .kb-cell-image [data-kb-cell-image-part="handle"]');
    expect(handle).toBeDefined();
    expect(declarations(handle!).display).toBe("none");
  });

  it("CG2 the img inside a cell image overrides the preflight max-width with none, and a selected cell image gets the block selection frame", () => {
    const img = block(".bn-editor .kb-cell-image img");
    expect(img).toBeDefined();
    expect(declarations(img!)["max-width"]).toBe("none");
    expect(declarations(block(".bn-editor .kb-cell-image") ?? "")["max-width"]).toBe("none");
    expect(declarations(block(".bn-editor .ProseMirror-selectednode.kb-cell-image") ?? "").outline).toBe("2px solid var(--kb-node-frame, transparent)");
  });

  it("CG3 in a cell with a width for every column it spans, the cell image drops its inline width and it and its img are capped at 100%", () => {
    const wrapper = block(`.bn-editor ${SIZED_CELL} .kb-cell-image:not([data-kb-pending])`);
    expect(wrapper).toBeDefined();
    expect(declarations(wrapper!)).toMatchObject({ width: "auto !important", "max-width": "100%" });
    expect(declarations(block(`.bn-editor ${SIZED_CELL} .kb-cell-image img`) ?? "")["max-width"]).toBe("100%");
  });

  it("CG4 the resize handle has touch-action none, and on a coarse pointer it is at least 24px wide", () => {
    expect(declarations(block(HANDLE, outsideMedia()) ?? "")["touch-action"]).toBe("none");
    const coarse = mediaBlocks("(pointer: coarse)")
      .map(({ body }) => block(HANDLE, body))
      .filter((body) => body !== undefined);
    expect(coarse).toHaveLength(1);
    const width = declarations(coarse[0]!).width ?? "";
    expect(width).toMatch(/^\d+px$/);
    expect(Number.parseFloat(width)).toBeGreaterThanOrEqual(24);
  });

  it("CG5 the handle shows on hover or selection, and a later rule of the same specificity hides it on an upload placeholder", () => {
    const show = ruleIndex([
      '.bn-editor .kb-cell-image:hover [data-kb-cell-image-part="handle"]',
      '.bn-editor .ProseMirror-selectednode.kb-cell-image [data-kb-cell-image-part="handle"]',
    ]);
    const pending = ruleIndex(['.bn-editor .kb-cell-image[data-kb-pending] [data-kb-cell-image-part="handle"]']);
    const readOnly = ruleIndex(['.bn-editor[contenteditable="false"] .kb-cell-image [data-kb-cell-image-part="handle"]']);
    expect(declarations(block(HANDLE, outsideMedia()) ?? "").display).toBe("none");
    expect(show).toBeGreaterThan(-1);
    expect(declarations(rules()[show]![1]).display).toBe("block");
    expect(declarations(rules()[pending]![1]).display).toBe("none");
    expect(pending).toBeGreaterThan(show);
    expect(readOnly).toBeGreaterThan(show);
  });
});

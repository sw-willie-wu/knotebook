import type { Token } from "markdown-it";
import { describe, expect, it } from "vitest";
import { createAnswerParser, parseAnswerTree } from "./answer-markdown";
import type { MdBlock, MdInline } from "./answer-tree";
import { HOSTILE_INPUTS } from "./chat-hostile-inputs";
import { segmentChatText } from "./chat-text";

const ORIGIN = "https://kb.example";
const L = "1e2d3c4b-5a69-4788-9776-655443322110";
const NOTE = `/notes/${L}`;

const tree = (src: string) => parseAnswerTree(src)!;
const first = (src: string) => tree(src).blocks[0]!.block;
const t = (text: string, before?: string): MdInline => (before === undefined ? { k: "text", text } : { k: "text", text, before });
const p = (...children: MdInline[]): MdBlock => ({ k: "p", children });
const code = (text: string): MdInline => ({ k: "code", text });
const strong = (...children: MdInline[]): MdInline => ({ k: "strong", children });
const em = (...children: MdInline[]): MdInline => ({ k: "em", children });
const del = (...children: MdInline[]): MdInline => ({ k: "del", children });
const BR: MdInline = { k: "br" };

function inlineText(xs: MdInline[]): string {
  return xs.map((x) => (x.k === "text" || x.k === "code" ? x.text : x.k === "br" ? "\n" : inlineText(x.children))).join("");
}

function blockText(b: MdBlock): string {
  switch (b.k) {
    case "p":
    case "h":
      return inlineText(b.children);
    case "code":
      return `${b.info}\n${b.text}`;
    case "quote":
      return b.children.map(blockText).join("\n");
    case "list":
      return b.items.map((item) => item.map(blockText).join("\n")).join("\n");
    case "table":
      return [b.head, ...b.rows].map((row) => row.map(inlineText).join(" ")).join("\n");
    case "source":
      return b.text;
    case "hr":
      return "";
  }
}

const visible = (src: string) => tree(src).blocks.map((b) => blockText(b.block)).join("\n");

function leaves(xs: MdInline[]): Extract<MdInline, { k: "text" }>[] {
  return xs.flatMap((x) => (x.k === "text" ? [x] : x.k === "em" || x.k === "strong" || x.k === "del" ? leaves(x.children) : []));
}

function blockLeaves(b: MdBlock): Extract<MdInline, { k: "text" }>[] {
  switch (b.k) {
    case "p":
    case "h":
      return leaves(b.children);
    case "quote":
      return b.children.flatMap(blockLeaves);
    case "list":
      return b.items.flat().flatMap(blockLeaves);
    case "table":
      return [b.head, ...b.rows].flat().flatMap(leaves);
    case "source":
      return [{ k: "text", text: b.text }];
    default:
      return [];
  }
}

describe("parseAnswerTree: the Markdown it formats", () => {
  it("each paragraph is a top-level block with its source", () => {
    expect(tree("a\n\nb *c*")).toEqual({
      blocks: [
        { src: "a", block: p(t("a")) },
        { src: "b *c*", block: p(t("b "), em(t("c", "*"))) },
      ],
    });
  });

  it("an escape shows the character and joins the text around it", () => {
    expect(first("\\*a\\* and \\[x\\] \\\\server\\share")).toEqual(p(t("*a* and [x] \\server\\share")));
  });

  it("a soft line break stays in the text, a hard one is a break", () => {
    expect(first("a\nb")).toEqual(p(t("a\nb")));
    expect(first("a  \nb")).toEqual(p(t("a"), BR, t("b", "\n")));
    expect(first("a\\\nb")).toEqual(p(t("a"), BR, t("b", "\n")));
  });

  it("inline code is code", () => {
    expect(first("a `b*c*` d")).toEqual(p(t("a "), code("b*c*"), t(" d", "`")));
  });

  it("a fence keeps its trimmed info and drops the one final line break", () => {
    expect(first("```  js \nx\n\n```")).toEqual({ k: "code", text: "x\n", info: "js" });
    expect(first("~~~\n[a](/notes/x)\n~~~")).toEqual({ k: "code", text: "[a](/notes/x)", info: "" });
  });

  it("an indented code block is code without info", () => {
    expect(first("    x\n    *y*")).toEqual({ k: "code", text: "x\n*y*", info: "" });
  });

  it("emphasis, strong emphasis and strikethrough", () => {
    expect(first("*a* **b** ~~c~~ _d_")).toEqual(
      p(em(t("a", "*")), t(" ", "*"), strong(t("b", "*")), t(" ", "*"), del(t("c", "~")), t(" ", "~"), em(t("d", "_"))),
    );
  });

  it("ATX and setext headings keep their level", () => {
    for (let level = 1; level <= 6; level++) {
      expect(first(`${"#".repeat(level)} a *b*`)).toEqual({ k: "h", level, children: [t("a "), em(t("b", "*"))] });
    }
    expect(first("a\n===")).toEqual({ k: "h", level: 1, children: [t("a")] });
    expect(first("a\n---")).toEqual({ k: "h", level: 2, children: [t("a")] });
  });

  it("a tight list, a loose list, an ordered list with its start, and a nested list", () => {
    expect(first("- a\n- b")).toEqual({ k: "list", ordered: false, start: null, tight: true, items: [[p(t("a"))], [p(t("b"))]] });
    expect(first("- a\n\n- b")).toEqual({ k: "list", ordered: false, start: null, tight: false, items: [[p(t("a"))], [p(t("b"))]] });
    expect(first("3. a\n4. b")).toEqual({ k: "list", ordered: true, start: 3, tight: true, items: [[p(t("a"))], [p(t("b"))]] });
    expect(first("1. a")).toEqual({ k: "list", ordered: true, start: 1, tight: true, items: [[p(t("a"))]] });
    expect(first("- a\n  - b")).toEqual({
      k: "list",
      ordered: false,
      start: null,
      tight: true,
      items: [[p(t("a")), { k: "list", ordered: false, start: null, tight: true, items: [[p(t("b"))]] }]],
    });
  });

  it("a checkbox stays text", () => {
    expect(first("- [x] done\n- [ ] not")).toEqual({
      k: "list",
      ordered: false,
      start: null,
      tight: true,
      items: [[p(t("[x] done"))], [p(t("[ ] not"))]],
    });
  });

  it("quotes nest", () => {
    expect(first("> a\n> > b")).toEqual({ k: "quote", children: [p(t("a")), { k: "quote", children: [p(t("b"))] }] });
  });

  it("each horizontal rule is its own block", () => {
    expect(tree("***\n\n---")).toEqual({
      blocks: [
        { src: "***", block: { k: "hr" } },
        { src: "---", block: { k: "hr" } },
      ],
    });
  });

  it("a table keeps its alignment, header and formatted cells", () => {
    expect(first("| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | **2** | `3` |")).toEqual({
      k: "table",
      align: ["left", "center", "right", null],
      head: [[t("a")], [t("b")], [t("c")], [t("d")]],
      rows: [[[t("1")], [strong(t("2", "*"))], [code("3")], []]],
    });
  });

  it("a table can start right after a paragraph line", () => {
    expect(tree("x\n| a |\n|---|\n| 1 |").blocks.map((b) => b.block.k)).toEqual(["p", "table"]);
  });

  it("a block token it does not know shows the whole top-level block as written", () => {
    const md = createAnswerParser();
    md.block.ruler.before("paragraph", "test_block", (state, startLine, _endLine, silent) => {
      if (!state.src.startsWith("%%", state.bMarks[startLine]! + state.tShift[startLine]!)) return false;
      if (silent) return true;
      state.push("test_block", "div", 0).map = [startLine, startLine + 1];
      state.line = startLine + 1;
      return true;
    });
    expect(parseAnswerTree("a\n\n%% *x*\n\n> b\n>\n> %% y", md)).toEqual({
      blocks: [
        { src: "a", block: p(t("a")) },
        { src: "%% *x*", block: { k: "source", text: "%% *x*" } },
        { src: "> b\n>\n> %% y", block: { k: "source", text: "> b\n>\n> %% y" } },
      ],
    });
  });

  it("an inline token it does not know shows its run as written", () => {
    const md = createAnswerParser();
    md.inline.ruler.before("emphasis", "test_inline", (state, silent) => {
      if (state.src[state.pos] !== "%") return false;
      if (!silent) state.push("test_inline", "span", 0);
      state.pos++;
      return true;
    });
    expect(parseAnswerTree("**a** %b\n\n# *c*", md)!.blocks.map((b) => b.block)).toEqual([
      p(t("**a** %b")),
      { k: "h", level: 1, children: [em(t("c", "*"))] },
    ]);
  });
});

describe("parseAnswerTree: a Markdown link is one piece of text", () => {
  it.each([`[Configure \`nginx\`](${NOTE}#b-x1)`, `[**T**](${NOTE})`, `*[a*](${NOTE})`, `[a ~~b~~](${NOTE})`, `[[X]](${NOTE})`])(
    "%s",
    (src) => {
      expect(first(src)).toEqual(p(t(src)));
    },
  );

  it("a link inside strong emphasis stays one text inside it", () => {
    expect(first(`**[T](${NOTE})**`)).toEqual(p(strong(t(`[T](${NOTE})`, "*"))));
  });

  it("a bare path inside strong emphasis gets the emphasis mark as the character before it", () => {
    expect(first(`**${NOTE}**`)).toEqual(p(strong(t(NOTE, "*"))));
  });

  it("an off-site link with formatting in its label stays text as written", () => {
    expect(first("[**x**](https://evil.example/) and [x](https://evil.example/)")).toEqual(
      p(t("[**x**](https://evil.example/) and [x](https://evil.example/)")),
    );
  });

  it("a link is read only where its bracket is", () => {
    expect(first(`[x [Budget](${NOTE}) y`)).toEqual(p(t(`[x [Budget](${NOTE}) y`)));
    expect(first(`*[x* [Budget](${NOTE})`)).toEqual(p(em(t("[x", "*")), t(` [Budget](${NOTE})`, "*")));
  });

  it("a link split over two lines is not one piece", () => {
    expect(first(`[a\nb](${NOTE})`)).toEqual(p(t(`[a\nb](${NOTE})`)));
    expect(first(`[*a\nb*](${NOTE})`)).toEqual(p(t("["), em(t("a\nb", "*")), t(`](${NOTE})`, "*")));
  });

  it("a table cell is one link where the cell holds it", () => {
    const cell = first(`| a |\n|---|\n| [\`x\` y](${NOTE}) |`) as Extract<MdBlock, { k: "table" }>;
    expect(cell.rows).toEqual([[[t(`[\`x\` y](${NOTE})`)]]]);
  });
});

describe("parseAnswerTree: the character before a text", () => {
  it.each([
    ["after a code span: its last backtick", `\`x\`${NOTE}`, [code("x"), t(NOTE, "`")]],
    ["after emphasis: the mark's last character", `*a*${NOTE}`, [em(t("a", "*")), t(NOTE, "*")]],
    ["after underscores", `__a__${NOTE}`, [strong(t("a", "_")), t(NOTE, "_")]],
    ["after strikethrough", `~~a~~${NOTE}`, [del(t("a", "~")), t(NOTE, "~")]],
    ["after a hard break", `a\\\n${NOTE}`, [t("a"), BR, t(NOTE, "\n")]],
    ["at the start of the paragraph: none", `${NOTE} b`, [t(`${NOTE} b`)]],
  ])("%s", (_name, src, children) => {
    expect(first(src)).toEqual(p(...children));
  });

  it("a text at the start of a list item, a heading or a table cell has none", () => {
    expect(blockLeaves(first(`- ${NOTE}`))).toEqual([t(NOTE)]);
    expect(blockLeaves(first(`## ${NOTE}`))).toEqual([t(NOTE)]);
    expect(blockLeaves(first(`| ${NOTE} |\n|---|\n| ${NOTE} |`))).toEqual([t(NOTE), t(NOTE)]);
  });

  const hrefs = (segments: ReturnType<typeof segmentChatText>) => segments.flatMap((s) => (s.kind === "link" ? [s.href] : []));
  it.each([
    `**${NOTE}**`,
    `_a_${NOTE}`,
    `*a*${NOTE}`,
    `~~a~~${NOTE}`,
    `a  \n${NOTE}`,
    `a\n${NOTE}`,
    `- ${NOTE}`,
    `# ${NOTE}`,
    `**[T](${NOTE})**`,
    `[Configure \`nginx\`](${NOTE}#b-x1)`,
    `*[a*](${NOTE})`,
    `| a |\n|---|\n| ${NOTE} |`,
    `x **(${NOTE})** y`,
  ])("%j links the same as the whole text", (src) => {
    const fromTree = tree(src).blocks.flatMap((b) => blockLeaves(b.block)).flatMap((leaf) => hrefs(segmentChatText(leaf.text, ORIGIN, leaf.before)));
    expect(fromTree).toEqual(hrefs(segmentChatText(src, ORIGIN)));
  });
});

describe("parseAnswerTree: tables shown as written", () => {
  it("a body row wider than the header is the whole table as written", () => {
    const src = "| a | b |\n|---|---|\n| 1 | 2 |\n| 1 | 2 | 3 \\|";
    expect(tree(src).blocks).toEqual([{ src, block: { k: "source", text: src } }]);
  });

  it("a table inside a quote is still formatted", () => {
    expect(first("> | a | b |\n> |---|---|\n> | 1 | 2 |")).toEqual({
      k: "quote",
      children: [{ k: "table", align: [null, null], head: [[t("a")], [t("b")]], rows: [[[t("1")], [t("2")]]] }],
    });
  });

  it("a wide row inside a quote shows the quote as written", () => {
    const src = "> | a | b |\n> |---|---|\n> | 1 | 2 | HIDDEN |";
    expect(first(src)).toEqual({ k: "source", text: src });
  });

  it("a pipe after a backslash is inside a cell, also after two backslashes", () => {
    expect(first("| a |\n|---|\n| 1 \\\\| 2 |")).toEqual({ k: "table", align: [null], head: [[t("a")]], rows: [[[t("1 | 2")]]] });
    expect(first("| a |\n|---|\n| 1 \\| 2 |").k).toBe("table");
  });

  it("an empty last cell after a final pipe is not a cell", () => {
    expect(first("| a | b |\n|---|---|\n| 1 | 2 |").k).toBe("table");
    expect(first("| a | b |\n|---|---|\n1 | 2 |").k).toBe("table");
    expect(first("| a | b |\n|---|---|\n| 1 | 2 | |").k).toBe("source");
  });

  it("formats at most 5,000 table cells in one answer and shows the tables past that as written", () => {
    const table = `|${"a|".repeat(10)}\n|${"-|".repeat(10)}\n${"x\n".repeat(49)}`;
    const blocks = tree(Array.from({ length: 11 }, () => table).join("\n")).blocks;
    expect(blocks.map((b) => b.block.k)).toEqual([...Array(10).fill("table"), "source"]);
    expect(blocks[10]!.block).toEqual({ k: "source", text: table.slice(0, -1) });
    expect(tree(table).blocks[0]!.block.k).toBe("table");
  });

  it("a row with spaces after its last pipe is not wider than the header", () => {
    expect(first("| a |\n|---|\n| 1 |   ")).toEqual({ k: "table", align: [null], head: [[t("a")]], rows: [[[t("1")]]] });
  });

  it("1,000 cells are formatted and 1,001, padded cells counted, are shown as written", () => {
    const rows = (n: number, row: string) => Array.from({ length: n }, () => row).join("\n");
    expect(first(`| a |\n|---|\n${rows(999, "| 1 |")}`).k).toBe("table");
    expect(first(`| a |\n|---|\n${rows(1000, "| 1 |")}`).k).toBe("source");
    expect(first(`| a | b |\n|---|---|\n${rows(499, "| 1 |")}`).k).toBe("table");
    expect(first(`| a | b |\n|---|---|\n${rows(500, "| 1 |")}`).k).toBe("source");
  });
});

describe("parseAnswerTree: depth", () => {
  const word = (k: number) => `w${k}x`;
  const nestings: Array<[string, (d: number) => string]> = [
    ["quotes", (d) => Array.from({ length: d }, (_, k) => `${"> ".repeat(k + 1)}${word(k)}`).join("\n")],
    ["bullet lists", (d) => Array.from({ length: d }, (_, k) => `${"  ".repeat(k)}- ${word(k)}`).join("\n")],
    ["ordered lists", (d) => Array.from({ length: d }, (_, k) => `${"   ".repeat(k)}1. ${word(k)}`).join("\n")],
    ["one line of markers", (d) => `${Array.from({ length: d }, (_, k) => ["> ", "- ", "1. "][k % 3]).join("")}${word(0)}\n\n${word(1)}`],
    ["a table in nested quotes", (d) => `${"> ".repeat(d)}| ${word(0)} |\n${"> ".repeat(d)}|---|\n${"> ".repeat(d)}| ${word(1)} |`],
    ["emphasis", (d) => `${Array.from({ length: d }, (_, k) => `*${word(k)} `).join("")}end${" x*".repeat(d)}`],
    ["mixed emphasis", (d) => `${Array.from({ length: d }, (_, k) => `${["*", "**", "~~", "_"][k % 4]}${word(k)} `).join("")}end`],
  ];

  for (const [name, make] of nestings) {
    it(`${name} nested 1 to 40 deep lose no text`, () => {
      for (let d = 1; d <= 40; d++) {
        const src = make(d);
        const text = visible(src);
        for (const w of src.match(/w\d+x|end/g) ?? []) expect(text, `${name} at ${d}: ${w}`).toContain(w);
      }
    });
  }

  it("a quote nested 5 deep is formatted and one nested 20 deep is shown as written", () => {
    expect(JSON.stringify(first(`${"> ".repeat(5)}a`))).toBe(`${'{"k":"quote","children":['.repeat(5)}{"k":"p","children":[{"k":"text","text":"a"}]}${"]}".repeat(5)}`);
    expect(first(`${"> ".repeat(20)}a`)).toEqual({ k: "source", text: `${"> ".repeat(20)}a` });
  });

  it("emphasis nested 3 deep is formatted and one nested 20 deep is its run as written", () => {
    expect(first("*a *b *c* b* a*")).toEqual(p(em(t("a ", "*"), em(t("b ", "*"), em(t("c", "*")), t(" b", "*")), t(" a", "*"))));
    const deep = `${"*a ".repeat(20)}b${" a*".repeat(20)}`;
    expect(first(deep)).toEqual(p(t(deep)));
  });
});

describe("parseAnswerTree: links, images and HTML never become tokens", () => {
  const ALLOWED = new Set([
    "paragraph_open",
    "paragraph_close",
    "inline",
    "text",
    "code_inline",
    "softbreak",
    "hardbreak",
    "em_open",
    "em_close",
    "strong_open",
    "strong_close",
    "s_open",
    "s_close",
    "heading_open",
    "heading_close",
    "fence",
    "code_block",
    "hr",
    "blockquote_open",
    "blockquote_close",
    "bullet_list_open",
    "bullet_list_close",
    "ordered_list_open",
    "ordered_list_close",
    "list_item_open",
    "list_item_close",
    "table_open",
    "table_close",
    "thead_open",
    "thead_close",
    "tbody_open",
    "tbody_close",
    "tr_open",
    "tr_close",
    "th_open",
    "th_close",
    "td_open",
    "td_close",
  ]);
  const walk = (tokens: Token[]): Token[] => tokens.flatMap((tok) => [tok, ...walk(tok.children ?? [])]);
  const URL_RE = /(?:https?:|javascript:|data:|vbscript:|mailto:|www\.)[^\s)"'<>|\]]*/g;

  it.each(HOSTILE_INPUTS)("%s gives only allowed tokens and keeps every address as written", (_name, src) => {
    for (const tok of walk(createAnswerParser().parse(src, {}))) {
      expect(ALLOWED, tok.type).toContain(tok.type);
      for (const [name, value] of tok.attrs ?? []) {
        if (name === "start") expect(tok.type).toBe("ordered_list_open");
        else expect([tok.type, name, value]).toEqual([tok.type, "style", expect.stringMatching(/^text-align:(left|center|right)$/)]);
      }
    }
    const text = visible(src);
    for (const url of src.match(URL_RE) ?? []) expect(text).toContain(url);
  });

  it("the HTML rules are off as well as the html option, so neither alone lets HTML through", () => {
    const md = createAnswerParser();
    expect(md.options.html).toBe(false);
    const rules = [...md.core.ruler.__rules__, ...md.block.ruler.__rules__, ...md.inline.ruler.__rules__, ...md.inline.ruler2.__rules__];
    const off = ["link", "image", "autolink", "reference", "entity", "html_inline", "html_block", "linkify"];
    for (const name of off) {
      const found = rules.filter((r) => r.name === name);
      expect(found.length, name).toBeGreaterThan(0);
      for (const r of found) expect(r.enabled, name).toBe(false);
    }
  });

  it("an entity stays as written", () => {
    expect(first("&amp; &lt;b&gt; &#106;s &copy;")).toEqual(p(t("&amp; &lt;b&gt; &#106;s &copy;")));
  });

  // The link rule's own text form comes first for `[x](url)`, so these carry a title, an autolink or HTML to reach their rules.
  it.each([
    ["a link", '**a** [x](https://e.example/ "t")'],
    ["an image", '**a** ![x](https://e.example/i.png "t")'],
    ["an autolink", "**a** <https://e.example/>"],
    ["inline HTML", "**a** <b>x</b>"],
    ["an entity", "**a** &amp;"],
  ])("%s next to bold keeps the bold and stays text as written", (_, src) => {
    const block = parseAnswerTree(src)!.blocks[0]!.block;
    expect(block.k).toBe("p");
    const children = (block as Extract<MdBlock, { k: "p" }>).children.filter((c) => !(c.k === "text" && c.text === ""));
    expect(children).toEqual([{ k: "strong", children: [{ k: "text", text: "a", before: "*" }] }, { k: "text", text: src.slice("**a**".length), before: "*" }]);
  });

  it("an HTML block keeps the Markdown between its tags formatted", () => {
    const block = parseAnswerTree("<div>\n**x**\n</div>")!.blocks[0]!.block;
    expect(JSON.stringify(block)).toContain('{"k":"strong","children":[{"k":"text","text":"x"');
  });

  it("a reference definition stays a paragraph of text", () => {
    const tree = parseAnswerTree("**a** [x][1]\n\n[1]: https://e.example/")!;
    expect(tree.blocks.map((b) => b.src)).toEqual(["**a** [x][1]", "[1]: https://e.example/"]);
  });

  it("an address on its own stays text", () => {
    expect(first("https://e.example/ www.e.example a@e.example")).toEqual(p(t("https://e.example/ www.e.example a@e.example")));
  });
});

describe("parseAnswerTree: source text", () => {
  it("line ends are normalised as the parser does", () => {
    expect(tree("a\r\nb\r\n\r\nc\rd").blocks.map((b) => b.src)).toEqual(["a\nb", "c\nd"]);
    expect(first("| a |\r\n|---|\r\n| 1 | 2 |")).toEqual({ k: "source", text: "| a |\n|---|\n| 1 | 2 |" });
  });

  it("a NUL is U+FFFD in the source and the text", () => {
    expect(tree("a\0b")).toEqual({ blocks: [{ src: "a\uFFFDb", block: p(t("a\uFFFDb")) }] });
  });

  it("an empty answer has no blocks", () => {
    expect(tree("")).toEqual({ blocks: [] });
    expect(tree("\n\n  \n")).toEqual({ blocks: [] });
  });

  it("a parser that throws gives null", () => {
    const md = createAnswerParser();
    md.block.ruler.before("paragraph", "test_throw", () => {
      throw new Error("test");
    });
    expect(parseAnswerTree("a", md)).toBeNull();
  });
});

describe("parseAnswerTree: unfinished text while streaming", () => {
  const FIXTURES = [
    `## Steps\n\nSee [Configure \`nginx\`](${NOTE}#b-x1) and **(${NOTE})**.\n\n1. first *step*\n2. second ~~old~~ new\n   - nested \`code\`\n\n> quoted **bold\n> still**\n\n---\n\nend  \nbreak`,
    `| Name | Value |\n|:-----|------:|\n| **a** | \`1\` |\n| [b](${NOTE}) | 2 \\| 3 |\n\nAfter the table.\n\n| x |\n|---|\n| 1 | 2 |`,
    "```ts\nconst a = `x`;\n\n```\n\n    indented\n\n- [x] a\n- [ ] b\n\n  > in a list\n\n<div>\n*html*\n</div>\n\n&amp; [r][1]\n\n[1]: https://e.example/",
  ];

  it.each(FIXTURES.map((f, i) => [i + 1, f] as const))("every prefix of fixture %i parses", (_i, fixture) => {
    for (let n = 0; n <= fixture.length; n++) expect(parseAnswerTree(fixture.slice(0, n)), String(n)).not.toBeNull();
  });
});

describe("parseAnswerTree: time", () => {
  const N = 40_000;
  const fit = (unit: string, pre = "", post = "") => pre + unit.repeat(Math.floor((N - pre.length - post.length) / unit.length)) + post;
  const padded = (cols: number) => fit("x\n", `|${"a|".repeat(cols)}\n|${"-|".repeat(cols)}\n`);
  const FAMILIES: Array<[string, () => string]> = [
    ["an ordinary answer", () => fit(`## Heading\n\nSome **bold** text with \`code\` and a [link](${NOTE}#b-x1).\n\n- item one\n- item *two*\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n\`\`\`js\nconst x = 1;\n\`\`\`\n\n`)],
    ["[a]( repeated", () => fit("[a](")],
    ["[a](b repeated", () => fit("[a](b")],
    ["![a]( repeated", () => fit("![a](")],
    ["[]( repeated", () => fit("[](")],
    ["nested emphasis", () => `${"*a ".repeat(6666)}b${" a*".repeat(6666)}`],
    ["> repeated", () => ">".repeat(N - 2)],
    ["- repeated", () => "- ".repeat(19_999)],
    ["1. repeated", () => fit("1. ")],
    ["lists nested by indentation", () => fit(Array.from({ length: 40 }, (_, i) => `${" ".repeat(i)}- a\n`).join(""))],
    ["a row wider than the header", () => fit("| 1 | 2 | 3 |\n", "| a |\n|---|\n")],
    ["a 4,000-row table", () => fit("|a|b|\n", "|a|b|\n|-|-|\n")],
    ["padded tables, 20 columns", () => padded(20)],
    ["padded tables, 300 columns", () => padded(300)],
    ["padded tables, 3,000 columns", () => padded(3000)],
    ["repeated padded tables", () => fit(`|${"a|".repeat(300)}\n|${"-|".repeat(300)}\n${"x\n".repeat(220)}\n`)],
    ["[ repeated", () => "[".repeat(N)],
    ["[[[…a…]]]", () => `${"[".repeat(N / 2 - 1)}a${"]".repeat(N / 2)}`],
    ["[a] repeated", () => fit("[a]")],
    ["unclosed backtick runs", () => Array.from({ length: 280 }, (_, i) => `${"`".repeat(i + 1)}a`).join("")],
    ["`a repeated", () => fit("`a ")],
    ["* repeated", () => "*".repeat(N)],
    ["_ repeated", () => "_".repeat(N)],
    ["**a repeated", () => fit("**a")],
    ["*_ repeated", () => fit("*_")],
    ["mixed delimiters", () => fit("*a **b _a __a ")],
    ["< repeated", () => "<".repeat(N)],
    ["<a  repeated", () => fit("<a ")],
    ["<http:// repeated", () => fit("<http://")],
    ["reference definitions and uses", () => fit("[a]: /x\n[a] [b][a]\n")],
    ["| repeated", () => "|".repeat(N)],
    ["a pipe-only table", () => fit("|\n", "|a|\n|-|\n")],
    ["-\\n repeated", () => fit("-\n")],
  ];

  it.each(FAMILIES)("%s at 40,000 characters parses in under 500 ms", (_name, make) => {
    const src = make();
    expect(src.length).toBeGreaterThan(N * 0.95);
    expect(src.length).toBeLessThanOrEqual(N);
    parseAnswerTree(src);
    const t0 = performance.now();
    const result = parseAnswerTree(src);
    const ms = performance.now() - t0;
    expect(result).not.toBeNull();
    expect(ms).toBeLessThan(500);
  });
});

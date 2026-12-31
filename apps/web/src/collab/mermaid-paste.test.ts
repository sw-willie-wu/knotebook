import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CB, H, P, mountEditor, row, shape, type AnyEditor } from "@/test/columns-fixtures";
import { attachTestElementRenderer } from "@/test/element-renderer";
import { replaceBlocksKeepColumns } from "./columns/keep-columns";
import { FRAME_HTML_MAX_BYTES, fenceDisplayMath } from "@knotebook/shared";
import { collectBlockIds, convertPastedMermaidBlocks, emptyParagraphCaretId, findPastedFenceBlocks } from "./mermaid-paste";

// Mermaid-only view of findPastedFenceBlocks, so the pre-existing mermaid cases below keep their original assertions.
const findPastedMermaidCodeBlocks = (document: Parameters<typeof findPastedFenceBlocks>[0], ids: Set<string>) =>
  findPastedFenceBlocks(document, ids)
    .filter((t) => t.block.type === "mermaid")
    .map((t) => ({ id: t.id, code: t.block.props.code! }));

// Wrapped in a spy that calls through to the real implementation; not automock, which would turn the real-editor conversion into a no-op.
vi.mock("./columns/keep-columns", async (importOriginal) => {
  const m = await importOriginal<typeof import("./columns/keep-columns")>();
  return { ...m, replaceBlocksKeepColumns: vi.fn(m.replaceBlocksKeepColumns) };
});
beforeEach(() => {
  vi.mocked(replaceBlocksKeepColumns).mockReset(); // Not an arrow returning it: a function returned from beforeEach runs as teardown; mockReset also clears the mockImplementationOnce queue and restores the wrapped original
});

interface TestBlock {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: TestBlock[];
}

function codeBlock(id: string, language: string, text: string, children: TestBlock[] = []): TestBlock {
  return { id, type: "codeBlock", props: { language }, content: [{ type: "text", text }], children };
}
function paragraph(id: string, children: TestBlock[] = []): TestBlock {
  return { id, type: "paragraph", props: {}, content: [{ type: "text", text: "hi" }], children };
}

describe("collectBlockIds", () => {
  it("includes nested children", () => {
    const doc = [paragraph("a", [paragraph("a1"), codeBlock("a2", "ts", "x")]), paragraph("b")];
    expect(collectBlockIds(doc)).toEqual(new Set(["a", "a1", "a2", "b"]));
  });

  it("empty document gives an empty set", () => {
    expect(collectBlockIds([])).toEqual(new Set());
  });
});

describe("findPastedMermaidCodeBlocks", () => {
  it("picks only code blocks that are **newly inserted** and have language mermaid", () => {
    const before = new Set(["old"]);
    const doc = [codeBlock("old", "mermaid", "graph TD; A-->B;"), codeBlock("new", "mermaid", "graph LR; X-->Y;")];
    expect(findPastedMermaidCodeBlocks(doc, before)).toEqual([{ id: "new", code: "graph LR; X-->Y;" }]);
  });

  it("an existing mermaid code block must not be touched", () => {
    // The module's key invariant: a user may deliberately turn a diagram back into code and keep it, and pasting elsewhere later must not convert it into a diagram again. So the decision is bounded by "newly inserted this time" and can't scan the whole document.
    const doc = [codeBlock("kept-as-code", "mermaid", "graph TD; A-->B;")];
    expect(findPastedMermaidCodeBlocks(doc, collectBlockIds(doc))).toEqual([]);
  });

  it("code blocks of other languages are untouched", () => {
    expect(findPastedFenceBlocks([codeBlock("n", "ts", "const a = 1;")], new Set())).toEqual([]);
  });

  it("code blocks with no language set are untouched", () => {
    const block = { id: "n", type: "codeBlock", props: {}, content: [{ type: "text", text: "x" }], children: [] };
    expect(findPastedMermaidCodeBlocks([block], new Set())).toEqual([]);
  });

  it("a mermaid code block with blank content is untouched (no empty diagram is made)", () => {
    expect(findPastedMermaidCodeBlocks([codeBlock("n", "mermaid", "  \n ")], new Set())).toEqual([]);
  });

  it("ones inside nested children are found too", () => {
    const doc = [paragraph("p", [codeBlock("deep", "mermaid", "graph TD; A-->B;")])];
    expect(findPastedMermaidCodeBlocks(doc, new Set())).toEqual([{ id: "deep", code: "graph TD; A-->B;" }]);
  });

  it("matches mermaid language case-insensitively (#590)", () => {
    const doc = [
      codeBlock("a", "Mermaid", "graph TD; A-->B;"),
      codeBlock("b", "MERMAID", "graph LR; X-->Y;"),
    ];
    expect(findPastedMermaidCodeBlocks(doc, new Set())).toEqual([
      { id: "b", code: "graph LR; X-->Y;" },
      { id: "a", code: "graph TD; A-->B;" },
    ]);
  });

  it("keeps the source's line breaks and indentation", () => {
    const source = "graph TD\n  A-->B\n  B-->C";
    expect(findPastedMermaidCodeBlocks([codeBlock("n", "mermaid", source)], new Set())).toEqual([
      { id: "n", code: source },
    ]);
  });
});

describe("convertPastedMermaidBlocks (mermaid)", () => {
  // The fake editor's `transact` doesn't run the callback: the helper calls through to the real implementation but doesn't touch the document; assertions are made on the helper's spy.
  it("replaces the found code blocks with mermaid blocks", () => {
    const doc = [codeBlock("new", "mermaid", "graph TD; A-->B;")];
    const editor = { document: doc, transact: vi.fn() };
    const count = convertPastedMermaidBlocks(editor, new Set());
    expect(count).toBe(1);
    expect(vi.mocked(replaceBlocksKeepColumns)).toHaveBeenCalledWith(editor, ["new"], [{ type: "mermaid", props: { code: "graph TD; A-->B;" } }]);
  });

  it("with nothing to convert the editor isn't touched at all", () => {
    const editor = { document: [paragraph("p")], transact: vi.fn() };
    expect(convertPastedMermaidBlocks(editor, new Set())).toBe(0);
    expect(vi.mocked(replaceBlocksKeepColumns)).not.toHaveBeenCalled();
  });

  it("an error thrown by the replacement doesn't propagate (the paste has already completed, and a failed conversion mustn't make the whole paste look broken)", () => {
    vi.mocked(replaceBlocksKeepColumns).mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const doc = [codeBlock("new", "mermaid", "graph TD; A-->B;")];
    expect(() => convertPastedMermaidBlocks({ document: doc, transact: vi.fn() }, new Set())).not.toThrow();
  });

  it("several are converted together, replaced one by one (one failure doesn't affect the others)", () => {
    vi.mocked(replaceBlocksKeepColumns).mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const doc = [codeBlock("a", "mermaid", "graph TD; A-->B;"), codeBlock("b", "mermaid", "graph LR; X-->Y;")];
    convertPastedMermaidBlocks({ document: doc, transact: vi.fn() }, new Set());
    expect(vi.mocked(replaceBlocksKeepColumns)).toHaveBeenCalledTimes(2);
  });

  describe("real editor", () => {
    let destroy: (() => void) | undefined;
    afterEach(() => destroy?.());

    // The other column in the row is empty: core's fixColumnList deletes all empty columns and flattens a row left with one column; removals triggered by code don't take that path.
    it("the only block in a column is a ```mermaid codeBlock -> converted to mermaid, the row still has two columns", () => {
      const m = mountEditor([
        P("x", "x"),
        row([[{ ...CB("m", "graph TD; A-->B;"), props: { language: "mermaid" } }], [P("", "e")]], "r"),
        P("z", "z"),
      ]);
      destroy = m.destroy;
      const editor: AnyEditor = m.editor;
      expect(convertPastedMermaidBlocks(editor, new Set(["x", "r", "rc0", "rc1", "e", "z"]))).toBe(1);
      expect(shape(editor)).toBe("paragraph:x  ROW[COL(mermaid) | COL(paragraph)]  paragraph:z");
    });
  });
});

describe("findPastedFenceBlocks", () => {
  it("a newly inserted math code block becomes a math target with the tex verbatim", () => {
    const tex = "\\frac{a_1}{b_1}\n  + x_2";
    expect(findPastedFenceBlocks([codeBlock("new", "math", tex)], new Set())).toEqual([{ id: "new", block: { type: "math", props: { tex } } }]);
  });

  it("a newly inserted mermaid code block becomes a mermaid target in the same scan", () => {
    const doc = [codeBlock("a", "mermaid", "graph TD; A-->B;"), codeBlock("b", "math", "x")];
    expect(findPastedFenceBlocks(doc, new Set()).map((t) => t.block.type).sort()).toEqual(["math", "mermaid"]);
  });

  it.each(["Math", "MATH", " math "])("matches the math language %j case-insensitively, like mermaid (#590)", (language) => {
    expect(findPastedFenceBlocks([codeBlock("n", language, "x")], new Set())).toEqual([{ id: "n", block: { type: "math", props: { tex: "x" } } }]);
  });

  it.each(["latex", "tex", "LaTeX", "mathematica", "mathx", "math-foo"])("a newly inserted %s code block is left alone", (language) => {
    expect(findPastedFenceBlocks([codeBlock("n", language, "x")], new Set())).toEqual([]);
  });

  it("a math code block that existed before the paste is not converted (only the newly inserted ones are)", () => {
    const doc = [codeBlock("kept-as-code", "math", "x^2"), codeBlock("new", "math", "y^2")];
    expect(findPastedFenceBlocks(doc, new Set(["kept-as-code"]))).toEqual([{ id: "new", block: { type: "math", props: { tex: "y^2" } } }]);
  });

  it("a math code block with blank content is untouched", () => {
    expect(findPastedFenceBlocks([codeBlock("n", "math", " \n ")], new Set())).toEqual([]);
  });

  it("a math code block nested in children is found", () => {
    expect(findPastedFenceBlocks([paragraph("p", [codeBlock("deep", "math", "x")])], new Set())).toEqual([
      { id: "deep", block: { type: "math", props: { tex: "x" } } },
    ]);
  });
});

describe("convertPastedMermaidBlocks", () => {
  it("replaces a pasted math code block with a math block through replaceBlocksKeepColumns", () => {
    const editor = { document: [codeBlock("new", "math", "E=mc^2")], transact: vi.fn() };
    expect(convertPastedMermaidBlocks(editor, new Set())).toBe(1);
    expect(vi.mocked(replaceBlocksKeepColumns)).toHaveBeenCalledWith(editor, ["new"], [{ type: "math", props: { tex: "E=mc^2" } }]);
  });

  it("a pasted latex code block is not replaced", () => {
    const editor = { document: [codeBlock("new", "latex", "E=mc^2")], transact: vi.fn() };
    expect(convertPastedMermaidBlocks(editor, new Set())).toBe(0);
    expect(vi.mocked(replaceBlocksKeepColumns)).not.toHaveBeenCalled();
  });

  describe("real editor", () => {
    let destroy: (() => void) | undefined;
    afterEach(() => destroy?.());

    it("the only block in a column is a ```math codeBlock -> converted to math, the row still has two columns", () => {
      const m = mountEditor([
        P("x", "x"),
        row([[{ ...CB("m", "E=mc^2"), props: { language: "math" } }], [P("", "e")]], "r"),
        P("z", "z"),
      ]);
      destroy = m.destroy;
      const editor: AnyEditor = m.editor;
      expect(convertPastedMermaidBlocks(editor, new Set(["x", "r", "rc0", "rc1", "e", "z"]))).toBe(1);
      expect(shape(editor)).toBe("paragraph:x  ROW[COL(math) | COL(paragraph)]  paragraph:z");
    });

    // Real paste -> real parse -> conversion (the fake-editor paste tests don't run BlockNote's own HTML and markdown parsing).
    describe.each([
      ["pasteHTML", (e: AnyEditor, lang: string) => e.pasteHTML(`<pre><code class="language-${lang}">E=mc^2</code></pre>`)],
      ["pasteMarkdown", (e: AnyEditor, lang: string) => e.pasteMarkdown("```" + lang + "\nE=mc^2\n```")],
    ] as const)("%s", (_name, paste) => {
      const pasted = (lang: string): { converted: number; types: string[] } => {
        const m = mountEditor([P("x", "x"), P("", "e")]);
        destroy = m.destroy;
        const editor: AnyEditor = m.editor;
        editor.setTextCursorPosition("e", "end");
        const before = collectBlockIds(editor.document);
        paste(editor, lang);
        const converted = convertPastedMermaidBlocks(editor, before);
        return { converted, types: editor.document.map((b) => b.type) };
      };

      it.each(["math", "Math", "MATH"])("a %s fence is converted to a math block", (lang) => {
        const r = pasted(lang);
        expect(r.converted).toBe(1);
        expect(r.types).toContain("math");
      });

      it.each(["latex", "mathx"])("a %s fence stays a code block", (lang) => {
        const r = pasted(lang);
        expect(r.converted).toBe(0);
        expect(r.types).toContain("codeBlock");
        expect(r.types).not.toContain("math");
      });
    });
  });
});

describe("findPastedFenceBlocks: a standalone $$ paragraph", () => {
  const para = (id: string, text: string, extra: Partial<TestBlock> = {}): TestBlock => ({
    id,
    type: "paragraph",
    props: {},
    content: [{ type: "text", text, styles: {} }],
    children: [],
    ...extra,
  });

  it("a newly inserted paragraph holding only $$tex$$ becomes a math target with the tex verbatim", () => {
    expect(findPastedFenceBlocks([para("new", "$$\\frac{a_1}{b_1}$$")], new Set())).toEqual([
      { id: "new", block: { type: "math", props: { tex: "\\frac{a_1}{b_1}" } } },
    ]);
  });

  it("the multi-line form (newlines inside one text node) is converted too", () => {
    expect(findPastedFenceBlocks([para("new", "$$\nx_1\n$$")], new Set())).toEqual([
      { id: "new", block: { type: "math", props: { tex: "x_1" } } },
    ]);
  });

  it("a paragraph that existed before the paste is not converted", () => {
    expect(findPastedFenceBlocks([para("old", "$$x$$")], new Set(["old"]))).toEqual([]);
  });

  it("the empty caret paragraph id passed in makes that pre-existing paragraph a candidate; any other pre-existing one stays out", () => {
    const doc = [para("caret", "$$x$$"), para("other", "$$y$$")];
    const ids = new Set(["caret", "other"]);
    expect(findPastedFenceBlocks(doc, ids, "caret").map((t) => t.id)).toEqual(["caret"]);
    expect(findPastedFenceBlocks(doc, ids, null)).toEqual([]);
  });

  it("the caret exemption applies to paragraphs only, and still needs the formula rule", () => {
    expect(findPastedFenceBlocks([{ ...para("caret", "$$x$$"), type: "heading" }], new Set(["caret"]), "caret")).toEqual([]);
    expect(findPastedFenceBlocks([para("caret", "$$x$$ and more")], new Set(["caret"]), "caret")).toEqual([]);
  });

  it.each([
    ["italic", { italic: true }],
    ["bold", { bold: true }],
    ["code", { code: true }],
  ])("a %s-styled text is not converted (markdown may already have eaten characters)", (_n, styles) => {
    const block = para("n", "", { content: [{ type: "text", text: "$$x$$", styles }] });
    expect(findPastedFenceBlocks([block], new Set())).toEqual([]);
  });

  it("a paragraph with a link, a wikilink or several text runs is not converted", () => {
    const link = { type: "link", href: "https://example.com", content: [{ type: "text", text: "$$x$$", styles: {} }] };
    const wiki = { type: "wikilink", props: { targetNoteId: "x", snapshotTitle: "t", label: "", anchorBlockId: "" } };
    const run = (t: string) => ({ type: "text", text: t, styles: {} });
    expect(findPastedFenceBlocks([para("a", "", { content: [link] })], new Set())).toEqual([]);
    expect(findPastedFenceBlocks([para("b", "", { content: [run("$$x"), wiki, run("$$")] })], new Set())).toEqual([]);
    expect(findPastedFenceBlocks([para("c", "", { content: [run("$$x"), run("$$")] })], new Set())).toEqual([]);
  });

  it("a paragraph with nested children is not converted (replacing it would drop them)", () => {
    expect(findPastedFenceBlocks([para("n", "$$x$$", { children: [para("kid", "child")] })], new Set())).toEqual([]);
  });

  it("a heading or list item holding $$x$$ is not converted", () => {
    expect(findPastedFenceBlocks([{ ...para("h", "$$x$$"), type: "heading" }], new Set())).toEqual([]);
    expect(findPastedFenceBlocks([{ ...para("l", "$$x$$"), type: "bulletListItem" }], new Set())).toEqual([]);
  });

  it.each(["答案是 $$x$$ 喔", "$5", "$x$", "$5$", "$$", "$$$$", "$$x", "$$a$$ $$b$$", "$$\n\n$$"])("the text %j is not converted", (text) => {
    expect(findPastedFenceBlocks([para("n", text)], new Set())).toEqual([]);
  });

  // known gap: the pasted HTML <p>$$</p><p>x</p><p>$$</p> arrives as three paragraphs and no single block holds the formula.
  // Whoever fixes it must change findPastedFenceBlocks to look at runs of sibling paragraphs and update this test.
  it("known gap: a formula split over three paragraphs is not converted", () => {
    expect(findPastedFenceBlocks([para("a", "$$"), para("b", "x"), para("c", "$$")], new Set())).toEqual([]);
  });

  // Both layers must read the one rule in shared; the string layer is what import / MCP / AI use.
  it.each([
    "$$x$$",
    "  $$ x_1 $$  ",
    "$$\na_1\n$$",
    "$$\n\n$$",
    "$$a$$ and $$b$$",
    "答案 $$x$$",
    "$5",
    "$$$x$$$",
    "$$\n```\nx\n```\n$$",
    "$$$$",
  ])("string layer and blocks layer agree on %j", (text) => {
    const viaString = fenceDisplayMath(text);
    const converted = viaString !== text;
    const targets = findPastedFenceBlocks([para("n", text)], new Set());
    expect(targets.length).toBe(converted ? 1 : 0);
    // The string layer writes the fence at the `$$` line's indentation (so a formula under a list item stays in it); the tex is the same.
    // A body of one indented line is not listed: the fence keeps its spaces and `fenceBlockFor` drops them, see the paragraph-route test below.
    const pad = " ".repeat(text.length - text.trimStart().length);
    if (converted) expect(viaString).toBe(`${pad}\`\`\`math\n${pad}${targets[0]!.block.props.tex ?? ""}\n${pad}\`\`\``);
  });

  // The paragraph route (HTML paste) must end with the same tex as the fence route (Markdown), which the real-editor case
  // "the three-line form with one indented body line" below checks: a body of one line has no spaces or tabs before it.
  it("the three-line form with one indented body line has no indentation in its tex on the paragraph route", () => {
    expect(findPastedFenceBlocks([para("n", "$$\n  x_1\n$$")], new Set())).toEqual([{ id: "n", block: { type: "math", props: { tex: "x_1" } } }]);
    expect(findPastedFenceBlocks([para("n", "$$\n  a\n  b\n$$")], new Set())).toEqual([{ id: "n", block: { type: "math", props: { tex: "  a\n  b" } } }]);
  });

  // #338 review: the markdown paste runs the string rule and then the same block scan as HTML paste, so a $$ that markdown itself unwraps
  // (an escaped \$\$) must not be turned into a formula by the block scan afterwards. Same steps as `createMarkdownPasteHandler`.
  describe("real editor: pasted markdown that must stay text", () => {
    let destroy: (() => void) | undefined;
    afterEach(() => destroy?.());

    const pasteMd = (markdown: string): { converted: number; types: string[]; text: string } => {
      const m = mountEditor([P("x", "x"), P("", "e")]);
      destroy = m.destroy;
      const editor: AnyEditor = m.editor;
      editor.setTextCursorPosition("e", "end");
      const before = collectBlockIds(editor.document);
      const caret = emptyParagraphCaretId(editor);
      editor.pasteMarkdown(fenceDisplayMath(markdown, { leaveFirstBlock: caret === null, leaveLastBlock: false }));
      const converted = convertPastedMermaidBlocks(editor, before, caret, { dollarParagraphs: false });
      const text = editor.document.flatMap((b) => (Array.isArray(b.content) ? b.content : [])).map((c) => (c as { text?: string }).text ?? "").join("|");
      return { converted, types: editor.document.map((b) => b.type), text };
    };

    it.each([
      // BlockNote has no indented code block: the line arrives as a plain paragraph, unindented.
      ["a $$ in a four-space indented code block", "intro\n\n    $$x$$\n", "$$x$$"],
      ["the indented $$ alone in an empty paragraph", "    $$x$$\n", "$$x$$"],
      ["a paragraph that is only inline code `$$x$$`", "intro\n\n`$$x$$`\n", "$$x$$"],
      // BlockNote keeps the backslashes of an escaped $ in pasted markdown.
      ["escaped \\$\\$x\\$\\$", "intro\n\n\\$\\$x\\$\\$\n", "\\$\\$x\\$\\$"],
      ["escaped and alone in an empty paragraph", "\\$\\$x\\$\\$\n", "\\$\\$x\\$\\$"],
    ])("%s stays text", (_name, markdown, kept) => {
      const r = pasteMd(markdown);
      expect(r.converted).toBe(0);
      expect(r.types).not.toContain("math");
      expect(r.text.split("|")).toContain(kept);
    });

    it.each([
      ["after other text", "intro\n\n$$x_1$$\n"],
      ["alone in an empty paragraph", "$$x_1$$\n"],
    ])("control: an unescaped $$ paragraph %s still becomes a formula", (_name, markdown) => {
      const r = pasteMd(markdown);
      expect(r.converted).toBe(1);
      expect(r.types).toContain("math");
    });

    // #681 review: the fence is written at the `$$` line's indentation, so the formula is parsed as part of the list item and the block scan finds it among the item's children.
    it("a $$ paragraph on a list item's continuation line becomes a formula inside the item, and the list is not split", () => {
      const m = mountEditor([P("x", "x"), P("", "e")]);
      destroy = m.destroy;
      const editor: AnyEditor = m.editor;
      editor.setTextCursorPosition("e", "end");
      const before = collectBlockIds(editor.document);
      const caret = emptyParagraphCaretId(editor);
      editor.pasteMarkdown(fenceDisplayMath("intro\n\n1. Compute the mean:\n\n   $$\\mu_1 = x_1$$\n\n   more\n\n2. Next step\n", { leaveFirstBlock: caret === null, leaveLastBlock: false }));
      expect(convertPastedMermaidBlocks(editor, before, caret, { dollarParagraphs: false })).toBe(1);
      type Node = { type: string; props: Record<string, unknown>; children?: Node[] };
      const tree = (blocks: Node[]): unknown[] => blocks.map((b) => [b.type === "math" ? `math ${String(b.props.tex)}` : b.type, ...(b.children?.length ? [tree(b.children)] : [])]);
      const items = tree(editor.document as Node[]).filter((node) => (node as unknown[])[0] === "numberedListItem");
      expect(items).toEqual([["numberedListItem", [["math \\mu_1 = x_1"], ["paragraph"]]], ["numberedListItem"]]);
    });

    it.each([
      ["two spaces", "intro\n\n  $$x_1$$\n\noutro\n"],
      ["three spaces", "intro\n\n   $$x_1$$\n\noutro\n"],
      ["the three-line form with one indented body line", "intro\n\n$$\n  x_1\n$$\n\noutro\n"],
    ])("an indented $$ paragraph outside a list (%s) becomes a formula without the indentation in its tex", (_name, markdown) => {
      const m = mountEditor([P("x", "x"), P("", "e")]);
      destroy = m.destroy;
      const editor: AnyEditor = m.editor;
      editor.setTextCursorPosition("e", "end");
      const before = collectBlockIds(editor.document);
      const caret = emptyParagraphCaretId(editor);
      editor.pasteMarkdown(fenceDisplayMath(markdown, { leaveFirstBlock: caret === null, leaveLastBlock: false }));
      expect(convertPastedMermaidBlocks(editor, before, caret, { dollarParagraphs: false })).toBe(1);
      expect(editor.document.filter((b) => b.type === "math").map((b) => (b.props as Record<string, unknown>).tex)).toEqual(["x_1"]);
    });
  });

  describe("real editor: pasted HTML", () => {
    let destroy: (() => void) | undefined;
    afterEach(() => destroy?.());

    const pasteHtml = (html: string, target: Parameters<typeof mountEditor>[0] = [P("x", "x"), P("", "e")]): { converted: number; blocks: Array<{ type: string; props: Record<string, unknown> }> } => {
      const m = mountEditor(target);
      destroy = m.destroy;
      const editor: AnyEditor = m.editor;
      editor.setTextCursorPosition("e", "end");
      const before = collectBlockIds(editor.document);
      const caret = emptyParagraphCaretId(editor);
      editor.pasteHTML(html);
      const converted = convertPastedMermaidBlocks(editor, before, caret);
      return { converted, blocks: editor.document.map((b) => ({ type: b.type, props: b.props as Record<string, unknown> })) };
    };

    it("a second pasted paragraph holding $$tex$$ becomes a math block with underscores intact", () => {
      const r = pasteHtml("<p>intro</p><p>$$\\frac{a_1}{b_1}$$</p>");
      expect(r.converted).toBe(1);
      expect(r.blocks.find((b) => b.type === "math")?.props).toEqual({ tex: "\\frac{a_1}{b_1}" });
    });

    it("a second pasted paragraph in the <br> multi-line form becomes a math block", () => {
      const r = pasteHtml("<p>intro</p><p>$$<br>x_1<br>$$</p>");
      expect(r.converted).toBe(1);
      expect(r.blocks.find((b) => b.type === "math")?.props).toEqual({ tex: "x_1" });
    });

    // BlockNote merges the first pasted paragraph into the block under the caret (same id), so that block counts only when it was an empty paragraph before the paste.
    it("a single pasted <p>$$tex$$</p> into an empty paragraph becomes the math block in its place", () => {
      const r = pasteHtml("<p>$$\\frac{a_1}{b_1}$$</p>");
      expect(r.converted).toBe(1);
      expect(r.blocks.map((b) => b.type)).toEqual(["paragraph", "math"]);
      expect(r.blocks[1]!.props).toEqual({ tex: "\\frac{a_1}{b_1}" });
    });

    it("the empty caret paragraph in the middle: the blocks after it are untouched", () => {
      const r = pasteHtml("<p>$$a_1$$</p>", [P("x", "x"), P("", "e"), P("tail", "t")]);
      expect(r.converted).toBe(1);
      expect(r.blocks.map((b) => b.type)).toEqual(["paragraph", "math", "paragraph"]);
    });

    it("a caret paragraph that already had text is not converted (the typed text is never touched)", () => {
      const r = pasteHtml("<p>$$a_1$$</p>", [P("x", "x"), P("abc", "e")]);
      expect(r.converted).toBe(0);
      expect(r.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
    });

    it("typed text that the paste completes into a formula is not converted (the caret paragraph was not empty)", () => {
      const r = pasteHtml("<p>a_1$$</p>", [P("x", "x"), P("$$", "e")]);
      expect(r.converted).toBe(0);
      expect(r.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
    });

    it("an empty heading under the caret is not converted", () => {
      const r = pasteHtml("<p>$$a_1$$</p>", [P("x", "x"), H("", "e")]);
      expect(r.converted).toBe(0);
      expect(r.blocks.map((b) => b.type)).not.toContain("math");
    });

    it("an empty list item under the caret is not converted", () => {
      const r = pasteHtml("<p>$$a_1$$</p>", [P("x", "x"), { id: "e", type: "bulletListItem", content: [] }]);
      expect(r.converted).toBe(0);
      expect(r.blocks.map((b) => b.type)).not.toContain("math");
    });

    it("an empty paragraph with a nested child is not converted", () => {
      const r = pasteHtml("<p>$$a_1$$</p>", [P("x", "x"), { ...P("", "e"), children: [P("kid", "k")] }]);
      expect(r.converted).toBe(0);
      expect(r.blocks.map((b) => b.type)).not.toContain("math");
    });

    it("an empty caret paragraph receiving something that is not a standalone formula is not converted", () => {
      expect(pasteHtml("<p>答案是 $$x$$ 喔</p>").converted).toBe(0);
      expect(pasteHtml("<p>$5</p>").converted).toBe(0);
    });

    it.each(["<p>答案是 $$x$$ 喔</p>", "<p>$5</p>", "<p>$x$</p>", "<p><em>$$x$$</em></p>", "<p><strong>$$x$$</strong></p>", "<p>$$</p><p>x</p><p>$$</p>"])(
      "%s is not converted",
      (html) => {
        const r = pasteHtml(html);
        expect(r.converted).toBe(0);
        expect(r.blocks.map((b) => b.type)).not.toContain("math");
      },
    );
  });
});

describe("pasted frames", () => {
  let destroy: (() => void) | undefined;
  afterEach(() => destroy?.());

  const SOURCE = "<p>hi</p>";
  const OVER_CAP = "x".repeat(FRAME_HTML_MAX_BYTES + 1);
  const AT_CAP = "x".repeat(FRAME_HTML_MAX_BYTES);
  const frameBlock = (id: string, html: string): TestBlock => ({ id, type: "frame", props: { html, height: 320 }, children: [] });

  it("pasted frame fence becomes a frame", () => {
    expect(findPastedFenceBlocks([codeBlock("n", "frame", SOURCE)], new Set())).toEqual([{ id: "n", block: { type: "frame", props: { html: SOURCE } } }]);
  });

  it.each(["Frame", "FRAME", " frame "])("the language %j matches case-insensitively", (language) => {
    expect(findPastedFenceBlocks([codeBlock("n", language, SOURCE)], new Set())[0]?.block.type).toBe("frame");
  });

  it.each(["html", "iframe", "framed"])("a pasted %s code block is left alone", (language) => {
    expect(findPastedFenceBlocks([codeBlock("n", language, SOURCE)], new Set())).toEqual([]);
  });

  it("pasted over-cap frame fence stays a code block", () => {
    expect(findPastedFenceBlocks([codeBlock("n", "frame", OVER_CAP)], new Set())).toEqual([]);
  });

  it("pasted at-cap frame fence becomes a frame", () => {
    expect(findPastedFenceBlocks([codeBlock("n", "frame", AT_CAP)], new Set())[0]?.block.type).toBe("frame");
  });

  it("pasted over-cap editor-internal frame becomes a frame code block with its source", () => {
    const found = findPastedFenceBlocks([frameBlock("n", OVER_CAP)], new Set());
    expect(found).toEqual([{ id: "n", block: { type: "codeBlock", props: { language: "frame" }, content: OVER_CAP } }]);
  });

  it("pasted at-cap frame block stays a frame", () => {
    expect(findPastedFenceBlocks([frameBlock("n", AT_CAP)], new Set())).toEqual([]);
  });

  it("an over-cap frame that was already in the note is not touched", () => {
    expect(findPastedFenceBlocks([frameBlock("old", OVER_CAP)], new Set(["old"]))).toEqual([]);
  });

  it("an over-cap frame nested in children is found", () => {
    expect(findPastedFenceBlocks([paragraph("p", [frameBlock("deep", OVER_CAP)])], new Set(["p"])).map((t) => t.id)).toEqual(["deep"]);
  });

  describe("real editor", () => {
    const paste = (apply: (editor: AnyEditor) => void): { converted: number; blocks: Array<{ type: string; props: Record<string, unknown>; content: unknown }> } => {
      const m = mountEditor([P("x", "x"), P("", "e")]);
      destroy = m.destroy;
      const editor: AnyEditor = m.editor;
      attachTestElementRenderer(editor);
      editor.setTextCursorPosition("e", "end");
      const before = collectBlockIds(editor.document);
      apply(editor);
      const converted = convertPastedMermaidBlocks(editor, before, emptyParagraphCaretId(editor));
      return { converted, blocks: editor.document.map((b) => ({ type: b.type, props: b.props as Record<string, unknown>, content: b.content })) };
    };
    // The copy of a frame block as the editor itself writes it, so the paste goes through the real parse rule.
    const pasteFrame = (html: string) => (e: AnyEditor) => e.pasteHTML(e.blocksToFullHTML([{ type: "frame", props: { html, height: 320 } } as never]));
    const textOfCode = (b: { content: unknown }) => (b.content as Array<{ text: string }>).map((n) => n.text).join("");

    it("a pasted text/html frame fence becomes a frame", () => {
      const r = paste((e) => e.pasteHTML(`<pre><code class="language-frame">${SOURCE.replace("<", "&lt;").replace(">", "&gt;")}</code></pre>`));
      expect(r.converted).toBe(1);
      expect(r.blocks.map((b) => b.type)).toContain("frame");
    });

    it("a pasted markdown frame fence becomes a frame", () => {
      const r = paste((e) => e.pasteMarkdown("```frame\n<p>hi</p>\n```"));
      expect(r.converted).toBe(1);
      expect(r.blocks.find((b) => b.type === "frame")?.props.html).toBe(SOURCE);
    });

    it("a pasted frame fence takes the height its source asks for", () => {
      const r = paste((e) => e.pasteMarkdown("```frame\n<!-- height: 500 -->\n<p>hi</p>\n```"));
      expect(r.blocks.find((b) => b.type === "frame")?.props).toMatchObject({ html: "<!-- height: 500 -->\n<p>hi</p>", height: 500 });
    });

    it("a pasted over-cap markdown frame fence stays a code block", () => {
      const r = paste((e) => e.pasteMarkdown("```frame\n" + OVER_CAP + "\n```"));
      expect(r.converted).toBe(0);
      expect(r.blocks.map((b) => b.type)).not.toContain("frame");
      expect(r.blocks.find((b) => b.type === "codeBlock")?.props.language).toBe("frame");
    });

    it("a pasted over-cap editor-internal frame becomes a frame code block with its source", () => {
      const r = paste(pasteFrame(OVER_CAP));
      expect(r.converted).toBe(1);
      expect(r.blocks.map((b) => b.type)).not.toContain("frame");
      const code = r.blocks.find((b) => b.type === "codeBlock");
      expect(code?.props.language).toBe("frame");
      expect(textOfCode(code!)).toBe(OVER_CAP);
    });

    it("a pasted at-cap editor-internal frame stays a frame", () => {
      const r = paste(pasteFrame(AT_CAP));
      expect(r.converted).toBe(0);
      expect(r.blocks.find((b) => b.type === "frame")?.props.html).toBe(AT_CAP);
    });
  });
});

// #703: the same steps as the Markdown paste handler, through BlockNote's own Markdown parse.
describe("real editor: a pasted fence indented outside a list", () => {
  let destroy: (() => void) | undefined;
  afterEach(() => destroy?.());

  type Node = { type: string; props: Record<string, unknown>; content?: unknown; children?: Node[] };
  const sourceOf = (b: Node): unknown =>
    b.type === "math" ? b.props.tex : b.type === "mermaid" ? b.props.code : b.type === "frame" ? b.props.html : (b.content as Array<{ text: string }>).map((n) => n.text).join("");
  const pasted = (markdown: string): Array<[string, unknown]> => {
    const m = mountEditor([P("x", "x"), P("", "e")]);
    destroy = m.destroy;
    const editor: AnyEditor = m.editor;
    attachTestElementRenderer(editor);
    editor.setTextCursorPosition("e", "end");
    const before = collectBlockIds(editor.document);
    const caret = emptyParagraphCaretId(editor);
    editor.pasteMarkdown(fenceDisplayMath(markdown, { leaveFirstBlock: caret === null, leaveLastBlock: false }));
    convertPastedMermaidBlocks(editor, before, caret, { dollarParagraphs: false });
    const flat = (blocks: Node[], depth: number): Array<[string, unknown]> =>
      blocks.flatMap((b) => [[`${"  ".repeat(depth)}${b.type}`, sourceOf(b)] as [string, unknown], ...flat(b.children ?? [], depth + 1)]);
    return flat(editor.document as Node[], 0).filter(([type]) => type.trim() !== "paragraph");
  };

  it("code, math, mermaid and frame fences lose up to the fence's indentation on every line", () => {
    expect(pasted("intro\n\n  ```js\n  if (x) {\n    y();\n  }\n  ```\n\n   ```math\n   a_1 \\\\\n b_1\n   ```\n\n ```mermaid\n graph TD\n   A-->B\n ```\n\n  ~~~frame\n  <pre>\n    x\n  </pre>\n  ~~~\n\noutro\n")).toEqual([
      ["codeBlock", "if (x) {\n  y();\n}"],
      ["math", "a_1 \\\\\nb_1"],
      ["mermaid", "graph TD\n  A-->B"],
      ["frame", "<pre>\n  x\n</pre>"],
    ]);
  });

  it("an unindented fence and a fence at a list item's content column are unchanged", () => {
    expect(pasted("intro\n\n```mermaid\n  graph TD\n```\n\n- item\n\n  ```js\n  a\n    b\n  ```\n\noutro\n")).toEqual([
      ["mermaid", "  graph TD"],
      ["bulletListItem", "item"],
      ["  codeBlock", "a\n  b"],
    ]);
  });
});

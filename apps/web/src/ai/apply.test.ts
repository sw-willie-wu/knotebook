import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BlockNoteEditor, markdownToHTML } from "@blocknote/core";
import { DEFAULT_KNOWLEDGE_FIELD_VIEW, FRAME_HTML_MAX_BYTES, syntaxCheckRoot, withoutOutsideLoads, type SiteLinkCandidate } from "@knotebook/shared";
import i18n from "@/i18n";
import { noteSchema } from "@/collab/schema";
import { replaceBlocksKeepColumns } from "@/collab/columns/keep-columns";
import { createTestEditor } from "@/test/ai-host";
import { IMG, P, integrity, row, shape, withChildren, type PartialBlockLike } from "@/test/columns-fixtures";
import { diffBlocks, markOf } from "@/lib/version-diff";
import { blockSnapshot, captureAnchor, verifyAnchor } from "./anchor";
import { aiMarkdownOf } from "./note-markdown";
import { buildPreview } from "./preview";
import { anchorPlacement, applyAiResult, finishAiResult, hasNonTextBlock, prepareAiResult, revertAiResult, type AiKnowledgeContext, type PreparedResult } from "./apply";

// Golden shared with the server's `note-markdown-goldens.test.ts` (under web's vitest `import.meta.url` is not a file: URL, so the path is computed from the apps/web root).
const goldens = JSON.parse(readFileSync(`${process.cwd()}/../../packages/shared/test-fixtures/note-markdown-goldens.json`, "utf8")) as {
  cases: { id: string; markdown: string }[];
};
const golden = (id: string): string => {
  const c = goldens.cases.find((x) => x.id === id);
  if (!c) throw new Error(`找不到 golden ${id}`);
  return c.markdown;
};

// Wrapped in a spy that calls through to the real implementation (asserts the identity of the written array); not automock, which would turn the writes of the real-editor cases into no-ops.
vi.mock("@/collab/columns/keep-columns", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/collab/columns/keep-columns")>();
  return { ...m, replaceBlocksKeepColumns: vi.fn(m.replaceBlocksKeepColumns) };
});
beforeEach(() => {
  vi.mocked(replaceBlocksKeepColumns).mockReset(); // Not an arrow returning it: a function returned from beforeEach runs as teardown; mockReset also clears the mockImplementationOnce queue and restores the wrapped original
});

// Harness shim: wikilink is a React inline content built with `createReactInlineContentSpec`. When ProseMirror inserts such a node into a mounted (non-headless) editor it synchronously calls `renderHTML` of `ReactInlineContentSpec.tsx` (the Tiptap `toDOM`, used for the initial NodeViewDesc DOM shell), which picks its Content as `toExternalHTML || render`. `wikilinkSpec` sets `toExternalHTML` (`WikilinkExternalHTML`, pure, no hooks; see `components/wikilink/spec.tsx`), so the interactive `WikilinkInline` (which reads `useNotes()`/`useNavigate()`/`useTranslation()`) is not what renders here.
// `renderHTML` then calls `renderToDOMSpec` (`@blocknote/react/.../ReactRenderUtil.ts`), which only accepts `editor.elementRenderer` (set by the real `<BlockNoteView>` through `withReactContext`); a mounted editor is not headless, and a null `elementRenderer` throws `Error: elementRenderer not available, expected headless editor`. The harness only calls `editor.mount(el)` without rendering `<BlockNoteView>`, hence this shim. Since the hook-free `toExternalHTML` is what renders, the shim only has to be non-null and insert the node into the DOM synchronously; no `QueryClientProvider`/`MemoryRouter`/`fetch` stub is needed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- initialContent uses the widest BlockNote generic-triple type, per repo convention
function mountedEditor(initial?: any[]) {
  const editor = BlockNoteEditor.create({ schema: noteSchema, initialContent: initial });
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  editor.elementRenderer = (node: unknown, container: HTMLElement) =>
    flushSync(() => createRoot(container).render(node as never));
  return editor;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
function prep(editor: any, markdown: string, notes: SiteLinkCandidate[] = []): PreparedResult {
  const prepared = prepareAiResult(editor, markdown, { notes, placement: "top" });
  if ("empty" in prepared || "invalid" in prepared) throw new Error("預期非空結果");
  return prepared;
}

describe("AI apply chain", () => {
  it("apply: markdown result replaces the anchored blocks; returns inserted ids and a snapshot of the replaced ones", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "原文一" }, { type: "paragraph", content: "原文二" }]);
    const ids = editor.document.slice(0, 2).map((b) => b.id);
    const anchor = captureAnchor(editor, "note-1", ids);
    const out = applyAiResult(editor, anchor, prep(editor, "改寫後的第一段\n\n改寫後的第二段"));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.insertedIds.length).toBeGreaterThan(0);
    expect(out.replacedSnapshot).toHaveLength(2);
    const text = JSON.stringify(editor.document);
    expect(text).toContain("改寫後的第一段");
    expect(text).not.toContain("原文一");
  });

  it("anchor block deleted -> {ok:false, reason:'missing'}, document unchanged", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "甲" }, { type: "paragraph", content: "乙" }]);
    const ids = editor.document.slice(0, 2).map((b) => b.id);
    const anchor = captureAnchor(editor, "note-1", ids);
    editor.removeBlocks([ids[0]]);
    const before = JSON.stringify(editor.document);
    const out = applyAiResult(editor, anchor, prep(editor, "任何結果"));
    expect(out).toEqual({ ok: false, reason: "missing" });
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  it("anchor block content edited -> {ok:false, reason:'changed'}, document unchanged", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "甲" }]);
    const id = editor.document[0].id;
    const anchor = captureAnchor(editor, "note-1", [id]);
    editor.updateBlock(id, { content: "被協作者改掉了" });
    const out = applyAiResult(editor, anchor, prep(editor, "任何結果"));
    expect(out).toEqual({ ok: false, reason: "changed" });
  });

  it("revert: replacing (inserted ids, snapshot) restores the original text; reverts return 'stale' without touching the document after an inserted block was edited or deleted", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "原文" }]);
    const anchor = captureAnchor(editor, "note-1", [editor.document[0].id]);
    const out = applyAiResult(editor, anchor, prep(editor, "新文"));
    if (!out.ok) throw new Error("apply 應成功");
    const inserted = captureAnchor(editor, "note-1", out.insertedIds);
    expect(revertAiResult(editor, inserted, out.replacedSnapshot)).toBe("ok");
    expect(JSON.stringify(editor.document)).toContain("原文");
    const anchor2 = captureAnchor(editor, "note-1", [editor.document[0].id]);
    const out2 = applyAiResult(editor, anchor2, prep(editor, "新文二"));
    if (!out2.ok) throw new Error("apply 應成功");
    const inserted2 = captureAnchor(editor, "note-1", out2.insertedIds);
    editor.updateBlock(out2.insertedIds[0], { content: "他人改動" });
    const before = JSON.stringify(editor.document);
    expect(revertAiResult(editor, inserted2, out2.replacedSnapshot)).toBe("stale");
    expect(JSON.stringify(editor.document)).toBe(before);
    editor.removeBlocks([out2.insertedIds[0]]);
    expect(revertAiResult(editor, inserted2, out2.replacedSnapshot)).toBe("stale");
  });

  it("wikilink rebinding, three outcomes: unique match -> wikilink node; zero or multiple matches -> plain text kept + unboundCount", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "上下文" }]);
    const anchor = captureAnchor(editor, "note-1", [editor.document[0].id]);
    const notes: SiteLinkCandidate[] = [
      { id: "aaaaaaaa-0000-0000-0000-000000000001", title: "產品規劃", slug: "plan", groupId: null, ownerHandle: "alice" },
      { id: "aaaaaaaa-0000-0000-0000-000000000002", title: "重複標題", slug: "dup-1", groupId: null, ownerHandle: "alice" },
      { id: "aaaaaaaa-0000-0000-0000-000000000003", title: "重複標題", slug: "dup-2", groupId: null, ownerHandle: "alice" },
    ];
    const p = prep(editor, "見 [[產品規劃]] 與 [[重複標題]] 及 [[不存在]]", notes);
    const out = applyAiResult(editor, anchor, p);
    if (!out.ok) throw new Error("apply 應成功");
    const doc = JSON.stringify(editor.document);
    expect(doc).toContain('"wikilink"');
    expect(doc).toContain("aaaaaaaa-0000-0000-0000-000000000001");
    expect(doc).toContain("[[重複標題]]");
    expect(doc).toContain("[[不存在]]");
    expect(p.unboundCount).toBe(2);
  });

  // A codeBlock's content type is "plain", but its parsed node has the same `{type:"text"}[]` shape as paragraph inline content: rebinding that only checks `Array.isArray` would turn a `[[X]]` that happens to match inside a code fence into a wikilink inline node, placed in a block that doesn't accept inline content.
  it("rebinding skips plain-content blocks: a uniquely matching [[X]] in a code block stays plain text and isn't counted in unboundCount", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "上下文" }]);
    const anchor = captureAnchor(editor, "note-1", [editor.document[0].id]);
    const notes: SiteLinkCandidate[] = [{ id: "aaaaaaaa-0000-0000-0000-000000000001", title: "產品規劃", slug: "plan", groupId: null, ownerHandle: "alice" }];
    const p = prep(editor, "```\n見 [[產品規劃]]\n```", notes);
    const out = applyAiResult(editor, anchor, p);
    if (!out.ok) throw new Error("apply 應成功");
    const doc = JSON.stringify(editor.document);
    expect(doc).toContain('"codeBlock"');
    expect(doc).not.toContain('"wikilink"');
    expect(doc).toContain("[[產品規劃]]");
    expect(p.unboundCount).toBe(0);
  });

  // `tryParseMarkdownToBlocks` returns a single empty paragraph (not `[]`) for empty or whitespace-only markdown (see `isBlankParseResult` in apply.ts); without the guard `replaceBlocks` would replace the user's paragraph with an empty one yet report ok.
  it("empty result: empty/whitespace-only markdown -> prepareAiResult returns {empty:true}, document untouched", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別刪我" }]);
    const before = JSON.stringify(editor.document);
    expect(prepareAiResult(editor, "", { notes: [], placement: "top" })).toEqual({ empty: true });
    expect(prepareAiResult(editor, "   \n  \n", { notes: [], placement: "top" })).toEqual({ empty: true });
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  // #386: line breaks inside a paragraph of an AI result (three spellings) are stored as a newline with no extra leading space on the next line (same `checkNoteMarkdownSyntax` html as MCP).
  it.each(["L1\nL2", "L1\\\nL2", "L1  \nL2"])("line break %j inside a paragraph -> one paragraph, text L1 newline L2 (no extra space)", (md) => {
    const editor = mountedEditor([{ type: "paragraph", content: "x" }]);
    const p = prepareAiResult(editor, md, { notes: [], placement: "top" });
    if (!("blocks" in p)) throw new Error(JSON.stringify(p));
    expect(p.blocks.map((b) => b.type)).toEqual(["paragraph"]);
    expect(p.blocks[0]!.content).toEqual([{ type: "text", text: "L1\nL2", styles: {} }]);
  });

  const ROW2 = golden("G1-cols-spec");
  it("canonical two-column form, placement top -> PreparedResult with one row of two columns, widths [1, 1.5]", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const p = prepareAiResult(editor, ROW2, { notes: [], placement: "top" });
    if ("empty" in p || "invalid" in p) throw new Error("預期 PreparedResult");
    expect(p.blocks).toHaveLength(1);
    expect(p.blocks[0]!.type).toBe("columnList");
    expect(p.blocks[0]!.children.map((c) => (c.props as { width: number }).width)).toEqual([1, 1.5]);
  });

  it("same paragraph, placement nested -> { invalid: unsupported_columns }, document unchanged", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const before = JSON.stringify(editor.document);
    expect(prepareAiResult(editor, ROW2, { notes: [], placement: "nested" })).toEqual({ invalid: "unsupported_columns" });
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  it("markdown without columns still returns PreparedResult", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const p = prepareAiResult(editor, "# T\n\n- a\n- b", { notes: [], placement: "top" });
    if ("empty" in p || "invalid" in p) throw new Error("預期 PreparedResult");
    expect(p.blocks.map((b) => b.type)).toEqual(["heading", "bulletListItem", "bulletListItem"]);
  });

  it("orphan columnList/column (parse result replaced) -> structure check rejects with unsupported_columns", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    for (const type of ["columnList", "column"]) {
      const spy = vi.spyOn(editor, "tryParseHTMLToBlocks").mockReturnValue([{ id: "c", type, props: { width: 1 }, children: [] }] as never);
      try {
        expect(prepareAiResult(editor, "x", { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_columns" });
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("bare <img width> (not inside a figure) -> unsupported_size", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    expect(prepareAiResult(editor, '<img src="/x" width="300">', { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_size" });
  });

  it("other div laid out with display:flex -> unsupported_columns", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    expect(prepareAiResult(editor, '<div style="display:flex">x</div>', { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_columns" });
  });

  it("input that makes core parse throw (editor-internal data-content-type form) -> { invalid: unsupported_block }, no throw, document unchanged", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const md = '<div data-content-type="paragraph">x</div>';
    expect(() => editor.tryParseHTMLToBlocks(markdownToHTML(md))).toThrow(); // fixture self-check: core really throws in jsdom
    const before = JSON.stringify(editor.document);
    expect(prepareAiResult(editor, md, { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_block" });
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  // #398: parse guards are the same as the server's (shared `findParseGuardFailure` / `premergedHtml`).
  it("paragraph nested in a paragraph (<button> in <p>, <p> in <button>) -> { invalid: unsupported_block }, core parse not called", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const parse = vi.spyOn(editor, "tryParseHTMLToBlocks");
    expect(prepareAiResult(editor, "<p>a<button><p>b</p><p>c</p></button></p>", { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_block" });
    expect(parse).not.toHaveBeenCalled();
  });
  it("nesting deeper than MAX_HTML_DEPTH (129 levels) -> { invalid: unsupported_block }; 128 levels accepted", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "x" }]);
    const bq = (d: number) => "<blockquote><p>a</p>".repeat(d) + "</blockquote>".repeat(d);
    expect(prepareAiResult(editor, bq(128), { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_block" });
    expect(prepareAiResult(editor, bq(127), { notes: [], placement: "top" })).not.toHaveProperty("invalid");
  });
  it("multiple paragraphs in a quote are merged before core sees them (core sees one <p>); result equals the unmerged case", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "x" }]);
    const md = "> a\n>\n> **b**\n>\n> c";
    const expected = editor.tryParseHTMLToBlocks(markdownToHTML(md));
    const parse = vi.spyOn(editor, "tryParseHTMLToBlocks");
    const out = prep(editor, md);
    expect((parse.mock.calls[0]![0] as string).match(/<p>/g)).toHaveLength(1);
    const strip = (x: unknown) => JSON.stringify(x, (k, v) => (k === "id" ? undefined : v));
    expect(strip(out.blocks)).toBe(strip(expected));
  });

  // core clones <details> children into the live document while parsing, which fires <img onerror> in a browser; the syntax check rejects first so it never reaches core parse
  it("<img onerror> inside <details> or inside a figure -> { invalid: unsupported_block }, core parse not called; same for top and nested", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const parse = vi.spyOn(editor, "tryParseHTMLToBlocks");
    try {
      for (const md of [
        '<details><summary>s</summary><img src="x" onerror="alert(1)"></details>',
        '<figure><img alt="a" src="/x" width="300" onerror="alert(1)"></figure>',
      ]) {
        for (const placement of ["top", "nested"] as const) {
          expect(prepareAiResult(editor, md, { notes: [], placement })).toEqual({ invalid: "unsupported_block" });
        }
      }
      expect(parse).not.toHaveBeenCalled();
      expect(prepareAiResult(editor, '<figure><img alt="a" src="/x" width="300"></figure>', { notes: [], placement: "top" })).not.toHaveProperty("invalid");
    } finally {
      parse.mockRestore();
    }
  });

  // Same as the server pipeline (#94): a ```mermaid codeBlock is restored to a mermaid block, otherwise applying the AI result would turn the diagram into a code block
  const FENCE = "```mermaid\ngraph TD; A-->B\n```";
  const mermaidOf = (markdown: string, placement: "top" | "nested") => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const p = prepareAiResult(editor, markdown, { notes: [], placement });
    if ("empty" in p || "invalid" in p) throw new Error("預期 PreparedResult");
    return p.blocks;
  };
  it("top-level ```mermaid fence -> mermaid block (code verbatim)", () => {
    const blocks = mermaidOf(FENCE, "top");
    expect(blocks.map((b) => b.type)).toEqual(["mermaid"]);
    expect(blocks[0]!.props).toEqual({ code: "graph TD; A-->B" });
  });

  it("mermaid fence inside a column (anchor top-level) -> mermaid block in the column; anchor inside a column with the AI returning a fence (nested) -> mermaid block", () => {
    const rowMd = `<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\n${FENCE}\n\n</div>\n<div data-kb-column style="flex:1">\n\nB\n\n</div>\n</div>`;
    const [list] = mermaidOf(rowMd, "top");
    expect(list!.type).toBe("columnList");
    expect(list!.children[0]!.children.map((b) => [b.type, b.props])).toEqual([["mermaid", { code: "graph TD; A-->B" }]]);
    expect(mermaidOf(FENCE, "nested").map((b) => b.type)).toEqual(["mermaid"]);
  });

  it("a diagram the AI didn't change is context in the preview diff (the parse-assigned id is kept after restoring, so it can match)", () => {
    const CODE = "graph TD; A-->B";
    const editor = mountedEditor([P("old words", "p1"), { id: "m", type: "mermaid", props: { code: CODE } }, P("tail", "p3")]);
    const p = prep(editor, "new words\n\n```mermaid\n" + CODE + "\n```\n\ntail");
    expect(typeof p.blocks[1]!.id).toBe("string");
    const preview = buildPreview(editor, ["p1", "m", "p3"], p.blocks, false);
    const marks = diffBlocks(preview.before as never, preview.after as never).filter((e) => (e.after ?? e.before)?.type === "mermaid").map(markOf);
    expect(marks).toEqual(["context"]);
  });

  // A ```math fence is restored the same way; ```latex is a code language only (no block of its own).
  const MATH_FENCE = "```math\n\\frac{a_1}{b_1}\n```";
  it("top-level ```math fence -> math block (tex verbatim, underscores intact)", () => {
    const blocks = mermaidOf(MATH_FENCE, "top");
    expect(blocks.map((b) => b.type)).toEqual(["math"]);
    expect(blocks[0]!.props).toEqual({ tex: "\\frac{a_1}{b_1}" });
  });

  it("a top-level ```latex fence stays a code block", () => {
    const blocks = mermaidOf("```latex\n\\frac{a_1}{b_1}\n```", "top");
    expect(blocks.map((b) => b.type)).toEqual(["codeBlock"]);
    expect(blocks[0]!.props).toMatchObject({ language: "latex" });
  });

  it("a standalone $$ paragraph -> math block with underscores intact (AI path); an inline $$ stays a paragraph", () => {
    const blocks = mermaidOf("前文\n\n$$\\frac{a_1}{b_1}$$\n\n後文", "top");
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "math", "paragraph"]);
    expect(blocks[1]!.props).toEqual({ tex: "\\frac{a_1}{b_1}" });
    expect(mermaidOf("答案是 $$x_1$$ 喔", "top").map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("an indented one-line formula, as a $$ paragraph or in a ```math fence, has no indentation in its tex (AI path)", () => {
    const viaDollars = mermaidOf("前文\n\n  $$x_1$$\n\n後文", "top");
    expect(viaDollars.map((b) => b.type)).toEqual(["paragraph", "math", "paragraph"]);
    expect(viaDollars[1]!.props).toEqual({ tex: "x_1" });
    expect(mermaidOf("前文\n\n```math\n  x_2\n```\n\n後文", "top")[1]!.props).toEqual({ tex: "x_2" });
  });

  it("#703: a fence indented outside a list loses up to its own indentation on every line; unindented and in a list item it is unchanged (AI path)", () => {
    const blocks = mermaidOf("  ```js\n  if (x) {\n    y();\n  }\n  ```\n\n  ```math\n  a_1 \\\\\n  b_1\n  ```\n\n  ```mermaid\n  graph TD\n   A-->B\n  ```\n\n  ```frame\n  <pre>\n x\n  </pre>\n  ```", "top");
    expect(blocks.map((b) => [b.type, b.type === "codeBlock" ? b.content : b.props])).toEqual([
      ["codeBlock", [{ type: "text", text: "if (x) {\n  y();\n}", styles: {} }]],
      ["math", { tex: "a_1 \\\\\nb_1" }],
      ["mermaid", { code: "graph TD\n A-->B" }],
      ["frame", { html: "<pre>\nx\n</pre>" }],
    ]);
    expect(mermaidOf("```mermaid\n  graph TD\n```", "top")[0]!.props).toEqual({ code: "  graph TD" });
    const [item] = mermaidOf("- item\n\n  ```mermaid\n    graph TD\n  ```", "top");
    expect(item!.children!.map((b) => b.props)).toEqual([{ code: "  graph TD" }]);
  });

  it("math fence inside a column -> math block in the column", () => {
    const rowMd = `<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\n${MATH_FENCE}\n\n</div>\n<div data-kb-column style="flex:1">\n\nB\n\n</div>\n</div>`;
    const [list] = mermaidOf(rowMd, "top");
    expect(list!.children[0]!.children.map((b) => [b.type, b.props])).toEqual([["math", { tex: "\\frac{a_1}{b_1}" }]]);
  });

  it("a formula the AI didn't change is context in the preview diff (the parse-assigned id is kept after restoring)", () => {
    const TEX = "\\frac{a_1}{b_1}";
    const editor = mountedEditor([P("old words", "p1"), { id: "f", type: "math", props: { tex: TEX } }, P("tail", "p3")]);
    const p = prep(editor, "new words\n\n```math\n" + TEX + "\n```\n\ntail");
    expect(typeof p.blocks[1]!.id).toBe("string");
    const preview = buildPreview(editor, ["p1", "f", "p3"], p.blocks, false);
    const marks = diffBlocks(preview.before as never, preview.after as never).filter((e) => (e.after ?? e.before)?.type === "math").map(markOf);
    expect(marks).toEqual(["context"]);
  });

  it("merged header with only one column width (colwidth=\"120,\") -> PreparedResult, second columnWidths entry is undefined (not NaN)", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const p = prepareAiResult(editor, golden("G3-table-colspan-partial"), { notes: [], placement: "top" });
    if ("empty" in p || "invalid" in p) throw new Error("預期 PreparedResult");
    const ws = (p.blocks[0]!.content as { columnWidths: unknown[] }).columnWidths;
    expect(ws).toHaveLength(3);
    expect(ws[0]).toBe(120);
    expect(Object.is(ws[1], undefined)).toBe(true);
    expect(ws[2]).toBe(80);
  });

  it("on-site uploaded image under a collapsed heading -> url restored to relative form; a same-shape external URL of the selection is left as is", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "別動我" }]);
    const md = golden("G2-img-in-toggle-heading");
    const external = "https://other.example/api/uploads/00000000-0000-4000-8000-000000000001";
    const replaced = [{ type: "image", props: { url: external } }] as unknown as AiKnowledgeContext["replaced"];
    const knowledge: AiKnowledgeContext = { noteId: "n1", replaced, current: new Map(), fields: DEFAULT_KNOWLEDGE_FIELD_VIEW };
    const urlOf = (markdown: string): unknown => {
      const p = prepareAiResult(editor, markdown, { notes: [], placement: "top", knowledge });
      if ("empty" in p || "invalid" in p) throw new Error("預期 PreparedResult");
      return p.blocks[0]!.children[0]!.props.url;
    };
    expect(urlOf(md)).toBe("/api/uploads/00000000-0000-4000-8000-000000000001");
    expect(urlOf(md.replace('src="/api/uploads/', 'src="https://other.example/api/uploads/'))).toBe(external);
  });

  it("anchorPlacement: top-level -> top; inside a column -> nested; indented child block -> nested; top-level paragraph + top-level row -> top; top-level + in-column -> nested", () => {
    const editor = mountedEditor([P("x", "x"), row([[P("a", "a1")], [P("b", "b1")]], "r"), withChildren(P("p", "p"), [P("c", "c1")])]);
    expect(anchorPlacement(editor, ["x"])).toBe("top");
    expect(anchorPlacement(editor, ["a1"])).toBe("nested");
    expect(anchorPlacement(editor, ["c1"])).toBe("nested");
    expect(anchorPlacement(editor, ["x", "r"])).toBe("top");
    expect(anchorPlacement(editor, ["x", "a1"])).toBe("nested");
  });

  it("#263: applyAiResult writes this very prepared.blocks array into the document (same object, preview and write share it)", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "原文" }]);
    const anchor = captureAnchor(editor, "note-1", [editor.document[0].id]);
    const prepared = prep(editor, "新文");
    const out = applyAiResult(editor, anchor, prepared);
    expect(vi.mocked(replaceBlocksKeepColumns).mock.calls[0]?.[2]).toBe(prepared.blocks);
    expect(out.ok).toBe(true);
  });

  // The other column in the row is empty: core's fixColumnList deletes all empty columns and flattens a row left with one column; removals triggered by code don't take that path.
  it("anchor is the sole block in a column -> neither apply nor revert collapses the column", () => {
    const editor = mountedEditor([P("x", "x"), row([[P("原文", "b")], [P("", "e")]], "r"), P("z", "z")]);
    const anchor = captureAnchor(editor, "note-1", ["b"]);
    const out = applyAiResult(editor, anchor, prep(editor, "新一\n\n新二"));
    if (!out.ok) throw new Error("apply 應成功");
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(paragraph:新一,paragraph:新二) | COL(paragraph)]  paragraph:z");
    const inserted = captureAnchor(editor, "note-1", out.insertedIds);
    expect(revertAiResult(editor, inserted, out.replacedSnapshot)).toBe("ok");
    expect(shape(editor)).toBe("paragraph:x  ROW[COL(paragraph:原文) | COL(paragraph)]  paragraph:z");
  });

  it("hasNonTextBlock: image block inside the anchor -> true (degrades the preview)", () => {
    const editor = mountedEditor([
      { type: "paragraph", content: "文" },
      { type: "image", props: { url: "https://example.com/a.png" } },
    ]);
    const ids = editor.document.slice(0, 2).map((b) => b.id);
    expect(hasNonTextBlock(editor, ids)).toBe(true);
    expect(hasNonTextBlock(editor, [ids[0]])).toBe(false);
  });

  it("hasNonTextBlock looks at the anchor's descendants: image in column 2 of a row -> true; indented image under a paragraph -> true; text-only row -> false", () => {
    const editor = mountedEditor([
      row([[P("a", "a1")], [P("b", "b1"), IMG("i1")]], "r"),
      withChildren(P("p", "p"), [IMG("i2")]),
      row([[P("c", "c1")], [P("d", "d1")]], "t"),
    ]);
    expect(hasNonTextBlock(editor, ["r"])).toBe(true);
    expect(hasNonTextBlock(editor, ["p"])).toBe(true);
    expect(hasNonTextBlock(editor, ["t"])).toBe(false);
    expect(hasNonTextBlock(editor, ["gone"])).toBe(false); // anchor deleted during streaming: must not throw (finish would blow up here otherwise)
  });

  // verifyAnchor compares content, not position; if the anchor moved during the preview, structure is re-verified at the current position before applying.
  const ROW_AB = `<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\nA\n\n</div>\n<div data-kb-column style="flex:1.5">\n\nB\n\n</div>\n</div>`;
  const clean = { dupIds: 0, nullIds: 0, nestedRows: 0, valid: true };
  it("indenting the top-level anchor during the preview (Tab / nestBlock) -> apply returns changed, document unchanged, no nested row; results without columns still apply", () => {
    const editor = mountedEditor([P("prev", "p0"), P("x", "x")]);
    const prepared = prep(editor, ROW_AB);
    const plain = prep(editor, "plain");
    const anchor = captureAnchor(editor, "note-1", ["x"]);
    editor.setTextCursorPosition("x", "end");
    editor.nestBlock();
    expect(anchorPlacement(editor, ["x"])).toBe("nested"); // fixture self-check: it really got indented
    const before = JSON.stringify(editor.document);
    expect(applyAiResult(editor, anchor, prepared)).toEqual({ ok: false, reason: "changed" });
    expect(JSON.stringify(editor.document)).toBe(before);
    expect(integrity(editor)).toEqual(clean);
    expect(applyAiResult(editor, anchor, plain).ok).toBe(true);
    expect(shape(editor)).toBe("paragraph:prev{paragraph:plain}");
  });

  it("moving the top-level anchor into a column during the preview -> apply returns changed, document unchanged, no nested row / duplicate id / empty id", () => {
    const editor = mountedEditor([P("x", "x"), row([[P("a", "a1")], [P("b", "b1")]], "r")]);
    const prepared = prep(editor, ROW_AB);
    const anchor = captureAnchor(editor, "note-1", ["x"]);
    const xb = editor.getBlock("x")!;
    editor.transact(() => {
      editor.removeBlocks(["x"]);
      editor.insertBlocks([xb], "a1", "after");
    });
    expect(editor.getParentBlock("x")?.type).toBe("column"); // fixture self-check
    const before = JSON.stringify(editor.document);
    expect(applyAiResult(editor, anchor, prepared)).toEqual({ ok: false, reason: "changed" });
    expect(JSON.stringify(editor.document)).toBe(before);
    expect(integrity(editor)).toEqual(clean);
  });

  // Same as MCP: color codes are accepted and normalized; a value that is neither a palette color name nor a color code is rejected as a whole
  it("text color as #hex (parsed to rgb()) -> accepted, prepared inline textColor is #ff0000", () => {
    const editor = mountedEditor([P("別動我")]);
    const ok = prepareAiResult(editor, '<span style="color:#ff0000">x</span>', { notes: [], placement: "top" });
    expect("blocks" in ok && JSON.stringify(ok.blocks[0]!.content)).toContain('"textColor":"#ff0000"');
    expect(prepareAiResult(editor, '<span style="color:tomato">x</span>', { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_color" });
  });

  it("background color that is a valid CSS name but not in the palette -> unsupported_color; palette names still accepted", () => {
    const editor = mountedEditor([P("別動我")]);
    expect(prepareAiResult(editor, '<p data-background-color="chartreuse">x</p>', { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_color" });
    const ok = prepareAiResult(editor, '<p data-background-color="red">x</p>', { notes: [], placement: "top" });
    expect("blocks" in ok && ok.blocks[0]!.props.backgroundColor).toBe("red");
  });

  it("parse result is a single empty paragraph with an off-palette background -> unsupported_color (as on the server: color check precedes the emptiness check); in-palette background is still empty", () => {
    const editor = mountedEditor([P("別動我")]);
    // Core 0.52.1 drops the paragraph when parsing an empty <p> and adds an empty paragraph with default props, so real markdown can't reach "empty but colored"; the parse result is faked with a spy (as in the orphan columnList/column case).
    expect(prepareAiResult(editor, '<p data-background-color="chartreuse"></p>', { notes: [], placement: "top" })).toEqual({ empty: true });
    for (const [color, expected] of [
      ["chartreuse", { invalid: "unsupported_color" }],
      ["red", { empty: true }],
    ] as const) {
      const spy = vi.spyOn(editor, "tryParseHTMLToBlocks").mockReturnValue([{ id: "e", type: "paragraph", props: { backgroundColor: color }, content: [], children: [] }] as never);
      try {
        expect(prepareAiResult(editor, "x", { notes: [], placement: "top" })).toEqual(expected);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("blockSnapshot: two calls on the same block give equal strings; a missing block returns null", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "穩定" }]);
    const id = editor.document[0].id;
    expect(blockSnapshot(editor, id)).toBe(blockSnapshot(editor, id));
    expect(blockSnapshot(editor, "no-such-id")).toBeNull();
  });

  it("verifyAnchor three outcomes: ok / missing / changed (public interface the revert button's enabled state depends on)", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "甲" }, { type: "paragraph", content: "乙" }]);
    const ids = editor.document.slice(0, 2).map((b) => b.id);
    const anchor = captureAnchor(editor, "note-1", ids);
    expect(verifyAnchor(editor, anchor)).toBe("ok");
    editor.updateBlock(ids[1], { content: "被改" });
    expect(verifyAnchor(editor, anchor)).toBe("changed");
    editor.removeBlocks([ids[0]]);
    expect(verifyAnchor(editor, anchor)).toBe("missing");
  });
});

describe("#269: on-site links -> wikilink (converted only on cache hit, no fallback)", () => {
  const notes2: SiteLinkCandidate[] = [
    { id: "11111111-1111-4111-8111-111111111111", title: "Alpha", slug: "alpha", groupId: null, ownerHandle: "alice" },
  ];
  it("[text](/notes/<id>), current /n/ URLs, and links in tables -> wikilink; ones not in the cache stay ordinary links; preview and write share one blocks array", () => {
    const editor = createTestEditor([{ id: "p", type: "paragraph", content: "x" }]);
    const p = prepareAiResult(
      editor,
      `see [Alpha](/notes/${notes2[0]!.id}#b-h1) and [mine](/n/alice/alpha) and [gone](/n/alice/missing)\n\n| a |\n| --- |\n| [t](/n/alice/alpha) |`,
      { notes: notes2, siteOrigin: window.location.origin, placement: "top" },
    );
    if ("empty" in p || "invalid" in p) throw new Error("empty");
    const json = JSON.stringify(p.blocks);
    expect(json.match(/"type":"wikilink"/g)).toHaveLength(3);
    expect(json).toContain('"anchorBlockId":"h1"');
    expect(json).toContain('"label":"mine"');
    expect(json).toContain('"href":"/n/alice/missing"');
  });

  it("escaped link text from an AI write-back (the form we send) round-trips to the original string: label kept verbatim, empty label when the text equals the current title", () => {
    const editor = createTestEditor([{ id: "p", type: "paragraph", content: "x" }]);
    const id = notes2[0]!.id;
    const titled: SiteLinkCandidate[] = [{ ...notes2[0]!, title: "[Draft] Plan *v2*" }];
    const p = prepareAiResult(editor, `a [\\[Draft\\] Plan \\*v2\\*](/notes/${id}) b [a\\]b\\\\](/notes/${id}) c`, { notes: titled, siteOrigin: window.location.origin, placement: "top" });
    if ("empty" in p || "invalid" in p) throw new Error("empty");
    const links = (p.blocks[0]!.content as Array<{ type: string; props?: Record<string, string> }>).filter((n) => n.type === "wikilink");
    expect(links.map((n) => n.props!.label)).toEqual(["", "a]b\\"]);
    expect(links.map((n) => n.props!.snapshotTitle)).toEqual(["[Draft] Plan *v2*", "a]b\\"]);
  });

  it("normalizes mixed-case code block languages and Mermaid fences in AI results (#590)", () => {
    const editor = createTestEditor([{ id: "p", type: "paragraph", content: "x" }]);
    const md = "```Python\nprint(1)\n```\n\n```LaTeX\n$x$\n```\n\n```TS\nconst a = 1;\n```\n\n```Mermaid\ngraph TD\n  A-->B\n```";
    const p = prepareAiResult(editor, md, { notes: [], placement: "top" });
    if ("empty" in p || "invalid" in p) throw new Error("unexpected");
    expect(p.blocks.map((b) => (b.type === "mermaid" ? "mermaid" : `${b.type}:${(b.props as { language?: string })?.language}`))).toEqual([
      "codeBlock:python",
      "codeBlock:latex",
      "codeBlock:typescript",
      "mermaid",
    ]);
  });
});

describe("table cell images in AI results", () => {
  const UPLOAD = "/api/uploads/0f8e1c9a-2b3d-4e5f-8a6b-7c8d9e0f1a2b";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote table content is untyped here
  const cellImages = (blocks: readonly any[]) =>
    blocks
      .filter((b) => b.type === "table")
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
      .flatMap((b) => b.content.rows.flatMap((r: any) => r.cells.flatMap((c: any) => (Array.isArray(c) ? c : c.content))))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
      .filter((n: any) => n.type === "inlineImage")
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
      .map((n: any) => ({ url: n.props.url, name: n.props.name, width: n.props.width }));

  it("AP-CI1 a pipe table with a cell image whose alt has &#124; parses to the image, and applying writes it into the document", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "old" }]);
    const md = `| a | b |\n| --- | --- |\n| <img alt="x&#124;y" src="${UPLOAD}" width="200"> | t |\n`;
    const prepared = prep(editor, md);
    expect(cellImages(prepared.blocks)).toEqual([{ url: UPLOAD, name: "x|y", width: 200 }]);
    const out = applyAiResult(editor, captureAnchor(editor, "note-1", [editor.document[0]!.id]), prepared);
    expect(out.ok).toBe(true);
    expect(cellImages(editor.document)).toEqual([{ url: UPLOAD, name: "x|y", width: 200 }]);
  });

  it("AP-CI2 a cell image with a javascript: address -> { invalid: unsupported_block }, document unchanged", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "old" }]);
    const before = JSON.stringify(editor.document);
    const md = '| a |\n| --- |\n| <img alt="x" src="javascript:alert(1)" width="200"> |\n';
    expect(prepareAiResult(editor, md, { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_block" });
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  it("AP-CI3 a marked img outside any table -> { invalid: unsupported_block }", () => {
    const editor = mountedEditor([{ type: "paragraph", content: "old" }]);
    const md = '<p><img data-inline-content-type="inlineImage" src="https://x/y.png"></p>';
    expect(prepareAiResult(editor, md, { notes: [], placement: "top" })).toEqual({ invalid: "unsupported_block" });
  });

  it("AI-CI1 hasNonTextBlock: a table with a cell image -> true; with an upload placeholder -> true; a text-only table -> false", () => {
    const table = (id: string, cell: unknown[]): PartialBlockLike =>
      ({ id, type: "table", content: { type: "tableContent", rows: [{ cells: ["a", { type: "tableCell", content: cell }] }] } }) as PartialBlockLike;
    const editor = mountedEditor([
      table("img", [{ type: "text", text: "x", styles: {} }, { type: "inlineImage", props: { url: UPLOAD, name: "", width: 200 } }]),
      table("pending", [{ type: "inlineImage", props: { url: "", name: "", width: 160, uploadKey: "0123456789abcdef0123456789abcdef" } }]),
      table("text", [{ type: "text", text: "y", styles: {} }]),
      withChildren(P("p", "p"), [table("nested", [{ type: "inlineImage", props: { url: UPLOAD, name: "", width: 200 } }])]),
    ]);
    expect(hasNonTextBlock(editor, ["img"])).toBe(true);
    expect(hasNonTextBlock(editor, ["pending"])).toBe(true);
    expect(hasNonTextBlock(editor, ["text"])).toBe(false);
    expect(hasNonTextBlock(editor, ["p"])).toBe(true);
  });
});

describe("HTML frames in AI results", () => {
  const SOURCE = "<p>hi</p>";
  const OVER_CAP = "x".repeat(FRAME_HTML_MAX_BYTES + 1);
  const AT_CAP = "x".repeat(FRAME_HTML_MAX_BYTES);
  const fence = (html: string) => "```frame\n" + html + "\n```";
  const contextOf = (replaced: readonly unknown[]): AiKnowledgeContext => ({
    noteId: "n1",
    replaced: replaced as AiKnowledgeContext["replaced"],
    current: new Map(),
    fields: DEFAULT_KNOWLEDGE_FIELD_VIEW,
  });
  const prepared = (editor: ReturnType<typeof mountedEditor>, markdown: string, placement: "top" | "nested", knowledge?: AiKnowledgeContext) =>
    prepareAiResult(editor, markdown, { notes: [], placement, ...(knowledge ? { knowledge } : {}) });
  const framesOf = (blocks: readonly { type: string; props?: unknown; children?: unknown }[]): Array<{ html: unknown; height: unknown }> =>
    blocks.flatMap((b) => [
      ...(b.type === "frame" ? [{ html: (b.props as Record<string, unknown>).html, height: (b.props as Record<string, unknown>).height }] : []),
      ...framesOf((b.children ?? []) as never),
    ]);

  it("unchanged frame keeps its height in the preview and on apply", () => {
    const editor = mountedEditor([P("old", "p1"), { id: "f", type: "frame", props: { html: SOURCE, height: 500 } }]);
    const ids = editor.document.map((b) => b.id);
    const result = prepared(editor, "new\n\n" + fence(SOURCE), "top", contextOf(editor.document));
    if ("empty" in result || "invalid" in result) throw new Error("expected a prepared result");
    expect(framesOf(result.blocks)).toEqual([{ html: SOURCE, height: 500 }]);
    const preview = buildPreview(editor, ids, result.blocks, false);
    expect(framesOf(preview.after as never)).toEqual([{ html: SOURCE, height: 500 }]);
    applyAiResult(editor, captureAnchor(editor, "note-1", ids), result);
    expect(framesOf(editor.document)).toEqual([{ html: SOURCE, height: 500 }]);
  });

  it("nested placement carries too", () => {
    const editor = mountedEditor([{ id: "f", type: "frame", props: { html: SOURCE, height: 640 } }]);
    const result = prepared(editor, fence(SOURCE), "nested", contextOf(editor.document));
    if ("empty" in result || "invalid" in result) throw new Error("expected a prepared result");
    expect(framesOf(result.blocks)).toEqual([{ html: SOURCE, height: 640 }]);
  });

  it("no context carries nothing", () => {
    const editor = mountedEditor([{ id: "f", type: "frame", props: { html: SOURCE, height: 500 } }]);
    const result = prepared(editor, fence(SOURCE), "top");
    if ("empty" in result || "invalid" in result) throw new Error("expected a prepared result");
    expect(framesOf(result.blocks)).toHaveLength(1);
    expect(framesOf(result.blocks)[0]!.height).not.toBe(500);
  });

  it("only frames in the replaced blocks lend their height, not one elsewhere in the note", () => {
    const editor = mountedEditor([
      { id: "outside", type: "frame", props: { html: SOURCE, height: 900 } },
      { id: "inside", type: "frame", props: { html: SOURCE, height: 500 } },
    ]);
    const result = prepared(editor, fence(SOURCE), "top", contextOf([editor.getBlock("inside")]));
    if ("empty" in result || "invalid" in result) throw new Error("expected a prepared result");
    expect(framesOf(result.blocks)).toEqual([{ html: SOURCE, height: 500 }]);
  });

  it("a changed source keeps the height of the frame it replaces, and an added frame takes none", () => {
    const editor = mountedEditor([{ id: "f", type: "frame", props: { html: SOURCE, height: 500 } }]);
    const result = prepared(editor, fence("<p>other</p>"), "top", contextOf(editor.document));
    if ("empty" in result || "invalid" in result) throw new Error("expected a prepared result");
    expect(framesOf(result.blocks)).toEqual([{ html: "<p>other</p>", height: 500 }]);
    const added = prepared(editor, `${fence(SOURCE)}\n\n${fence("<p>new</p>")}`, "top", contextOf(editor.document));
    if ("empty" in added || "invalid" in added) throw new Error("expected a prepared result");
    expect(framesOf(added.blocks).map((f) => f.height === 500)).toEqual([true, false]);
  });

  it("over-cap frame block is rejected with frame_too_large", () => {
    const parsed = { blocks: [{ id: "n", type: "frame", props: { html: OVER_CAP }, children: [] }] as never, unboundCount: 0, placement: "top" as const, hasComments: false, unknownKeys: [], removedCellImages: 0 };
    expect(finishAiResult(parsed, undefined)).toEqual({ invalid: "frame_too_large" });
  });

  it("over-cap frame fence is rejected, not kept as a code block", () => {
    const editor = mountedEditor([P("p", "p1")]);
    expect(prepared(editor, fence(OVER_CAP), "top")).toEqual({ invalid: "frame_too_large" });
  });

  it("nested placement with an over-cap frame is rejected", () => {
    const editor = mountedEditor([P("p", "p1")]);
    expect(prepared(editor, fence(OVER_CAP), "nested")).toEqual({ invalid: "frame_too_large" });
    const parsed = { blocks: [{ id: "n", type: "frame", props: { html: OVER_CAP }, children: [] }] as never, unboundCount: 0, placement: "nested" as const, hasComments: false, unknownKeys: [], removedCellImages: 0 };
    expect(finishAiResult(parsed, undefined)).toEqual({ invalid: "frame_too_large" });
  });

  it("an over-cap frame nested under another block is rejected", () => {
    const parsed = {
      blocks: [{ id: "p", type: "paragraph", props: {}, children: [{ id: "n", type: "frame", props: { html: OVER_CAP }, children: [] }] }] as never,
      unboundCount: 0,
      placement: "top" as const,
      hasComments: false,
      unknownKeys: [],
      removedCellImages: 0,
    };
    expect(finishAiResult(parsed, undefined)).toEqual({ invalid: "frame_too_large" });
  });

  it("the rejection has a message in both languages", () => {
    expect(i18n.t("errors.frame_too_large", { lng: "en" })).toContain("128 KB");
    expect(i18n.t("errors.frame_too_large", { lng: "zh-TW" })).toContain("128 KB");
  });

  it("at-cap frame fence is applied", () => {
    const editor = mountedEditor([P("p", "p1")]);
    const result = prepared(editor, fence(AT_CAP), "top");
    if ("empty" in result || "invalid" in result) throw new Error("expected a prepared result");
    expect(framesOf(result.blocks).map((f) => f.html)).toEqual([AT_CAP]);
  });
});

describe("outside media in AI results", () => {
  const UPLOAD = "/api/uploads/0f8e1c9a-2b3d-4e5f-8a6b-7c8d9e0f1a2b";
  const contextOf = (replaced: readonly unknown[]): AiKnowledgeContext => ({
    noteId: "n1",
    replaced: replaced as AiKnowledgeContext["replaced"],
    current: new Map(),
    fields: DEFAULT_KNOWLEDGE_FIELD_VIEW,
  });
  const cell = (inline: unknown[]) => ({ type: "tableCell", content: inline });
  const tableWith = (url: string) => ({
    type: "table",
    content: { type: "tableContent", rows: [{ cells: ["a", cell([{ type: "inlineImage", props: { url, name: "", width: 200 } }])] }] },
  });
  const finish = (markdown: string, original: unknown[] = [P("old", "p1")], placement: "top" | "nested" = "top") => {
    const editor = mountedEditor(original);
    return prepareAiResult(editor, markdown, { notes: [], placement, knowledge: contextOf(editor.document) });
  };
  const ok = (result: ReturnType<typeof finish>): PreparedResult => {
    if ("empty" in result || "invalid" in result) throw new Error(`expected a prepared result, got ${JSON.stringify(result)}`);
    return result;
  };

  it.each([
    ["a Markdown image", "![x](https://img.example/a.png)"],
    ["a reference image", "![x][r]\n\n[r]: https://img.example/a.png"],
    ["an <img>", '<img src="//img.example/a.png">'],
    ["a <video>", '<video src="https://img.example/a.mp4" poster="https://img.example/p.png"></video>'],
    ["an <audio>", '<audio src="https://img.example/a.mp3"></audio>'],
    ["an <embed>", '<embed src="https://img.example/a.pdf">'],
    ["an image in a list item", "- one\n\n  ![x](https://img.example/a.png)"],
    ["an image in a table cell", '| a |\n| --- |\n| <img src="https://img.example/a.png" width="200"> |'],
  ])("%s has no address outside the site afterwards, in both placements", (_name, media) => {
    for (const placement of ["top", "nested"] as const) {
      const result = ok(finish(`new text\n\n${media}`, undefined, placement));
      expect(JSON.stringify(result.blocks)).not.toMatch(/"url":"[^"]*img\.example/);
      expect(JSON.stringify(result.blocks)).toContain("new text");
    }
  });

  it("an uploaded image stays and isn't counted", () => {
    const result = ok(finish(`new\n\n![x](${UPLOAD})\n\n![y](https://img.example/a.png)`));
    expect(result.blocks.filter((b) => b.type === "image").map((b) => (b.props as { url: string }).url)).toEqual([UPLOAD]);
    expect(result.leftOut).toBe(1);
  });

  it.each([
    ["Chinese characters", "https://img.example/圖片.png"],
    ["an upper-case host", "https://IMG.Example/a.png"],
    ["a quote", "https://img.example/a\"b'c.png"],
    ["parentheses and a query", "https://img.example/a(1).png?x=1&y=<2>"],
  ])("outside media of the selection whose address has %s stays through a real round trip", (_name, url) => {
    const original = [
      { id: "i", type: "image", props: { url } },
      { id: "v", type: "video", props: { url: `${url}#v` } },
      { id: "t", ...tableWith(`${url}#t`) },
    ];
    const editor = mountedEditor(original);
    const markdown = aiMarkdownOf(editor.document, () => undefined);
    const result = ok(prepareAiResult(editor, `new\n\n${markdown}`, { notes: [], placement: "top", knowledge: contextOf(editor.document) }));
    expect(result.leftOut).toBe(0);
    expect(result.blocks.map((b) => b.type)).toEqual(["paragraph", "image", "video", "table"]);
    expect(JSON.stringify(result.blocks[3])).toContain("inlineImage");
    // Without the selection the same text loses all three.
    const alone = ok(prepareAiResult(editor, `new\n\n${markdown}`, { notes: [], placement: "top" }));
    expect(alone.leftOut).toBe(3);
    expect(JSON.stringify(alone.blocks)).not.toContain("inlineImage");
  });

  it("only the replaced blocks lend their addresses", () => {
    const editor = mountedEditor([P("old", "p1"), { id: "i", type: "image", props: { url: "https://img.example/a.png" } }]);
    const result = prepareAiResult(editor, "new\n\n![x](https://img.example/a.png)", {
      notes: [], placement: "top", knowledge: contextOf([editor.getBlock("p1")]),
    });
    expect(ok(result).leftOut).toBe(1);
  });

  it.each([
    "![x](https://img.example/a.png)",
    "![x](https://img.example/a.png) ![y](https://img.example/b.png)",
    "![x](https://img.example/a.png)\n\n<p></p>\n\n<p></p>",
    "![]()",
  ])("%j alone is an empty result, in both placements", (markdown) => {
    expect(finish(markdown)).toEqual({ empty: true });
    expect(finish(markdown, undefined, "nested")).toEqual({ empty: true });
  });

  it("a diagram that can load an address becomes a text code block, unless the selection had it", () => {
    const code = 'flowchart TD\n  A@{ img: "https://img.example/a.png" }';
    const fence = `\`\`\`mermaid\n${code}\n\`\`\``;
    const added = ok(finish(`new\n\n${fence}`));
    expect(added.blocks[1]).toMatchObject({ type: "codeBlock", props: { language: "text" }, content: [{ text: code }] });
    const editor = mountedEditor([{ id: "m", type: "mermaid", props: { code } }]);
    const own = `new\n\n${aiMarkdownOf(editor.document, () => undefined)}`;
    expect(ok(prepareAiResult(editor, own, { notes: [], placement: "top", knowledge: contextOf(editor.document) })).blocks[1]!.type).toBe("mermaid");
  });

  it("the converted diagram can be previewed and applied", () => {
    const editor = mountedEditor([P("old", "p1")]);
    const result = ok(prepareAiResult(editor, "```mermaid\n%%{init: {}}%%\ngraph TD\n```", { notes: [], placement: "top", knowledge: contextOf(editor.document) }));
    expect(buildPreview(editor, ["p1"], result.blocks, false).after).toEqual(result.blocks);
    expect(applyAiResult(editor, captureAnchor(editor, "note-1", ["p1"]), result).ok).toBe(true);
    expect(editor.document[0]).toMatchObject({ type: "codeBlock", props: { language: "text" } });
  });

  // What the parser is given is what a browser can request: it moves list items and `<details>` into the live document.
  const parserInput = (markdown: string, original: unknown[] = [P("old", "p1")]) => {
    const editor = mountedEditor(original);
    const parse = vi.spyOn(editor, "tryParseHTMLToBlocks");
    const result = prepareAiResult(editor, markdown, { notes: [], placement: "top", knowledge: contextOf(editor.document) });
    return { html: parse.mock.calls.map(([html]) => html as string).join("\n"), result };
  };
  const PLACES: [string, (media: string) => string][] = [
    ["a list item", (m) => `- one ${m}`],
    ["a nested list item", (m) => `- one\n  - two\n    1. three ${m}`],
    ["details", (m) => `<details><summary>more ${m}</summary><p>text</p>${m}</details>`],
    ["a table cell", (m) => `| a |\n| --- |\n| x ${m} |`],
    ["a paragraph", (m) => `text ${m}`],
  ];
  const HOST = "img.example";
  it.each(
    PLACES.flatMap(([place, wrap]) =>
      [
        `<img src="https://${HOST}/a.png">`,
        `<img src="//${HOST}/a.png" srcset="https://${HOST}/b.png 2x">`,
        `<picture><source srcset="https://${HOST}/a.png"><img src="https://${HOST}/b.png"></picture>`,
        `<video src="https://${HOST}/a.mp4" poster="https://${HOST}/a.png"><source src="https://${HOST}/b.mp4"><track src="https://${HOST}/c.vtt"></video>`,
        `<audio src="https://${HOST}/a.mp3"><source src="https://${HOST}/b.mp3"></audio>`,
        `<embed src="https://${HOST}/a.pdf">`,
        `<object data="https://${HOST}/a.pdf"></object>`,
        `<iframe src="https://${HOST}/"></iframe>`,
        `<input type="image" src="https://${HOST}/a.png">`,
        `<link rel="stylesheet" href="https://${HOST}/a.css">`,
        `<svg><image href="https://${HOST}/a.png"/><use xlink:href="https://${HOST}/a.svg#x"/><rect fill="url(https://${HOST}/a.svg#x)"/></svg>`,
        `<span style="background: url(https://${HOST}/a.png)">s</span>`,
        `<span background="https://${HOST}/a.png">s</span>`,
      ].map((media) => [place, media, wrap(media)] as const),
    ),
  )("in %s, %s doesn't reach the parser with its address", (_place, _media, markdown) => {
    const { html, result } = parserInput(`new text\n\n${markdown}`);
    if (!("invalid" in result)) expect(html).toContain("new text");
    expect(html).not.toContain(HOST);
  });

  it.each([
    ["a list item", "- one\n\n  IMG"],
    ["a nested list item", "- one\n  - two\n\n    IMG"],
    ["details", "<details><summary>more</summary><p>text</p>IMG</details>"],
    ["a table cell", "| a |\n| --- |\n| x IMG |"],
  ])("an outside image in %s is still counted, and the text around it stays", (_place, markdown) => {
    const result = ok(parserInput(`new text\n\n${markdown.replace("IMG", `<img src="https://${HOST}/a.png">`)}`).result);
    expect(result.leftOut).toBe(1);
    expect(JSON.stringify(result.blocks)).toContain("new text");
    expect(JSON.stringify(result.blocks)).not.toMatch(/about:blank|"type":"(image|inlineImage)"/);
  });

  it.each(PLACES)("in %s, an outside image of the selection and an uploaded one stay, and links aren't touched", (_place, wrap) => {
    const markdown = wrap(`<img src="https://IMG.example/圖.png"> <img src="${UPLOAD}"> <a href="https://${HOST}/page">x</a>`);
    const { html, result } = parserInput(markdown, [{ id: "i", type: "image", props: { url: "https://img.example/%E5%9C%96.png" } }]);
    expect(html).toContain('src="https://IMG.example/圖.png"');
    expect(html).toContain(`src="${UPLOAD}"`);
    expect(html).toContain(`href="https://${HOST}/page"`);
    expect(ok(result).leftOut).toBe(0);
  });

  it("a Markdown image in a list item doesn't reach the parser with its address", () => {
    const { html, result } = parserInput(`- ![x](https://${HOST}/a.png)`);
    expect(html).not.toContain(HOST);
    expect(ok(result).leftOut).toBe(1);
  });

  it("HTML that turns into another tree when parsed again is checked again", () => {
    const base = document.baseURI;
    const html = `<form><math><mtext></form><form><mglyph><style></math><img src="https://${HOST}/a.png"></style></mglyph></form></mtext></math><img src="https://${HOST}/b.png">`;
    const once = syntaxCheckRoot(syntaxCheckRoot(html).innerHTML);
    expect(syntaxCheckRoot(html).querySelectorAll("img")).toHaveLength(1);
    expect(once.querySelectorAll("img")).toHaveLength(2);
    const out = withoutOutsideLoads(html, base, new Set());
    expect(out).not.toBeNull();
    expect(syntaxCheckRoot(out!.html).querySelectorAll(`img[src*="${HOST}"]`)).toHaveLength(0);
    const plain = `<img src="https://${HOST}/a.png"><plaintext>x`;
    expect(withoutOutsideLoads(plain, base, new Set())).toBeNull();
  });

  it("HTML without outside media comes back as it was", () => {
    const html = `<pre>\n\nx</pre><p style="color:red">a</p><img src="${UPLOAD}"><input type="checkbox">`;
    expect(withoutOutsideLoads(html, document.baseURI, new Set())).toEqual({ html, removedCellImages: 0 });
  });

  it("a frame of the AI is left as it is", () => {
    expect(ok(finish("```frame\n<img src=x>\n```")).blocks[0]!.type).toBe("frame");
  });
});

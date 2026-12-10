/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view and BlockNote's prototype directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor, markdownToHTML } from "@blocknote/core";
import type { SiteLinkCandidate } from "@knotebook/shared";
import type { EditorRef } from "@/components/wikilink/menu";
import { attachTestElementRenderer } from "@/test/element-renderer";
import { createFakeDataTransfer } from "@/test/drag-fixtures";
import { P, type AnyEditor } from "@/test/columns-fixtures";
import { cellImagePositions, cellImageUrl, selectCellImage, tableWithImages } from "@/test/cell-image-fixtures";
import type { HashTagHooksRef } from "@/collab/hash-tag-input";
import { createMarkdownPasteHandler } from "@/collab/paste";
import { relativizeCellImageUploads, withCellImageMarking } from "./paste-marking";

// Real NoteEditor options, mounted, with real DOM paste/drop/copy events. toast is replaced as in `components/NoteEditor.test.ts` (media blocking calls it).
const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", () => ({ toast: toastMock }));
const markThrows = vi.hoisted(() => ({ on: false }));
vi.mock("@knotebook/shared", async (importOriginal) => {
  const real = await importOriginal<typeof import("@knotebook/shared")>();
  return {
    ...real,
    markCellImagesInHtml: (html: string, base: string) => {
      if (markThrows.on) throw new Error("mark boom");
      return real.markCellImagesInHtml(html, base);
    },
  };
});
const { buildNoteEditorOptions } = await import("@/components/NoteEditor");

type Options = ReturnType<typeof buildNoteEditorOptions>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  markThrows.on = false;
  vi.restoreAllMocks();
  while (cleanups.length) cleanups.pop()!();
});

const ORIGIN = window.location.origin;
const ALPHA: SiteLinkCandidate = { id: "11111111-1111-4111-8111-111111111111", title: "Alpha", slug: "alpha", groupId: null, ownerHandle: "alice" };

function mount(o: { onDefault?: (options: unknown) => void; siteLinks?: boolean; hashTagHooks?: HashTagHooksRef } = {}): AnyEditor {
  const doc = new Y.Doc();
  const editorRef: EditorRef = { current: null };
  const opts: Options = buildNoteEditorOptions({
    doc,
    provider: { awareness: null } as never,
    user: { id: "u1", name: "Ann" },
    language: "en",
    translate: (k) => k,
    editorRef,
    noteId: "n",
    siteLinks: { current: o.siteLinks ? { origin: ORIGIN, notes: () => [ALPHA], schedule: () => {} } : null },
    hashTagHooks: o.hashTagHooks,
  });
  if (o.onDefault) {
    const inner = opts.pasteHandler!;
    const onDefault = o.onDefault;
    opts.pasteHandler = (args) =>
      inner({
        ...args,
        defaultPasteHandler: (options) => {
          onDefault(options);
          return args.defaultPasteHandler(options);
        },
      });
  }
  const editor = BlockNoteEditor.create(opts) as unknown as AnyEditor;
  editorRef.current = editor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  editor.mount(container);
  attachTestElementRenderer(editor);
  cleanups.push(() => {
    editor.unmount();
    container.remove();
    doc.destroy();
  });
  editor.replaceBlocks(editor.document, [P("top"), tableWithImages([["c1", "c2"]], "tbl")]);
  return editor;
}

type Summary = Array<Record<string, unknown>>;
function summarize(blocks: readonly any[]): Summary {
  return blocks.map((b) => {
    if (b.type === "table")
      return { table: b.content.rows.map((r: any) => r.cells.map((c: any) => (c.content ?? []).map((x: any) => (x.type === "text" ? x.text : `[${x.type} ${x.props.url} ${x.props.width} ${x.props.name}]`)).join(""))) };
    const inner = Array.isArray(b.content) ? b.content.map((x: any) => (x.type === "text" ? x.text : `[${x.type}]`)).join("") : (b.props?.url ?? "");
    return { [b.type]: inner, ...(b.children?.length ? { children: summarize(b.children) } : {}) };
  });
}
const summary = (editor: AnyEditor): Summary => summarize(editor.document);

function caretAfter(editor: AnyEditor, word: string): void {
  const view = editor.prosemirrorView as any;
  let pos = -1;
  view.state.doc.descendants((n: any, p: number) => {
    if (pos === -1 && n.isText && n.text.includes(word)) pos = p + n.text.indexOf(word) + word.length;
    return pos === -1;
  });
  let base = view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  view.dispatch(view.state.tr.setSelection(base.fromJSON(view.state.doc, { type: "text", anchor: pos, head: pos })));
}

function textPos(editor: AnyEditor, word: string): number {
  let pos = -1;
  (editor.prosemirrorView as any).state.doc.descendants((n: any, p: number) => {
    if (pos === -1 && n.isText && n.text.includes(word)) pos = p + n.text.indexOf(word) + word.length;
    return pos === -1;
  });
  return pos;
}

const clipboard = (data: Record<string, string>) => ({ types: Object.keys(data), items: [], files: [], getData: (t: string) => data[t] ?? "" });

function paste(editor: AnyEditor, data: Record<string, string>): void {
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: clipboard(data) });
  editor.prosemirrorView!.dom.dispatchEvent(event);
}

function drop(editor: AnyEditor, pos: number, data: Record<string, string>): void {
  const view = editor.prosemirrorView as any;
  view.posAtCoords = () => ({ pos, inside: -1 });
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { ...clipboard(data), dropEffect: "none", effectAllowed: "all" } });
  Object.defineProperty(event, "clientX", { value: 0 });
  Object.defineProperty(event, "clientY", { value: 0 });
  view.dom.dispatchEvent(event);
}

function collectUncaught(): unknown[] {
  const uncaught: unknown[] = [];
  const onError = (e: ErrorEvent) => void uncaught.push(e.error);
  window.addEventListener("error", onError);
  cleanups.push(() => window.removeEventListener("error", onError));
  return uncaught;
}

const WEB_TABLE = `<table><tr><td><img src="https://x/a.png" alt="a"></td></tr></table>`;
const MD_TABLE = `| h |\n| --- |\n| <img src="https://x/a.png" width="200"> |`;
const TSV = "名稱\tfile\nlogo\tfile_name_v2.png";
const TSV_HTML = `<table><tr><td>名稱</td><td>file</td></tr><tr><td><img src="https://x/a.png" alt="logo"></td><td>file_name_v2.png</td></tr></table>`;
const TSV_HTML_NO_IMAGE = `<table><tr><td>名稱</td><td>file</td></tr><tr><td>logo</td><td>file_name_v2.png</td></tr></table>`;

/** The clipboard's `blocknote/html` from a real copy of a whole table (NodeSelection on the table node, as the side menu selects it). */
function copiedTableHtml(rows: Parameters<typeof tableWithImages>[0]): string {
  const editor = mount();
  editor.replaceBlocks(editor.document, [tableWithImages(rows)]);
  const view = editor.prosemirrorView as any;
  let tablePos = -1;
  view.state.doc.descendants((n: any, p: number) => {
    if (tablePos === -1 && n.type.name === "table") tablePos = p;
    return tablePos === -1;
  });
  let base = view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  view.dispatch(view.state.tr.setSelection(base.fromJSON(view.state.doc, { type: "node", anchor: tablePos })));
  const store = createFakeDataTransfer([], { store: true });
  const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: store });
  view.dom.dispatchEvent(event);
  return store.getData("blocknote/html");
}

const IMG_A = (width: number, name: string) => `[inlineImage https://x/a.png ${width} ${name}]`;

describe("cell images in pasted content", () => {
  it("PM1 text/html from a web page, pasted in a cell: the image lands in the cell with its width and name", () => {
    const editor = mount();
    caretAfter(editor, "c1");
    paste(editor, { "text/html": WEB_TABLE });
    expect(summary(editor)).toEqual([{ paragraph: "top" }, { table: [[IMG_A(160, "a"), "c2"]] }]);
  });

  it("PM2 text/html from a web page, pasted at top level: the table keeps its image", () => {
    const editor = mount();
    caretAfter(editor, "top");
    paste(editor, { "text/html": WEB_TABLE });
    expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [[IMG_A(160, "a")]] }] }, { table: [["c1", "c2"]] }]);
  });

  it("PM3 text/markdown pipe table with an <img>, pasted in a cell: the image lands in a cell with width 200", () => {
    const editor = mount();
    caretAfter(editor, "c1");
    paste(editor, { "text/markdown": MD_TABLE });
    expect(summary(editor)).toEqual([{ paragraph: "top" }, { table: [["h", "c2"], [IMG_A(200, ""), ""]] }]);
  });

  it("PM4 text/markdown pipe table with an <img>, pasted at top level: the table keeps its image", () => {
    const editor = mount();
    caretAfter(editor, "top");
    paste(editor, { "text/markdown": MD_TABLE });
    expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["h"], [IMG_A(200, "")]] }] }, { table: [["c1", "c2"]] }]);
  });

  it("PM5 markdown-looking text/plain with an <img> in a table, pasted in a cell: the image lands in a cell", () => {
    const editor = mount();
    caretAfter(editor, "c1");
    paste(editor, { "text/plain": MD_TABLE });
    expect(summary(editor)).toEqual([{ paragraph: "top" }, { table: [["h", "c2"], [IMG_A(200, ""), ""]] }]);
  });

  it("PM6 markdown-looking text/plain with an <img> in a table, pasted at top level: the table keeps its image", () => {
    const editor = mount();
    caretAfter(editor, "top");
    paste(editor, { "text/plain": MD_TABLE });
    expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["h"], [IMG_A(200, "")]] }] }, { table: [["c1", "c2"]] }]);
  });

  it("PM7 blocknote/html of a copied table with a cell image, pasted in a cell: the image lands in the cell", () => {
    const html = copiedTableHtml([[["a", { url: "https://x/a.png", width: 200, name: "nm" }, "b"]]]);
    const editor = mount();
    caretAfter(editor, "c1");
    paste(editor, { "blocknote/html": html });
    expect(summary(editor)).toEqual([{ paragraph: "top" }, { table: [[`a${IMG_A(200, "nm")}b`, "c2"]] }]);
  });

  it("PM8 blocknote/html of a copied table with a cell image, pasted at top level: the table keeps its image", () => {
    const html = copiedTableHtml([[["a", { url: "https://x/a.png", width: 200, name: "nm" }, "b"]]]);
    const editor = mount();
    caretAfter(editor, "top");
    paste(editor, { "blocknote/html": html });
    expect(summary(editor)).toEqual([{ paragraph: "top" }, { table: [[`a${IMG_A(200, "nm")}b`]] }, { table: [["c1", "c2"]] }]);
  });

  describe("PM9 without cell images the result is unchanged", () => {
    // Constants recorded from the behaviour before cell images were marked on paste.
    it("PM9a text/html: same document, and BlockNote parses the clipboard string as is", () => {
      const html = `<P CLASS=lead>plain <B>bold</B></P><TABLE><TR><TD>x</TD></TR></TABLE>`;
      const seen: string[] = [];
      const original = BlockNoteEditor.prototype.pasteHTML;
      vi.spyOn(BlockNoteEditor.prototype, "pasteHTML").mockImplementation(function (this: any, h: string, raw?: boolean) {
        seen.push(h);
        return original.call(this, h, raw);
      });
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/html": html, "text/plain": "plain bold\nx" });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(html);
      expect(summary(editor)).toEqual([{ paragraph: "topplain bold" }, { table: [["x"]] }, { table: [["c1", "c2"]] }]);
    });

    it("PM9b text/markdown", () => {
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/markdown": "| h |\n| --- |\n| x |" });
      expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["h"], ["x"]] }] }, { table: [["c1", "c2"]] }]);
    });

    it("PM9c markdown-looking text/plain", () => {
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/plain": "| h |\n| --- |\n| x |" });
      expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["h"], ["x"]] }] }, { table: [["c1", "c2"]] }]);
    });

    it("PM9d blocknote/html", () => {
      const html = copiedTableHtml([["x"]]);
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "blocknote/html": html });
      expect(summary(editor)).toEqual([{ paragraph: "top" }, { table: [["x"]] }, { table: [["c1", "c2"]] }]);
    });
  });

  it("PM10 a 1px-wide or 2px-tall cell image is not kept; a 16px one is kept at width 32", () => {
    const editor = mount();
    caretAfter(editor, "top");
    paste(editor, {
      "text/html": `<table><tr><td><img src="https://x/1.png" width="1"></td><td><img src="https://x/2.png" height="2"></td><td><img src="https://x/3.png" width="16"></td></tr></table>`,
    });
    expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["", "", "[inlineImage https://x/3.png 32 ]"]] }] }, { table: [["c1", "c2"]] }]);
  });

  describe("PM18 a cell image whose address writes would refuse is not kept", () => {
    const cells = [`<img src="file:///C:/Users/a/clip_image001.png" width="100">`, `<img src="javascript:alert(1)" width="100">`, `<img src="https://x/a.png" width="100">`];

    it("PM18a text/html with file:, javascript: and https images: only the https one becomes a cell image", () => {
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/html": `<table><tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr></table>` });
      expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["", "", IMG_A(100, "")]] }] }, { table: [["c1", "c2"]] }]);
    });

    it("PM18b the same images in a markdown pipe table", () => {
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/markdown": `| a | b | c |\n| --- | --- | --- |\n| ${cells.join(" | ")} |` });
      expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["a", "b", "c"], ["", "", IMG_A(100, "")]] }] }, { table: [["c1", "c2"]] }]);
    });

    it("PM18c a relative address resolves against the page and is kept", () => {
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/html": `<table><tr><td><img src="/img/a.png" width="100"></td></tr></table>` });
      expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [["[inlineImage /img/a.png 100 ]"]] }] }, { table: [["c1", "c2"]] }]);
    });
  });

  it("PM11 a web table copied as HTML plus a markdown-looking TSV: BlockNote is told to prefer the HTML, so the table and image survive", () => {
    const options: unknown[] = [];
    const editor = mount({ onDefault: (o) => options.push(o) });
    caretAfter(editor, "top");
    paste(editor, { "text/html": TSV_HTML, "text/plain": TSV });
    expect(options).toEqual([{ prioritizeMarkdownOverHTML: false }]);
    expect(summary(editor)).toEqual([
      { paragraph: "top", children: [{ table: [["名稱", "file"], [IMG_A(160, "logo"), "file_name_v2.png"]] }] },
      { table: [["c1", "c2"]] },
    ]);

    const plainOptions: unknown[] = [];
    const other = mount({ onDefault: (o) => plainOptions.push(o) });
    caretAfter(other, "top");
    paste(other, { "text/html": TSV_HTML_NO_IMAGE, "text/plain": TSV });
    expect(plainOptions).toEqual([undefined]);
  });

  it("PM11b plain text with markdown structure does not take over HTML that has cell images", () => {
    const options: unknown[] = [];
    const editor = mount({ onDefault: (o) => options.push(o) });
    caretAfter(editor, "top");
    paste(editor, { "text/html": `<ul><li>a</li><li>b</li></ul>${TSV_HTML}`, "text/plain": `- a\n- b\n${TSV}` });
    expect(options).toEqual([{ prioritizeMarkdownOverHTML: false }]);
    expect(JSON.stringify(summary(editor))).toContain(IMG_A(160, "logo"));
  });

  describe("PM12 every BlockNote paste branch goes through the marking wrapper", () => {
    function spyPrototype() {
      const calls: Array<{ self: unknown; ownHTML: boolean; ownMarkdown: boolean; args: unknown[] }> = [];
      const original = BlockNoteEditor.prototype.pasteHTML;
      vi.spyOn(BlockNoteEditor.prototype, "pasteHTML").mockImplementation(function (this: any, ...args: [string, boolean?]) {
        calls.push({ self: this, ownHTML: Object.hasOwn(this, "pasteHTML"), ownMarkdown: Object.hasOwn(this, "pasteMarkdown"), args });
        return original.apply(this, args);
      });
      const markdown = vi.spyOn(BlockNoteEditor.prototype, "pasteMarkdown");
      return { calls, markdown };
    }

    // Compared as a boolean: a failing diff of the editor object itself would print the whole editor.
    const seenBy = (calls: Array<{ self: unknown }>, editor: AnyEditor) => calls.map((c) => ({ ...c, self: c.self === editor }));
    const restored = (editor: AnyEditor) => [Object.hasOwn(editor, "pasteHTML"), Object.hasOwn(editor, "pasteMarkdown")];

    it("PM12a text/html branch: the wrapped pasteHTML calls the prototype method on the editor", () => {
      const { calls, markdown } = spyPrototype();
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/html": "<p>hello <b>world</b></p>", "text/plain": "hello world" });
      expect(seenBy(calls, editor)).toEqual([{ self: true, ownHTML: true, ownMarkdown: true, args: ["<p>hello <b>world</b></p>", false] }]);
      expect(markdown).not.toHaveBeenCalled();
      expect(restored(editor)).toEqual([false, false]);
    });

    it("PM12b markdown-looking text/plain branch: the wrapped pasteMarkdown parses through pasteHTML on the editor", () => {
      const { calls, markdown } = spyPrototype();
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/html": TSV_HTML_NO_IMAGE, "text/plain": TSV });
      expect(seenBy(calls, editor)).toEqual([{ self: true, ownHTML: true, ownMarkdown: true, args: [markdownToHTML(TSV), false] }]);
      expect(markdown).not.toHaveBeenCalled();
      expect(restored(editor)).toEqual([false, false]);
    });

    it("PM12c plain-text-as-markdown branch: the wrapped pasteMarkdown is used and the document is unchanged", () => {
      const { calls, markdown } = spyPrototype();
      const editor = mount();
      caretAfter(editor, "top");
      const before = summary(editor);
      paste(editor, { "text/plain": "  \n " });
      expect(seenBy(calls, editor)).toEqual([{ self: true, ownHTML: true, ownMarkdown: true, args: ["", false] }]);
      expect(markdown).not.toHaveBeenCalled();
      expect(summary(editor)).toEqual(before);
      expect(restored(editor)).toEqual([false, false]);
    });

    it("PM12d the instance methods are removed again when the default flow throws", () => {
      const editor = mount();
      let wrappedDuringCall: boolean[] = [];
      expect(() =>
        createMarkdownPasteHandler()({
          event: { clipboardData: clipboard({ "text/html": "<p>x</p>", "text/plain": "x" }) } as unknown as ClipboardEvent,
          editor: editor as never,
          defaultPasteHandler: () => {
            wrappedDuringCall = restored(editor);
            throw new Error("default boom");
          },
        }),
      ).toThrow("default boom");
      expect(wrappedDuringCall).toEqual([true, true]);
      expect(restored(editor)).toEqual([false, false]);
    });

    it("PM12e a nested wrapping call leaves the outer wrappers in place until the outer call returns", () => {
      const { calls } = spyPrototype();
      const editor = mount();
      caretAfter(editor, "top");
      let afterInner: boolean[] = [];
      withCellImageMarking(editor, () => {
        withCellImageMarking(editor, () => {});
        afterInner = restored(editor);
        editor.pasteHTML(WEB_TABLE);
      });
      expect(afterInner).toEqual([true, true]);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args[0]).toContain('data-inline-content-type="inlineImage"');
      expect(restored(editor)).toEqual([false, false]);
    });
  });

  it("PM13 marking throws: the clipboard string is pasted as before, nothing is thrown", () => {
    const uncaught = collectUncaught();
    markThrows.on = true;
    const editor = mount();
    caretAfter(editor, "top");
    paste(editor, { "text/html": WEB_TABLE });
    expect(uncaught).toEqual([]);
    expect(summary(editor)).toEqual([{ paragraph: "top", children: [{ table: [[""]] }] }, { table: [["c1", "c2"]] }]);
  });

  describe("PM14 paste post-processing still runs on the wrapped path", () => {
    const emptyNote = (editor: AnyEditor): AnyEditor => {
      editor.replaceBlocks(editor.document, [P("")]);
      editor.setTextCursorPosition(editor.document[0]!, "start");
      return editor;
    };

    it("PM14a a ```mermaid code block from HTML becomes a mermaid block", () => {
      const editor = emptyNote(mount());
      paste(editor, { "text/plain": "graph LR; P-->Q;", "text/html": '<pre><code class="language-mermaid">graph LR; P-->Q;</code></pre>' });
      expect(editor.document.map((b) => b.type)).toContain("mermaid");
    });

    it("PM14b a ```mermaid fence in plain text becomes a mermaid block", () => {
      const editor = emptyNote(mount());
      paste(editor, { "text/plain": "```mermaid\ngraph TD; A-->B;\n```\n" });
      expect(editor.document.map((b) => b.type)).toContain("mermaid");
    });

    it("PM14c an on-site link in pasted HTML becomes a wikilink", () => {
      const editor = mount({ siteLinks: true });
      caretAfter(editor, "top");
      paste(editor, { "text/html": '<a href="/n/alice/alpha">x</a>', "text/plain": "x" });
      expect((editor.document[0]!.content as Array<{ type: string }>).map((n) => n.type)).toEqual(["text", "wikilink"]);
    });

    it("PM14d a #tag line pasted at the start of the note is handed to the tag hook", () => {
      const applied: string[][] = [];
      const hooks: HashTagHooksRef = { current: null };
      const editor = mount({ hashTagHooks: hooks });
      hooks.current = {
        applyHash: (input) => void applied.push(input.names),
        currentTagNames: () => [],
        undoBoundary: () => {},
        notify: () => {},
        active: () => ({ editor, view: editor.prosemirrorView }),
      };
      emptyNote(editor);
      paste(editor, { "text/plain": "#alpha   #beta" });
      expect(applied).toEqual([["alpha", "beta"]]);
    });
  });

  it("PM15 HTML dragged in from outside keeps its cell image, dropped in a cell or at top level", () => {
    const inCell = mount();
    drop(inCell, textPos(inCell, "c1"), { "text/html": WEB_TABLE });
    expect(summary(inCell)).toEqual([{ paragraph: "top" }, { table: [[IMG_A(160, "a")]] }, { table: [["c1", "c2"]] }]);

    const atTop = mount();
    drop(atTop, textPos(atTop, "top"), { "text/html": WEB_TABLE });
    expect(summary(atTop)).toEqual([{ paragraph: "top", children: [{ table: [[IMG_A(160, "a")]] }] }, { table: [["c1", "c2"]] }]);
  });

  it("PM16 copying a selected cell image with an unsafe url exports no javascript: url, and its text/html pastes back as a cell image", () => {
    const editor = mount();
    editor.replaceBlocks(editor.document, [P("top"), tableWithImages([[["a", { url: "javascript:alert(1)", width: 200, name: "j" }, "b"], "c2"]], "tbl")]);
    selectCellImage(editor, cellImagePositions(editor)[0]!);
    const store = createFakeDataTransfer([], { store: true });
    const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: store });
    editor.prosemirrorView!.dom.dispatchEvent(event);

    expect(store.types).toEqual(["blocknote/html", "text/html", "text/plain"]);
    for (const type of store.types) expect(store.getData(type)).not.toContain("javascript:");
    const html = store.getData("text/html");
    expect(html).toContain('data-inline-content-type="inlineImage"');

    caretAfter(editor, "c2");
    paste(editor, { "text/html": html });
    expect(summary(editor)).toEqual([{ paragraph: "top" }, { table: [["a[inlineImage javascript:alert(1) 200 j]b", "c2[inlineImage about:blank 200 j]"]] }]);
  });

  describe("PM17 this site's absolute upload urls become relative", () => {
    const U = cellImageUrl(1);
    const cellUrls = (editor: AnyEditor): string[] => cellImagePositions(editor).map((pos) => (editor.prosemirrorState.doc.nodeAt(pos)!.attrs as { url: string }).url);
    const row = (...srcs: string[]) => `<table><tr>${srcs.map((src) => `<td><img src="${src}" alt="a"></td>`).join("")}</tr></table>`;

    it("PM17a pasted HTML: a same-origin upload url is stored relative; other origins, other paths, queries and credentials stay as they are", () => {
      const editor = mount();
      caretAfter(editor, "top");
      const others = [`https://other.example${U}`, `${ORIGIN}/img/a.png`, `${ORIGIN}${U}?v=1`, `${ORIGIN.replace("//", "//bob:pw@")}${U}`];
      paste(editor, { "text/html": row(`${ORIGIN}${U}`, ...others) });
      expect(cellUrls(editor)).toEqual([U, ...others]);
    });

    it("PM17b an already marked image (a copied cell image whose src the browser made absolute) is stored relative", () => {
      const editor = mount();
      caretAfter(editor, "c2");
      paste(editor, { "text/html": `<img data-inline-content-type="inlineImage" src="${ORIGIN}${U}" width="200" alt="pic">` });
      expect(cellUrls(editor)).toEqual([U]);
    });

    it("PM17c HTML dropped from outside is stored relative", () => {
      const editor = mount();
      drop(editor, textPos(editor, "top"), { "text/html": row(`${ORIGIN}${U}`) });
      expect(cellUrls(editor)).toEqual([U]);
    });

    it("PM17d a markdown table whose <img> has an absolute same-origin upload url is stored relative", () => {
      const editor = mount();
      caretAfter(editor, "top");
      paste(editor, { "text/markdown": `| h |\n| --- |\n| <img src="${ORIGIN}${U}" width="200"> |` });
      expect(cellUrls(editor)).toEqual([U]);
    });

    it("PM17e without such a url the string is passed on untouched", () => {
      const html = `<TABLE><TR><TD><IMG SRC=https://x/a.png></TD></TR></TABLE>`;
      expect(relativizeCellImageUploads(html)).toBe(html);
      const marked = `<img data-inline-content-type="inlineImage" src="${U}">`;
      expect(relativizeCellImageUploads(marked)).toBe(marked);
      for (const src of [`https://other.example${U}`, `${ORIGIN}${U}?v=1`]) {
        const unnormalized = `<TD><IMG data-inline-content-type=inlineImage SRC=${src}></TD>`;
        expect(relativizeCellImageUploads(unnormalized)).toBe(unnormalized);
      }
    });
  });
});

describe("withCellImageMarking when it doesn't wrap the prototype methods", () => {
  const prepare = (html: string) => html.replace(/<img[^>]*>/g, "");

  function plainEditor() {
    const pasteHTML = vi.fn();
    const pasteMarkdown = vi.fn();
    return { editor: { pasteHTML, pasteMarkdown }, pasteHTML, pasteMarkdown };
  }

  it("HTML still goes through prepare, raw HTML doesn't, and the methods are put back", () => {
    const { editor, pasteHTML, pasteMarkdown } = plainEditor();
    withCellImageMarking(
      editor,
      () => {
        editor.pasteHTML('<p>a</p><img src="file:///a.png">');
        editor.pasteHTML('<img src="file:///raw.png">', true);
      },
      prepare,
    );
    expect(pasteHTML.mock.calls).toEqual([
      ["<p>a</p>", false],
      ['<img src="file:///raw.png">', true],
    ]);
    expect(editor.pasteHTML).toBe(pasteHTML);
    expect(editor.pasteMarkdown).toBe(pasteMarkdown);
  });

  it("markdown that prepare changes is pasted as the prepared HTML; other markdown keeps the editor's own path", () => {
    const { editor, pasteHTML, pasteMarkdown } = plainEditor();
    withCellImageMarking(
      editor,
      () => {
        editor.pasteMarkdown("text ![x](file:///a.png)");
        editor.pasteMarkdown("- plain");
      },
      prepare,
    );
    expect(pasteHTML).toHaveBeenCalledTimes(1);
    expect(pasteHTML.mock.calls[0]![0]).toBe(prepare(markdownToHTML("text ![x](file:///a.png)")));
    expect(pasteHTML.mock.calls[0]![0]).not.toContain("<img");
    expect(pasteMarkdown.mock.calls).toEqual([["- plain"]]);
  });
});

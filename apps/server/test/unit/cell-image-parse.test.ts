import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";
import { EditorSession } from "../../src/notes/editing/session.js";
import { BLOCKED_MEDIA_URL, markCellImages, markCellImagesInHtml } from "@knotebook/shared";

const rt = new EditingRuntime({ baseUrl: "http://localhost/" }); rt.installGlobals();
type Ed = EditorSession["editor"];

const withSession = async <T>(fn: (ed: Ed) => T, doc = new Y.Doc()): Promise<T> => {
  const s = await EditorSession.open(rt, doc);
  try {
    return fn(s.editor);
  } finally {
    s.close();
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple
type Any = any;
const UPLOAD = "/api/uploads/0f8e1c9a-2b3d-4e5f-8a6b-7c8d9e0f1a2b";
const BASE = "http://localhost/";
const MARK = 'data-inline-content-type="inlineImage"';
const inTable = (cell: string) => `<table><tr><td>${cell}</td></tr></table>`;
const parse = (html: string) => withSession(ed => ed.tryParseHTMLToBlocks(html) as Any[]);
const cells = (blocks: Any[]): Any[][] => {
  const table = blocks.find(b => b.type === "table");
  if (!table) throw new Error("no table");
  return table.content.rows.flatMap((r: Any) => r.cells.map((c: Any) => c.content));
};
const firstCell = async (html: string): Promise<Any[]> => cells(await parse(html))[0]!;
const imagesIn = (content: Any[]) => content.filter(n => n.type === "inlineImage");
const stripIds = (v: Any): Any =>
  Array.isArray(v) ? v.map(stripIds) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "id").map(([k, x]) => [k, stripIds(x)])) : v;
const widthOf = async (attr: string): Promise<number> => imagesIn(await firstCell(inTable(`<img ${MARK} src="${UPLOAD}" ${attr}>`)))[0]!.props.width;

describe("parsing a marked table-cell image", () => {
  it("CI1 a marked img directly in a cell becomes one inlineImage with url, alt as name and width", async () => {
    const content = await firstCell(inTable(`<img ${MARK} src="${UPLOAD}" width="200" alt="a|b">`));
    expect(content).toEqual([{ type: "inlineImage", props: { url: UPLOAD, name: "a|b", width: 200, uploadKey: "" } }]);
  });

  it("CI2 a marked img inside a paragraph in a cell keeps the text on both sides", async () => {
    const content = await firstCell(inTable(`<p>x<img ${MARK} src="${UPLOAD}" width="200">y</p>`));
    expect(content).toEqual([
      { type: "text", text: "x", styles: {} },
      { type: "inlineImage", props: { url: UPLOAD, name: "", width: 200, uploadKey: "" } },
      { type: "text", text: "y", styles: {} },
    ]);
  });

  it("CI3 the width attribute is rounded and clamped to 32..4000, anything else falls back to 160", async () => {
    expect(await widthOf('width="100%"')).toBe(160);
    expect(await widthOf('width="80.5"')).toBe(81);
    expect(await widthOf('width="5000"')).toBe(4000);
    expect(await widthOf('width="16"')).toBe(32);
    expect(await widthOf("")).toBe(160);
    expect(await widthOf('width="abc"')).toBe(160);
  });

  it("CI4 the name comes only from alt, not from a legacy name attribute", async () => {
    const [img] = imagesIn(await firstCell(inTable(`<img ${MARK} name="x" src="${UPLOAD}">`)));
    expect(img.props.name).toBe("");
  });

  it("CI5 uploadKey is never read from HTML", async () => {
    const [img] = imagesIn(await firstCell(inTable(`<img ${MARK} uploadkey="k" data-upload-key="k2" src="${UPLOAD}">`)));
    expect(img.props.uploadKey).toBe("");
  });

  it("CI6 a marked img with a data: or empty src is dropped", async () => {
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="data:image/png;base64,AAAA">`)))).toEqual([]);
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="">`)))).toEqual([]);
  });

  it("CI11 a data: src is dropped regardless of case, surrounding whitespace or tabs and newlines inside the scheme; a whitespace-only src counts as empty", async () => {
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="DATA:image/png;base64,AAAA">`)))).toEqual([]);
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="  data:image/png;base64,AAAA">`)))).toEqual([]);
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="da\nta:image/png;base64,AAAA">`)))).toEqual([]);
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="d\ta\tt\ta:image/png;base64,AAAA">`)))).toEqual([]);
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="   ">`)))).toEqual([]);
    expect(imagesIn(await firstCell(inTable(`<img ${MARK} src="data.png">`)))).toHaveLength(1);
  });

  it("CI14 the url is the src attribute as written, so a relative upload address stays relative in a live document", async () => {
    const rule = await withSession(ed => (ed.pmSchema.nodes.inlineImage as Any).spec.parseDOM[0]);
    const img = document.createElement("img");
    img.setAttribute("data-inline-content-type", "inlineImage");
    img.setAttribute("src", UPLOAD);
    expect(img.src).toBe(`http://localhost${UPLOAD}`);
    expect(rule.getAttrs(img)).toMatchObject({ url: UPLOAD });
  });

  it("CI13 the inlineImage node is an inline atom that can be node-selected but not dragged unselected", async () => {
    const spec = await withSession(ed => (ed.pmSchema.nodes.inlineImage as Any).spec);
    expect(spec).toMatchObject({ inline: true, group: "inline", atom: true, selectable: true, draggable: false, marks: "" });
  });
});

// Blocks these inputs parsed to before inlineImage existed.
const UNMARKED_PARAGRAPH = [
  { type: "paragraph", props: { backgroundColor: "default", textColor: "default", textAlignment: "left" }, content: [{ type: "text", text: "ab", styles: {} }], children: [] },
];
const UNMARKED_LINE = [
  {
    type: "image",
    props: { textAlignment: "left", backgroundColor: "default", name: "", url: "/api/uploads/u1", caption: "", showPreview: true, previewWidth: 300 },
    children: [],
  },
];

describe("unmarked images parse as before", () => {
  it("CI7 an unmarked img in a cell is still dropped; unmarked paragraph and standalone images are unchanged", async () => {
    expect(imagesIn(await firstCell(inTable('<img src="/api/uploads/u1">')))).toEqual([]);
    expect(stripIds(await parse('<p>a<img src="/api/uploads/u1" width="300">b</p>'))).toEqual(UNMARKED_PARAGRAPH);
    expect(stripIds(await parse('<img src="/api/uploads/u1" width="300">'))).toEqual(UNMARKED_LINE);
  });
});

const tableOf = (...cellContents: Any[][]) => [
  { type: "table", content: { type: "tableContent", rows: [{ cells: cellContents.map(content => ({ type: "tableCell", content })) }] } },
];
const image = (props: Partial<{ url: string; name: string; width: number }>) => ({ type: "inlineImage", props });

describe("serializing a table-cell image", () => {
  it("CI8 lossy HTML emits the marked img through the media URL guard, a pending one as a span, and both HTML forms read back", async () => {
    await withSession(ed => {
      const lossy = ed.blocksToHTMLLossy(tableOf([image({ url: UPLOAD, name: "a|b", width: 200 })]) as Any);
      const img = /<img [^>]*>/.exec(lossy)?.[0] ?? "";
      expect(img).toContain(MARK);
      expect(img).toContain(`src="${UPLOAD}"`);
      expect(img).toContain('width="200"');
      expect(img).toContain('alt="a|b"');

      const unsafe = ed.blocksToHTMLLossy(tableOf([image({ url: "javascript:alert(1)", width: 200 })]) as Any);
      expect(unsafe).toContain(`src="${BLOCKED_MEDIA_URL}"`);
      expect(unsafe).not.toContain("javascript:");

      const pending = ed.blocksToHTMLLossy(tableOf([image({ url: "", name: "p.png", width: 160 })]) as Any);
      expect(pending).toContain('<span data-inline-content-type="inlineImage" data-kb-pending=""></span>');
      expect(pending).not.toContain("<img");
      expect(cells(ed.tryParseHTMLToBlocks(pending) as Any[]).flatMap(imagesIn)).toEqual([]);

      const doc = tableOf(
        [image({ url: UPLOAD, name: "a|b", width: 200 })],
        [{ type: "text", text: "t", styles: {} }, image({ url: "https://example.com/p.png", name: "", width: 48 })],
      );
      const expected = [
        { type: "inlineImage", props: { url: UPLOAD, name: "a|b", width: 200, uploadKey: "" } },
        { type: "inlineImage", props: { url: "https://example.com/p.png", name: "", width: 48, uploadKey: "" } },
      ];
      for (const html of [ed.blocksToFullHTML(doc as Any), ed.blocksToHTMLLossy(doc as Any)]) {
        expect(cells(ed.tryParseHTMLToBlocks(html) as Any[]).flatMap(imagesIn)).toEqual(expected);
      }
    });
  });

  it("CI15 outside a table, where the inline spec's toExternalHTML (lossy) and render (full HTML) produce the image, the URL guard also applies", async () => {
    await withSession(ed => {
      const paragraph = [{ type: "paragraph", content: [{ type: "text", text: "a", styles: {} }, image({ url: "javascript:alert(1)", width: 200 })] }];
      for (const html of [ed.blocksToHTMLLossy(paragraph as Any), ed.blocksToFullHTML(paragraph as Any)]) {
        const img = /<img [^>]*>/.exec(html)?.[0] ?? "";
        expect(img).toContain(MARK);
        expect(img).toContain(`src="${BLOCKED_MEDIA_URL}"`);
        expect(html).not.toContain("javascript:");
      }
    });
  });
});

describe("marking table-cell images in pasted HTML", () => {
  it("CI9 marks td/th images except 1-2px ones, leaves images outside cells, returns the same string when nothing was marked, and parses inertly", async () => {
    expect(markCellImagesInHtml(inTable('<img src="u" width="1">'), BASE)).not.toContain("data-inline-content-type");
    expect(markCellImagesInHtml(inTable('<img src="u" height="2">'), BASE)).not.toContain("data-inline-content-type");
    expect(markCellImagesInHtml(inTable('<img src="u" width="16">'), BASE)).toContain(MARK);
    expect(markCellImagesInHtml('<table><tr><th><img src="u"></th></tr></table>', BASE)).toContain(MARK);
    expect(markCellImagesInHtml('<p><img src="u"></p>', BASE)).not.toContain("data-inline-content-type");

    const unnormalized = "<TABLE><TR><TD><IMG SRC=u WIDTH=1></TD></TR></TABLE>";
    expect(markCellImagesInHtml(unnormalized, BASE)).toBe(unnormalized);

    // jsdom never fires img error events (no canvas), so <details ontoggle> is the handler that tells a live document from an inert one.
    const live = new JSDOM("", { runScripts: "dangerously" });
    const win = live.window as unknown as Record<string, unknown>;
    const saved = globalThis.document;
    globalThis.document = live.window.document;
    try {
      markCellImagesInHtml(inTable('<img src="x" width="16" onerror="window.imgHandlerRan = true"><details open ontoggle="window.toggleHandlerRan = true"></details>'), BASE);
    } finally {
      globalThis.document = saved;
    }
    await new Promise(r => setTimeout(r, 30));
    expect(win.imgHandlerRan).toBeUndefined();
    expect(win.toggleHandlerRan).toBeUndefined();
    live.window.close();
  });

  it("CI10 markCellImages marks images in cells and reports whether anything changed", () => {
    const root = document.createElement("div");
    root.innerHTML = inTable('<img src="u" width="1">');
    expect(markCellImages(root)).toBe(true);
    expect(root.querySelector("img")!.getAttribute("data-inline-content-type")).toBe("inlineImage");
    expect(markCellImages(root)).toBe(false);

    const none = document.createElement("div");
    none.innerHTML = '<p><img src="u"></p>';
    expect(markCellImages(none)).toBe(false);
    expect(none.querySelector("img")!.hasAttribute("data-inline-content-type")).toBe(false);
  });

  it("CI12 an empty or blank width/height is not a 1-2px size, so the image is still marked", () => {
    expect(markCellImagesInHtml(inTable('<img src="u" width="">'), BASE)).toContain(MARK);
    expect(markCellImagesInHtml(inTable('<img src="u" height="  ">'), BASE)).toContain(MARK);
  });

  it("CI16 an image whose src isSafeMediaUrl refuses is left unmarked and then dropped; http(s) and relative ones are marked", async () => {
    for (const src of ["file:///C:/a.png", "javascript:alert(1)", "ftp://x/a.png", "blob:http://localhost/1"]) {
      const html = inTable(`<img src="${src}" width="100">`);
      expect(markCellImagesInHtml(html, BASE), src).toBe(html);
    }
    const marked = markCellImagesInHtml(inTable('<img src="file:///C:/a.png"><img src="https://x/a.png"><img src="/b.png">'), BASE);
    expect(marked.match(/data-inline-content-type="inlineImage"/g)).toHaveLength(2);
    expect(imagesIn(await firstCell(marked)).map(n => n.props.url)).toEqual(["https://x/a.png", "/b.png"]);
  });
});

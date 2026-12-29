import { describe, expect, it } from "vitest";
import { codeForLoadingDiagrams, diagramSources, dropOutsideMedia, frameSources, framesToCode, onlyEmptyParagraphs, outsideMediaUrls } from "./outside-media.js";

const BASE = "https://notes.example/n/abc";
const U = "0f8e1c9a-2b3d-4e5f-8a6b-7c8d9e0f1a2b";
const UPLOAD = `/api/uploads/${U}`;
const OUTSIDE = "https://img.example/a.png";

type AnyBlock = { id?: string; type: string; props?: Record<string, unknown>; content?: unknown; children?: AnyBlock[] };
const text = (t: string) => ({ type: "text", text: t, styles: {} });
const para = (t: string, children: AnyBlock[] = []): AnyBlock => ({ type: "paragraph", content: t === "" ? [] : [text(t)], children });
const media = (type: string, url: string, children: AnyBlock[] = []): AnyBlock => ({ type, props: { url }, children });
const cellImage = (url: string) => ({ type: "inlineImage", props: { url, name: "", width: 160 } });
const table = (...cells: unknown[]): AnyBlock => ({ type: "table", content: { type: "tableContent", rows: [{ cells }] }, children: [] });
const columns = (...cols: AnyBlock[][]): AnyBlock => ({
  type: "columnList",
  children: cols.map(children => ({ type: "column", props: { width: 1 }, children })),
});
const drop = (blocks: AnyBlock[], keep?: ReadonlySet<string>) => dropOutsideMedia(blocks, BASE, keep);

describe("dropOutsideMedia", () => {
  it.each(["image", "video", "audio", "file"])("removes and counts an outside %s", type => {
    expect(drop([para("a"), media(type, OUTSIDE), para("b")])).toEqual({ blocks: [para("a"), para("b")], dropped: 1 });
  });

  it.each(["image", "video", "audio", "file"])("keeps an uploaded %s, and the same array comes back", type => {
    const blocks = [para("a", [media(type, UPLOAD)]), table([text("x"), cellImage(UPLOAD)])];
    const out = drop(blocks);
    expect(out.blocks).toBe(blocks);
    expect(out.dropped).toBe(0);
  });

  it.each([
    `/api/avatars/${U}`,
    `/api/uploads/x/../${U}`,
    `${UPLOAD}?x=1`,
    `${UPLOAD}#x`,
    `${UPLOAD}/x`,
    "/api/uploads/not-a-uuid",
    `//img.example/api/uploads/${U}`,
    `https://notes.example/api/avatars/${U}`,
    "relative.png",
    "http://[",
  ])("removes and counts %s", url => {
    expect(drop([para("a"), media("image", url)])).toEqual({ blocks: [para("a")], dropped: 1 });
  });

  it("removes a block without an address, uncounted", () => {
    const blocks = [para("a"), media("image", ""), { type: "file" }];
    expect(drop(blocks)).toEqual({ blocks: [para("a")], dropped: 0 });
  });

  it("removes only the outside images of a table cell, in both cell forms", () => {
    const cell = (inline: unknown[]) => ({ type: "tableCell", props: { colspan: 1 }, content: inline });
    const blocks = [table([text("x"), cellImage(OUTSIDE)], cell([cellImage(UPLOAD), cellImage("//img.example/x")]), cell([text("y")]))];
    const before = structuredClone(blocks);
    const out = drop(blocks);
    expect(out).toEqual({ blocks: [table([text("x")], cell([cellImage(UPLOAD)]), cell([text("y")]))], dropped: 2 });
    expect(blocks).toEqual(before);
  });

  it("moves the children of a removed block up in its place, filtered too", () => {
    const blocks = [para("a", [media("image", OUTSIDE, [para("b"), media("video", OUTSIDE, [para("c")]), media("image", UPLOAD)])]), para("d")];
    expect(drop(blocks)).toEqual({ blocks: [para("a", [para("b"), para("c"), media("image", UPLOAD)]), para("d")], dropped: 2 });
  });

  it("gives a column left empty an empty paragraph", () => {
    const blocks = [columns([media("image", OUTSIDE)], [para("b"), media("image", OUTSIDE)])];
    expect(drop(blocks)).toEqual({ blocks: [columns([para("")], [para("b")])], dropped: 2 });
  });

  it("everything removed leaves no block", () => {
    expect(drop([media("image", OUTSIDE), media("audio", OUTSIDE)])).toEqual({ blocks: [], dropped: 2 });
  });

  it("keeps the outside addresses of the replaced text however they are spelled, and only those", () => {
    const before = [
      media("image", "https://IMG.example/圖.png"),
      media("video", 'https://img.example/a"b.mp4'),
      table([cellImage("//img.example/cell é.png")]),
      para("x", [media("image", "http://[")]),
    ];
    const after = [
      media("image", "https://img.example/%E5%9C%96.png"),
      media("video", "https://img.example/a%22b.mp4"),
      table([cellImage("https://img.example/cell%20%C3%A9.png")]),
      media("image", "http://["),
    ];
    const keep = outsideMediaUrls(before, BASE);
    expect(keep.size).toBe(4);
    const out = drop(after, keep);
    expect(out.blocks).toBe(after);
    expect(out.dropped).toBe(0);
    expect(drop([...after, media("image", "https://img.example/new.png")], keep)).toEqual({ blocks: after, dropped: 1 });
  });
});

describe("outsideMediaUrls", () => {
  it("lists neither uploads nor blocks without an address nor links", () => {
    const link = { type: "link", href: OUTSIDE, content: [text("x")] };
    expect(outsideMediaUrls([media("image", UPLOAD), media("image", ""), { type: "paragraph", content: [link] }], BASE)).toEqual(new Set());
  });
});

describe("codeForLoadingDiagrams", () => {
  const diagram = (code: string, id?: string): AnyBlock => ({ ...(id ? { id } : {}), type: "mermaid", props: { code } });
  it.each([
    ["an image shape", 'graph TD\n  A@{ img: "x.png" }'],
    ["an address", "graph TD\n  A[https://img.example]"],
    ["a CSS url()", "graph TD\n  style A fill:url (x)"],
    ["an init directive", '%%{init: {"theme":"dark"}}%%\ngraph TD'],
    ["front matter", "---\nconfig: {}\n---\ngraph TD"],
    ["front matter after blank lines", "\n \t\n\r\n  ---\nconfig: {}\n---\ngraph TD"],
    ["an HTML image", "graph TD\n  A[<IMG src=x>]"],
    ["an HTML tag with an attribute", "sequenceDiagram\n  A->>B: <video src=x>"],
    ["a style tag", "sequenceDiagram\n  A->>B: <style>x</style>"],
    ["a CSS image function", "classDiagram\n  class A\n  style A background:image-set('x' 1x)"],
    ["an escape in a style", "classDiagram\n  class A\n  classDef q fill:\\72 ed"],
  ])("%s becomes a text code block with the same id", (_name, code) => {
    expect(codeForLoadingDiagrams([para("a", [diagram(code, "m1")])])).toEqual([
      para("a", [{ id: "m1", type: "codeBlock", props: { language: "text" }, content: [text(code)], children: [] }]),
    ]);
  });

  it("checks a diagram with very many blank lines quickly", () => {
    const blocks = [diagram(`graph TD${"\n".repeat(39_000)}A --> B`)];
    // The best of three, so a pause of the machine doesn't count.
    const times = [1, 2, 3].map(() => {
      const start = performance.now();
      expect(codeForLoadingDiagrams(blocks)).toBe(blocks);
      return performance.now() - start;
    });
    expect(Math.min(...times)).toBeLessThan(200);
  });

  it("a plain flowchart stays, and the same array comes back", () => {
    const blocks = [para("a", [diagram("flowchart TD\n  A[Start] --> B{Imagine?}\n  B -->|yes| C\n  %% note")])];
    expect(codeForLoadingDiagrams(blocks)).toBe(blocks);
  });

  it.each(["classDiagram\n  class A\n  <<interface>> A\n  A <|-- B", "sequenceDiagram\n  A<<->>B: one<br/>two <b>x</b>", "flowchart TD\n  A[a<br>b] <--> B{x < 3}"])("%j stays a diagram", code => {
    const blocks = [diagram(code)];
    expect(codeForLoadingDiagrams(blocks)).toBe(blocks);
  });

  it("a diagram of the replaced text stays, also with the line breaks a fence changes", () => {
    const before = [para("a", [diagram("graph TD\r\n  A[//x]\r\n")])];
    const same = [diagram("graph TD\n  A[//x]")];
    expect(codeForLoadingDiagrams(same, diagramSources(before))).toBe(same);
    const changed = [diagram("graph TD\n  A[//y]")];
    expect(codeForLoadingDiagrams(changed, diagramSources(before))[0]!.type).toBe("codeBlock");
  });
});

describe("framesToCode", () => {
  it("a frame becomes an html code block, an empty one without text; nothing else changes", () => {
    const frame = (html: string): AnyBlock => ({ id: "f", type: "frame", props: { html, height: 300 } });
    const code = (content: unknown[]): AnyBlock => ({ id: "f", type: "codeBlock", props: { language: "html" }, content, children: [] });
    expect(framesToCode([columns([frame("<p>x</p>")], [frame("")])])).toEqual([columns([code([text("<p>x</p>")])], [code([])])]);
    const blocks = [para("a"), media("image", UPLOAD)];
    expect(framesToCode(blocks)).toBe(blocks);
  });

  it("a frame of the replaced text stays, also with the line breaks a fence changes; a new or changed one doesn't", () => {
    const frame = (html: string): AnyBlock => ({ type: "frame", props: { html }, children: [] });
    const kept = new Set(["<p>a</p>\r\n<p>b</p>\r\n"]);
    const same = [columns([frame("<p>a</p>\n<p>b</p>")], [para("x")])];
    expect(framesToCode(same, kept)).toBe(same);
    expect(framesToCode([frame("<p>a</p>\n<p>c</p>")], kept)[0]!.type).toBe("codeBlock");
    expect(framesToCode([frame("<p>a</p>")], new Set())[0]!.type).toBe("codeBlock");
  });

  it("the frames of the replaced text stay, nested ones and CRLF included, and a new one becomes code", () => {
    const frame = (html: string, children: AnyBlock[] = []): AnyBlock => ({ type: "frame", props: { html }, children });
    const before = [frame("<p>a</p>\r\n<p>b</p>\r\n"), para("x", [frame("<p>child</p>")]), columns([frame("<p>column</p>")], [para("y")])];
    expect(frameSources(before)).toEqual(new Set(["<p>a</p>\r\n<p>b</p>\r\n", "<p>child</p>", "<p>column</p>"]));
    expect(framesToCode(before, frameSources(before))).toBe(before);
    const after = framesToCode([...before, frame("<p>new</p>")], frameSources(before));
    expect(after.map(b => b.type)).toEqual(["frame", "paragraph", "columnList", "codeBlock"]);
    expect(after.slice(0, 3)).toEqual(before);
  });
});

describe("onlyEmptyParagraphs", () => {
  it.each<[string, AnyBlock[]]>([
    ["no block", []],
    ["one empty paragraph", [para("")]],
    ["two empty paragraphs", [para(""), para("")]],
    ["an empty paragraph with an empty child", [para("", [para("")])]],
    ["a row whose columns hold only empty paragraphs", [columns([para("")], [para(""), para("")])]],
  ])("true: %s", (_name, blocks) => {
    expect(onlyEmptyParagraphs(blocks)).toBe(true);
  });

  it.each<[string, AnyBlock]>([
    ["one character", para("x")],
    ["a divider", { type: "divider" }],
    ["an uploaded image", media("image", UPLOAD)],
  ])("false: %s, at the top, as a child or in a column", (_name, block) => {
    expect(onlyEmptyParagraphs([para(""), block])).toBe(false);
    expect(onlyEmptyParagraphs([para("", [block])])).toBe(false);
    expect(onlyEmptyParagraphs([columns([para("")], [para(""), block])])).toBe(false);
  });
});

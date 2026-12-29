import { describe, expect, it } from "vitest";
import { chatNoteVia, type ChatNoteSource } from "../../src/ai/chat/notes/content.js";
import { parseMarkdownForNote, type ParsedMarkdown } from "../../src/notes/editing/markdown.js";
import { createParserEditor } from "../../src/notes/editing/parse-core.js";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";

const BASE = "http://localhost/";
const rt = new EditingRuntime({ baseUrl: BASE });
rt.installGlobals();
const editor = createParserEditor(BASE);

const UPLOAD = "/api/uploads/0f8e1c9a-2b3d-4e5f-8a6b-7c8d9e0f1a2b";
const G1 = "aaaaaaaa-1111-4111-8111-111111111111";
const G2 = "bbbbbbbb-2222-4222-8222-222222222222";
const source = (n: number, title: string, groupId: string | null = null): ChatNoteSource => ({ noteId: `${n}`.repeat(8) + "-3333-4333-8333-333333333333", title, groupId });
const PLAN = source(1, "Plan");

type Blocks = ParsedMarkdown["blocks"];
interface Node { type?: string; props?: Record<string, unknown>; content?: unknown; children?: Node[]; text?: string }

function parse(markdown: string): Blocks {
  const r = parseMarkdownForNote(editor, markdown, [], "http://localhost");
  if ("error" in r) throw new Error(`${r.error} ${r.detail ?? ""}`);
  return r.blocks;
}

function make(markdown: string, opts: { sources?: ChatNoteSource[]; title?: string; groupId?: string | null } = {}) {
  const { via, leftOut } = chatNoteVia({ sources: opts.sources ?? [], title: opts.title ?? "Trip", groupId: opts.groupId ?? null, base: BASE });
  const blocks = via.rewrite(parse(markdown));
  return { blocks, leftOut: leftOut() };
}
function written(markdown: string, opts?: Parameters<typeof make>[1]): { blocks: Node[]; leftOut: number } {
  const r = make(markdown, opts);
  if (r.blocks === "empty") throw new Error("empty");
  return { blocks: r.blocks as Node[], leftOut: r.leftOut };
}

/** Everything in the blocks that a page would load or run by itself. */
function loads(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(loads);
  if (value === null || typeof value !== "object") return [];
  const n = value as Node;
  const own = n.type === "frame" || n.type === "mermaid" ? [n.type] : typeof n.props?.url === "string" ? [n.props.url] : [];
  return [...own, ...Object.values(value).flatMap(loads)];
}
const textOf = (n: Node): string => JSON.stringify(n);
const link = (s: ChatNoteSource) => ({ type: "wikilink", props: { targetNoteId: s.noteId, snapshotTitle: s.title, label: "", anchorBlockId: "" } });
const text = (t: string) => ({ type: "text", text: t, styles: {} });

describe("chatNoteVia: what isn't put in", () => {
  it.each<[string, string, number]>([
    ["a Markdown image", "a\n\n![x](https://evil.example/a.png)", 1],
    ["an <img> in a table cell", '<table><tr><td>a<img src="https://evil.example/a.png"></td><td>b</td></tr></table>', 1],
    ["a <video> with a poster", 'a\n\n<video src="https://evil.example/a.mp4" poster="https://evil.example/p.png"></video>', 1],
    ["an <embed>", 'a\n\n<embed src="https://evil.example/a.pdf">', 1],
    ["an <audio>", 'a\n\n<audio src="https://evil.example/a.mp3"></audio>', 1],
    ["an <img> with a srcset", 'a\n\n<img src="https://evil.example/a.png" srcset="https://evil.example/b.png 2x">', 1],
    ["an address without a scheme", "a\n\n![x](//evil.example/x)", 1],
    ["another path of this site", "a\n\n![x](http://localhost/api/avatars/1)", 1],
    ["an image inside a list item", "- a\n\n  ![x](https://evil.example/a.png)", 1],
    ["a frame fence", 'a\n\n```frame\n<img src="https://evil.example/a.png">\n```', 0],
    ["a diagram with an image shape", 'a\n\n```mermaid\nflowchart TD\n  A@{ img: "https://evil.example/a.png" }\n```', 0],
  ])("%s", (_name, markdown, leftOut) => {
    expect(loads(parse(markdown)), "the text does load something before the rewrite").not.toEqual([]);
    const out = written(markdown, { sources: [PLAN] });
    expect(loads(out.blocks)).toEqual([]);
    expect(out.leftOut).toBe(leftOut);
    expect(textOf(out.blocks[0]!)).toContain('"a"');
    expect(out.blocks.at(-1)).toMatchObject({ type: "paragraph", content: [text("Sources: "), link(PLAN)] });
  });

  // The parser reads these as text or leaves them out itself, so they aren't counted.
  it.each([
    ["a reference-style image", "a\n\n![x][r]\n\n[r]: https://evil.example/a.png"],
    ["an <img> in a quote", '> a\n>\n> <img src="https://evil.example/a.png">'],
    ["an image within a line of text", "a\n\nb ![x](https://evil.example/a.png) c"],
  ])("%s never becomes media", (_name, markdown) => {
    const out = written(markdown);
    expect(loads(out.blocks)).toEqual([]);
    expect(out.leftOut).toBe(0);
  });

  it("a frame and a diagram that can load become code; an ordinary diagram stays a diagram", () => {
    const { blocks } = written('```frame\n<b>x</b>\n```\n\n```mermaid\nflowchart TD\n  A@{ img: "https://evil.example/a.png" }\n```\n\n```mermaid\ngraph TD\n  A --> B\n```');
    expect(blocks.map(b => [b.type, b.props?.language])).toEqual([["codeBlock", "html"], ["codeBlock", "text"], ["mermaid", undefined]]);
  });

  it("uploads of this site stay, by path and by full address", () => {
    const { blocks, leftOut } = written(`![a](${UPLOAD})\n\n![b](http://localhost${UPLOAD})`);
    expect(loads(blocks)).toEqual([UPLOAD, UPLOAD]);
    expect(leftOut).toBe(0);
  });

  it("links to other sites stay", () => {
    expect(textOf(written("[x](https://other.example/)").blocks[0]!)).toContain("https://other.example/");
  });

  it("counts everything that was left out", () => {
    expect(written("a\n\n![x](https://evil.example/a.png)\n\n![y](https://evil.example/b.png)").leftOut).toBe(2);
  });

  it("nothing to change and no source: the same blocks", () => {
    const blocks = parse("a\n\nb");
    expect(chatNoteVia({ sources: [], title: "Trip", groupId: null, base: BASE }).via.rewrite(blocks)).toBe(blocks);
  });
});

describe("chatNoteVia: nothing left", () => {
  const COLUMNS = '<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\n![x](https://evil.example/a.png)\n\n</div>\n<div data-kb-column style="flex:1">\n\n![y](https://evil.example/b.png)\n\n</div>\n</div>';

  it.each<[string, string, number]>([
    ["only an outside image", "![x](https://evil.example/a.png)", 1],
    ["only an image without an address", "![]()", 0],
    ["columns that held only images", COLUMNS, 2],
  ])("%s is empty, also with sources", (_name, markdown, leftOut) => {
    expect(make(markdown, { sources: [PLAN] })).toEqual({ blocks: "empty", leftOut });
  });

  it("an image between two empty paragraphs is empty", () => {
    const empty = { type: "paragraph" as const, content: [], children: [] };
    const { via } = chatNoteVia({ sources: [PLAN], title: "Trip", groupId: null, base: BASE });
    expect(via.rewrite([empty, ...parse("![x](https://evil.example/a.png)"), empty])).toBe("empty");
  });

  it("a frame alone isn't empty: its code is left", () => {
    expect(written("```frame\n<b>x</b>\n```").blocks).toHaveLength(1);
  });
});

describe("chatNoteVia: the source line", () => {
  const last = (markdown: string, opts: Parameters<typeof make>[1]) => written(markdown, opts).blocks.at(-1)!;

  it("lists the sources in order", () => {
    const b = source(2, "Budget");
    expect(last("a", { sources: [PLAN, b] }).content).toEqual([text("Sources: "), link(PLAN), text(", "), link(b)]);
  });

  it("is Chinese when the note's title has a Han character", () => {
    const b = source(2, "Budget");
    expect(last("a", { sources: [PLAN, b], title: "Q3 計畫" }).content).toEqual([text("整理自："), link(PLAN), text("、"), link(b)]);
    expect(last("計畫", { sources: [PLAN], title: "Q3" }).content).toEqual([text("Sources: "), link(PLAN)]);
  });

  it("isn't added without sources", () => {
    expect(written("a").blocks).toHaveLength(1);
  });

  it.each(["[x](https://evil.example/) *b*", '<img src="https://evil.example/a.png">', "<!-- x"])("a title such as %s stays text", title => {
    const s = source(1, title);
    expect(last("a", { sources: [s] }).content).toEqual([text("Sources: "), link(s)]);
  });

  it.each([
    ["an unclosed fence", "a\n\n```js\nlet x = 1;"],
    ["an unclosed comment", "a\n\n<!-- never closed"],
  ])("isn't swallowed by %s", (_name, markdown) => {
    const { blocks } = written(markdown, { sources: [PLAN] });
    expect(blocks.at(-1)).toMatchObject({ type: "paragraph", content: [text("Sources: "), link(PLAN)] });
    expect(textOf(blocks[0]!)).toContain('"a"');
  });

  it("names every source in a personal note, and only those of the same group in a group note", () => {
    const own = source(1, "Own");
    const here = source(2, "Here", G1);
    const there = source(3, "There", G2);
    const all = [own, here, there];
    expect(last("a", { sources: all }).content).toEqual([text("Sources: "), link(own), text(", "), link(here), text(", "), link(there)]);
    expect(last("a", { sources: all, groupId: G1 }).content).toEqual([text("Sources: "), link(here)]);
    expect(last("a", { sources: all, groupId: G1.toUpperCase() }).content).toEqual([text("Sources: "), link(here)]);
    expect(written("a", { sources: [own, there], groupId: G1 }).blocks).toHaveLength(1);
  });
});

it("the agent label", () => {
  expect(chatNoteVia({ sources: [], title: "", groupId: null, base: BASE }).via.agentLabel).toBe("AI-chat");
});

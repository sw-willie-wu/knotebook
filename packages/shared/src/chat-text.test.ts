import { describe, expect, it } from "vitest";
import { copyChatText, segmentChatText, type ChatTextSegment } from "./chat-text.js";

const ORIGIN = "https://kb.example";
const L = "1e2d3c4b-5a69-4788-9776-655443322110";
const U = L.toUpperCase();
const NB = "\u2011";

const seg = (text: string) => segmentChatText(text, ORIGIN);
const links = (text: string) => seg(text).filter((s): s is Extract<ChatTextSegment, { kind: "link" }> => s.kind === "link");
const plain = (text: string): ChatTextSegment[] => [{ kind: "text", text }];
const bare = (text: string, href: string): ChatTextSegment => ({ kind: "link", text, href, bare: true });
const md = (text: string, href: string): ChatTextSegment => ({ kind: "link", text, href, bare: false });
const txt = (text: string): ChatTextSegment => ({ kind: "text", text });

describe("segmentChatText: Markdown links", () => {
  it("a Markdown link to a note becomes a link with its label", () => {
    expect(seg(`See [Plan](/notes/${L}) now`)).toEqual([txt("See "), md("Plan", `/notes/${L}`), txt(" now")]);
  });

  it("keeps the anchor of a Markdown link", () => {
    expect(seg(`[Plan](/notes/${L}#b-abc_1-2)`)).toEqual([md("Plan", `/notes/${L}#b-abc_1-2`)]);
  });

  it("an upper-case id is linked in lower case", () => {
    expect(seg(`[Plan](/notes/${U})`)).toEqual([md("Plan", `/notes/${L}`)]);
  });

  it("an absolute URL on this site is rebuilt as a site path", () => {
    expect(seg(`[Plan](${ORIGIN}/notes/${U}#b-x)`)).toEqual([md("Plan", `/notes/${L}#b-x`)]);
  });

  it("a percent-encoded path segment is rebuilt from the decoded id", () => {
    const encoded = [...U].map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).join("");
    expect(seg(`[Plan](/notes/${encoded})`)).toEqual([md("Plan", `/notes/${L}`)]);
  });

  it.each([
    ["another site", `[Plan](https://evil.example/notes/${L})`],
    ["javascript:", "[Plan](javascript:alert)"],
    ["a query string", `[Plan](/notes/${L}?x=1)`],
    ["a path that is not a note id", "[Plan](/notes/plan-notes)"],
    ["an empty anchor", `[Plan](/notes/${L}#b-)`],
    ["an anchor that is not a block", `[Plan](/notes/${L}#top)`],
  ])("a Markdown link to %s stays text", (_name, text) => {
    expect(seg(text)).toEqual(plain(text));
  });

  it("a Markdown link with an empty label shows its path as the link", () => {
    expect(seg(`[](/notes/${L})`)).toEqual([txt("[]("), bare(`/notes/${L}`, `/notes/${L}`), txt(")")]);
    expect(seg(`[ ](/notes/${L})`)).toEqual([txt("[ ]("), bare(`/notes/${L}`, `/notes/${L}`), txt(")")]);
  });

  it.each(["\u200B", "\u2066\u2069", "\u202E"])("a label with no visible character shows the path as the link (%j)", (label) => {
    expect(links(`[${label}](/notes/${L})`)).toEqual([bare(`/notes/${L}`, `/notes/${L}`)]);
  });

  it("a doubled label shows only the inner text", () => {
    expect(seg(`Read [[Plan]](/notes/${L}#b-x).`)).toEqual([txt("Read "), md("Plan", `/notes/${L}#b-x`), txt(".")]);
  });

  it.each([`[[a]b](/notes/${L})`, `[[[a]]](/notes/${L})`])("%s is not a doubled label: only the path is linked", (text) => {
    const at = text.indexOf("/notes/");
    expect(seg(text)).toEqual([txt(text.slice(0, at)), bare(`/notes/${L}`, `/notes/${L}`), txt(")")]);
  });
});

describe("segmentChatText: bare paths", () => {
  it("a path at the start of the text is linked", () => {
    expect(seg(`/notes/${L} is it`)).toEqual([bare(`/notes/${L}`, `/notes/${L}`), txt(" is it")]);
  });

  it.each([
    ["【】", "【", "】"],
    ["（）", "（", "）"],
    ["[]", "[", "]"],
    ["()", "(", ")"],
  ])("a path in %s is linked and the brackets stay text", (_name, open, close) => {
    const path = `/notes/${L}#b-k9`;
    expect(seg(`a ${open}${path}${close} b`)).toEqual([txt(`a ${open}`), bare(path, `/notes/${L}#b-k9`), txt(`${close} b`)]);
  });

  it("the recorded forms link only the path, with labels and brackets kept as text", () => {
    const path = `/notes/${L}#b-sec1`;
    const href = `/notes/${L}#b-sec1`;
    expect(seg(`【${path}】`)).toEqual([txt("【"), bare(path, href), txt("】")]);
    expect(seg(`決議在【${path}】，之後再確認。`)).toEqual([txt("決議在【"), bare(path, href), txt("】，之後再確認。")]);
    expect(seg(`【Budget](${path})`)).toEqual([txt("【Budget]("), bare(path, href), txt(")")]);
    expect(seg(`【Budget](${path}】`)).toEqual([txt("【Budget]("), bare(path, href), txt("】")]);
    expect(seg(`【Budget】(${path})`)).toEqual([txt("【Budget】("), bare(path, href), txt(")")]);
    expect(seg(`[${path}]`)).toEqual([txt("["), bare(path, href), txt("]")]);
  });

  it("a full-width closing parenthesis after the path ends the link at the path", () => {
    const path = `/notes/${L}#b-sec1`;
    expect(seg(`【預算】(${path}）。`)).toEqual([txt("【預算】("), bare(path, `/notes/${L}#b-sec1`), txt("）。")]);
  });

  it.each([".", "。", "，", "）", "的", "!", " "])("a path followed by %j is still linked", (next) => {
    expect(seg(`(/notes/${L}${next}`)).toEqual([txt("("), bare(`/notes/${L}`, `/notes/${L}`), txt(next)]);
  });

  it("an upper-case bare id keeps its text and links in lower case", () => {
    expect(links(`(/notes/${U}#b-Ab)`)).toEqual([bare(`/notes/${U}#b-Ab`, `/notes/${L}#b-Ab`)]);
  });

  it.each([
    ["another site's path", `https://外站/notes/${L}`],
    ["another site's hash route", `https://外站/#/notes/${L}`],
    ["an ASCII host", `https://ext.example/notes/${L}`],
    ["after =", `x=/notes/${L}`],
    ["after ?", `?/notes/${L}`],
    ["after &", `&/notes/${L}`],
    ["after a letter", `a/notes/${L}`],
    ["after a digit", `9/notes/${L}`],
    ["after a non-ASCII letter", `é/notes/${L}`],
    ["after a CJK character", `見/notes/${L}`],
    ["after /", `//notes/${L}`],
    ["followed by /", `/notes/${L}/x`],
    ["followed by ?", `/notes/${L}?x`],
    ["followed by a letter", `/notes/${L}a`],
    ["followed by a digit", `/notes/${L}0`],
    ["followed by _", `/notes/${L}_`],
    ["followed by -", `/notes/${L}-`],
    ["followed by # that is not a block anchor", `/notes/${L}#top`],
    ["with #b and no dash", `/notes/${L}#bx`],
    ["with a bad character after #b-", `/notes/${L}#b-!`],
    ["with a full stop right after #b-", `/notes/${L}#b-。`],
    ["with an anchor id over 64 characters", `/notes/${L}#b-${"a".repeat(65)}`],
    ["with an anchor id followed by /", `/notes/${L}#b-abc/`],
    ["cut off inside the id", `/notes/${L.slice(0, 20)}`],
    ["with an id that is not a UUID", "/notes/zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz"],
    ["a section id in brackets", "【sec-12ab】"],
  ])("%s is not a link", (_name, text) => {
    expect(seg(text)).toEqual(plain(text));
  });

  it("a 64-character anchor id is still linked", () => {
    const id = "a".repeat(64);
    expect(links(`/notes/${L}#b-${id}`)).toEqual([bare(`/notes/${L}#b-${id}`, `/notes/${L}#b-${id}`)]);
  });

  it("a source cut off after #b- links to the note without an anchor", () => {
    expect(seg(`see /notes/${U}#b-`)).toEqual([txt("see "), bare(`/notes/${U}#b-`, `/notes/${L}`)]);
    expect(seg(`see /notes/${L}#b- and more`)).toEqual([txt("see "), bare(`/notes/${L}#b-`, `/notes/${L}`), txt(" and more")]);
    expect(seg(`(/notes/${L}#b${NB}\n`)).toEqual([txt("("), bare(`/notes/${L}#b${NB}`, `/notes/${L}`), txt("\n")]);
  });

  it("a bare path right after a site Markdown link is not linked a second time", () => {
    const text = `[a](/notes/${L})/notes/${L}`;
    expect(seg(text)).toEqual([md("a", `/notes/${L}`), txt(`/notes/${L}`)]);
  });
});

describe("segmentChatText: the character before the text", () => {
  const path = `/notes/${L}`;

  it.each([
    ["no character (a block start)", undefined],
    ["a space", " "],
    ["a line break", "\n"],
    ["*", "*"],
    ["(", "("],
    ["【", "【"],
  ])("a path at the start after %s is linked", (_name, before) => {
    expect(segmentChatText(`${path} b`, ORIGIN, before)).toEqual([bare(path, path), txt(" b")]);
  });

  it.each([
    ["a letter", "a"],
    ["a backtick", "`"],
    ["/", "/"],
    ["=", "="],
    ["|", "|"],
  ])("a path at the start after %s is not a link", (_name, before) => {
    expect(segmentChatText(`${path} b`, ORIGIN, before)).toEqual(plain(`${path} b`));
  });

  it("only the start of the text looks at it", () => {
    expect(segmentChatText(`x${path}`, ORIGIN, " ")).toEqual(plain(`x${path}`));
    expect(segmentChatText(`a ${path}`, ORIGIN, "a")).toEqual([txt("a "), bare(path, path)]);
  });

  it("a Markdown link does not depend on it", () => {
    expect(segmentChatText(`[Budget](${path})`, ORIGIN, "a")).toEqual([md("Budget", path)]);
  });
});

describe("segmentChatText: U+2011 after #b", () => {
  it("a Markdown link with #b‑ links to the ASCII anchor", () => {
    expect(seg(`[Plan](/notes/${L}#b${NB}abc)`)).toEqual([md("Plan", `/notes/${L}#b-abc`)]);
  });

  it("a bare path with #b‑ links to the ASCII anchor and keeps its text", () => {
    const path = `/notes/${L}#b${NB}abc`;
    expect(seg(`【${path}】`)).toEqual([txt("【"), bare(path, `/notes/${L}#b-abc`), txt("】")]);
  });

  const inId = `${L.slice(0, 8)}${NB}${L.slice(9)}`;
  it.each([
    ["a Markdown id", `[Plan](/notes/${inId})`],
    ["a bare id", `(/notes/${inId})`],
    ["a Markdown anchor id", `[Plan](/notes/${L}#b-ab${NB}c)`],
    ["a Markdown anchor id after #b‑", `[Plan](/notes/${L}#b${NB}ab${NB}c)`],
    ["a bare anchor id", `(/notes/${L}#b-ab${NB}c)`],
    ["a bare id's end", `(/notes/${L}${NB}x)`],
    ["U+2010 after a bare anchor id", `(/notes/${L}#b-ab\u2010c)`],
    ["U+2212 after a bare anchor id", `(/notes/${L}#b-ab\u2212c)`],
  ])("U+2011 inside %s is not a link", (_name, text) => {
    expect(links(text)).toEqual([]);
  });

  it.each([
    ["U+2010", "\u2010"],
    ["U+2212", "\u2212"],
    ["U+2012", "\u2012"],
    ["U+2015", "\u2015"],
  ])("%s after #b is not a link", (_name, dash) => {
    expect(links(`[Plan](/notes/${L}#b${dash}abc)`)).toEqual([]);
    expect(links(`(/notes/${L}#b${dash}abc)`)).toEqual([]);
  });
});

describe("copyChatText", () => {
  it("writes bare paths as Markdown links and keeps everything else as written", () => {
    const path = `/notes/${U}#b${NB}x1`;
    const text = `See 【${path}】 and [Plan](/notes/${U}).\n![chart](https://evil.example/c.png) <img src="x">`;
    expect(copyChatText(text, ORIGIN)).toBe(
      `See 【[${path}](/notes/${L}#b-x1)】 and [Plan](/notes/${U}).\n![chart](https://evil.example/c.png) <img src="x">`,
    );
  });

  it("text without links comes back unchanged", () => {
    const text = "```html\n<img src=x>\n```\n| a | ![x](https://e.example/t.png) |";
    expect(copyChatText(text, ORIGIN)).toBe(text);
  });
});

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import "@/i18n/chat-strings";
import type { AnswerTree, MdBlock, MdInline } from "./answer-tree";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatSegments } from "./ChatText";

vi.mock("./ChatText", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./ChatText")>();
  return { ...mod, ChatSegments: vi.fn(mod.ChatSegments) };
});

const ORIGIN = "https://kb.example";
const L = "1e2d3c4b-5a69-4788-9776-655443322110";
const RESOURCE_ELEMENTS = "img, video, audio, source, iframe, object, embed, link, picture, track, script, style, svg, image";

const t = (text: string, before?: string): MdInline => (before === undefined ? { k: "text", text } : { k: "text", text, before });
const p = (...children: MdInline[]): MdBlock => ({ k: "p", children });
const tree = (...blocks: MdBlock[]): AnswerTree => ({ blocks: blocks.map((block, i) => ({ src: `block ${i}`, block })) });

function view(tr: AnswerTree, extra: Partial<React.ComponentProps<typeof ChatMarkdown>> = {}) {
  return (
    <MemoryRouter>
      <div data-testid="box">
        <ChatMarkdown tree={tr} siteOrigin={ORIGIN} {...extra} />
      </div>
    </MemoryRouter>
  );
}

function show(tr: AnswerTree, extra: Partial<React.ComponentProps<typeof ChatMarkdown>> = {}) {
  render(view(tr, extra));
  return screen.getByTestId("box");
}

describe("ChatMarkdown", () => {
  it("shows inline formatting as em, strong, del and code", () => {
    const box = show(
      tree(p(t("a "), { k: "strong", children: [t("b")] }, { k: "em", children: [t("c")] }, { k: "del", children: [t("d")] }, { k: "code", text: "e" }, { k: "br" }, t("f"))),
    );
    expect(box.querySelector("strong")!.textContent).toBe("b");
    expect(box.querySelector("em")!.textContent).toBe("c");
    expect(box.querySelector("del")!.textContent).toBe("d");
    expect(box.querySelector("code")!.textContent).toBe("e");
    expect(box.querySelectorAll("br")).toHaveLength(1);
    expect(box.textContent).toBe("a bcdef");
  });

  it("shows headings as bold paragraphs with no heading role, whatever the level", () => {
    const box = show(
      tree(
        { k: "h", level: 1, children: [t("one")] },
        { k: "h", level: 2, children: [t("two")] },
        { k: "h", level: 3, children: [t("three")] },
        { k: "h", level: 6, children: [t("six")] },
      ),
    );
    expect(box.querySelector("h1, h2, h3, h4, h5, h6, [role=heading]")).toBeNull();
    expect(screen.queryAllByRole("heading")).toHaveLength(0);
    const cls = (s: string) => screen.getByText(s).className;
    expect(cls("one")).toContain("font-bold");
    expect(cls("two")).toContain("font-bold");
    expect(cls("three")).toContain("font-semibold");
    expect(cls("six")).toContain("font-semibold");
    expect(cls("three")).not.toContain("font-bold");
    expect(box.querySelector("[id]")).toBeNull();
  });

  it("shows a table in a named, keyboard-reachable region with column headers and a fixed alignment class", () => {
    const box = show(
      tree({
        k: "table",
        align: ["left", "center", "right", null],
        head: [[t("h1")], [t("h2")], [t("h3")], [t("h4")]],
        rows: [[[t("a")], [{ k: "strong", children: [t("b")] }], [t("c")], [t("d")]]],
      }),
    );
    const region = screen.getByRole("region", { name: "Table" });
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.querySelector("table")).not.toBeNull();
    const ths = [...box.querySelectorAll("th")];
    expect(ths.map((th) => th.getAttribute("scope"))).toEqual(["col", "col", "col", "col"]);
    expect(ths[0]!.className).toContain("text-left");
    expect(ths[1]!.className).toContain("text-center");
    expect(ths[2]!.className).toContain("text-right");
    expect(ths[3]!.className).not.toMatch(/text-(left|center|right)/);
    const tds = [...box.querySelectorAll("td")];
    expect(tds[1]!.className).toContain("text-center");
    expect(tds[1]!.querySelector("strong")!.textContent).toBe("b");
    expect(box.querySelector("[style]")).toBeNull();
  });

  it("names the table region in Traditional Chinese", async () => {
    const i18n = (await import("i18next")).default;
    await i18n.changeLanguage("zh-TW");
    try {
      show(tree({ k: "table", align: [null], head: [[t("h")]], rows: [] }));
      expect(screen.getByRole("region", { name: "表格" })).toBeTruthy();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("shows lists with markers, an ordered list's start, and a circle marker for a nested bullet list", () => {
    const box = show(
      tree(
        { k: "list", ordered: false, start: null, tight: true, items: [[p(t("x")), { k: "list", ordered: false, start: null, tight: true, items: [[p(t("y"))]] }]] },
        { k: "list", ordered: true, start: 3, tight: false, items: [[p(t("three"))], [p(t("four"))]] },
        { k: "list", ordered: true, start: null, tight: false, items: [[p(t("one"))]] },
      ),
    );
    const uls = box.querySelectorAll("ul");
    expect(uls[0]!.className).toContain("list-disc");
    expect(uls[1]!.className).toContain("list-[circle]");
    expect(uls[1]!.className).not.toContain("list-disc");
    const ols = box.querySelectorAll("ol");
    expect(ols[0]!.className).toContain("list-decimal");
    expect(ols[0]!.getAttribute("start")).toBe("3");
    expect(ols[1]!.hasAttribute("start")).toBe(false);
    expect(box.querySelectorAll("ol > li")).toHaveLength(3);
  });

  describe("gaps between list items", () => {
    const list = (tight: boolean, items: MdBlock[][], ordered = false): MdBlock => ({ k: "list", ordered, start: null, tight, items });
    const GAP = "space-y-[1lh]";

    it("has none in a tight top-level list, and the items hold bare paragraphs with no blank line between them", () => {
      const box = show(tree(list(true, [[p(t("a"))], [p(t("b"))]])));
      const ul = box.querySelector("ul")!;
      expect(ul.className).not.toContain(GAP);
      expect([...ul.children].map((li) => li.className)).toEqual(["", ""]);
      expect([...ul.querySelectorAll("li > p")].map((el) => el.className)).toEqual(["", ""]);
      expect(ul.textContent).toBe("ab");
    });

    it("has a gap in a loose top-level list, bullet or numbered", () => {
      const box = show(tree(list(false, [[p(t("a"))], [p(t("b"))]]), list(false, [[p(t("c"))]], true)));
      expect(box.querySelector("ul")!.className).toContain(GAP);
      expect(box.querySelector("ol")!.className).toContain(GAP);
      expect(box.querySelector("li")!.className).toContain(GAP);
    });

    it("follows the list's own flag for a tight list inside a loose one", () => {
      const box = show(tree(list(false, [[p(t("a")), list(true, [[p(t("b"))], [p(t("c"))]])]])));
      const [outer, inner] = box.querySelectorAll("ul");
      expect(outer!.className).toContain(GAP);
      expect(inner!.className).not.toContain(GAP);
      expect(inner!.querySelector("li")!.className).not.toContain(GAP);
    });

    it("follows the list's own flag for a loose list inside a tight one", () => {
      const box = show(tree(list(true, [[p(t("a")), list(false, [[p(t("b"))], [p(t("c"))]])]])));
      const [outer, inner] = box.querySelectorAll("ul");
      expect(outer!.className).not.toContain(GAP);
      expect(inner!.className).toContain(GAP);
    });
  });

  it("starts an ordered list only from a number", () => {
    const hostile = { k: "list", ordered: true, start: "7", tight: true, items: [[p(t("a"))]] } as unknown as MdBlock;
    const box = show(tree(hostile));
    expect(box.querySelector("ol")!.hasAttribute("start")).toBe(false);
  });

  it("shows a quote with a logical start border and a rule", () => {
    const box = show(tree({ k: "quote", children: [p(t("quoted"))] }, { k: "hr" }));
    const quote = box.querySelector("blockquote")!;
    expect(quote.className).toContain("border-s");
    expect(quote.textContent).toBe("quoted");
    expect(box.querySelectorAll("hr")).toHaveLength(1);
  });

  it("shows a code block as plain text with its trimmed caption, and never makes a link of a path in it", () => {
    const box = show(tree({ k: "code", text: `see /notes/${L} and [x](/notes/${L})`, info: " js " }));
    expect(screen.getByText("js")).toBeTruthy();
    const pre = box.querySelector("pre")!;
    expect(pre.textContent).toBe(`see /notes/${L} and [x](/notes/${L})`);
    expect(pre.className).toContain("whitespace-pre-wrap");
    expect(box.querySelector("a")).toBeNull();
  });

  it("shows no caption element when the info is empty", () => {
    const box = show(tree({ k: "code", text: "x", info: "  " }));
    expect(box.querySelector("pre")!.previousElementSibling).toBeNull();
  });

  it("keeps the answer's line breaks: the root wraps as written", () => {
    const box = show(tree(p(t("a\nb")), { k: "source", text: "| a |\n| b |" }));
    expect(box.firstElementChild!.className).toContain("whitespace-pre-wrap");
  });

  it("never makes a link of a path in inline code", () => {
    const box = show(tree(p({ k: "code", text: `/notes/${L}` })));
    expect(box.querySelector("a")).toBeNull();
    expect(box.querySelector("code")!.textContent).toBe(`/notes/${L}`);
  });

  it("links a note path in text and hands a plain click to onNavigate", () => {
    const onNavigate = vi.fn();
    const box = show(tree(p(t(`See [Harvest](/notes/${L}) now`))), { onNavigate });
    const a = box.querySelector("a")!;
    expect(a.getAttribute("href")).toBe(`/notes/${L}`);
    expect(a.textContent).toBe("Harvest");
    fireEvent.click(a);
    expect(onNavigate).toHaveBeenCalledWith(`/notes/${L}`);
  });

  it("shows a note's title for a bare path, in a link, from noteTitles", () => {
    const box = show(tree(p(t(`Read /notes/${L}`))), { noteTitles: new Map([[L, "Harvest plan"]]) });
    expect(box.querySelector("a")!.textContent).toBe("Harvest plan");
  });

  it("passes the character before a text leaf on, so a path after bold text is not a bare link but one after a space is", () => {
    const box = show(tree(p({ k: "strong", children: [t("a")] }, t(`/notes/${L}`, "a")), p(t(`/notes/${L}`, " "))));
    expect(box.querySelectorAll("a")).toHaveLength(1);
    expect(box.firstElementChild!.children[0]!.querySelector("a")).toBeNull();
    expect(box.firstElementChild!.children[1]!.querySelector("a")).not.toBeNull();
  });

  it("shows a source block as written, segmented, with no formatting", () => {
    const box = show(tree({ k: "source", text: `| a |\n| **b** | /notes/${L}` }));
    expect(box.querySelector("strong, table, pre")).toBeNull();
    expect(box.textContent).toContain("| **b** |");
    expect(box.querySelector("a")!.getAttribute("href")).toBe(`/notes/${L}`);
  });

  it("puts dir=auto on every top-level block", () => {
    const box = show(tree(p(t("one")), { k: "hr" }, { k: "quote", children: [p(t("q"))] }));
    const root = box.firstElementChild!;
    expect(root.children).toHaveLength(3);
    for (const child of root.children) expect(child.getAttribute("dir")).toBe("auto");
  });

  it("shows a node kind it does not know as text, never as an element built from its data", () => {
    const html = '<img src="https://evil.example/a.png" onerror="alert(1)">';
    const block = { k: "html", text: html, children: [{ k: "text", text: "child" }] } as unknown as MdBlock;
    const inline = { k: "image", text: "![x](https://evil.example/b.png)", src: "https://evil.example/b.png" } as unknown as MdInline;
    const box = show(tree(block, p(t("a "), inline, t(" b"))));
    expect(box.querySelector(RESOURCE_ELEMENTS)).toBeNull();
    expect(box.querySelector("[onerror], [src], [href]")).toBeNull();
    expect(box.textContent).toContain(html);
    expect(box.textContent).toContain("![x](https://evil.example/b.png)");
  });

  it("shows nothing for an unknown kind that has no text", () => {
    const box = show(tree({ k: "mystery", data: { a: 1 } } as unknown as MdBlock, p(t("a "), { k: "mystery" } as unknown as MdInline, t("b"))));
    expect(box.textContent).toBe("a b");
  });

  it("creates no resource element and no style or event attribute from hostile text", () => {
    const hostile = '[x](https://evil.example "t") ![i](https://evil.example/i.png) <img src=x onerror=alert(1)> <script>x</script>';
    const box = show(
      tree(
        p(t(hostile)),
        { k: "source", text: hostile },
        { k: "code", text: hostile, info: hostile },
        { k: "table", align: [null], head: [[t(hostile)]], rows: [[[t(hostile)]]] },
        { k: "h", level: 2, children: [t(hostile)] },
      ),
    );
    expect(box.querySelector(RESOURCE_ELEMENTS)).toBeNull();
    expect(box.querySelector("a")).toBeNull();
    expect(box.querySelector("[style], [onerror], [src]")).toBeNull();
  });

  it("renders only a longer last block again when the answer grows", () => {
    const para = (text: string) => ({ src: text, block: p(t(text)) });
    const { rerender } = render(view({ blocks: [para("one"), para("two")] }));
    vi.mocked(ChatSegments).mockClear();
    rerender(view({ blocks: [para("one"), para("two more")] }));
    expect(vi.mocked(ChatSegments).mock.calls.map(([props]) => props.text)).toEqual(["two more"]);
  });

  it("renders two equal blocks, which have the same source, each in its own place", () => {
    const rule = { src: "---", block: { k: "hr" } as MdBlock };
    const box = show({ blocks: [rule, { src: "text", block: p(t("text")) }, rule] });
    expect(box.querySelectorAll("hr")).toHaveLength(2);
  });

  it("renders a block again when the titles change", () => {
    const para = { src: "x", block: p(t(`/notes/${L}`, " ")) };
    const { rerender } = render(view({ blocks: [para] }));
    vi.mocked(ChatSegments).mockClear();
    rerender(view({ blocks: [para] }, { noteTitles: new Map([[L, "Title"]]) }));
    expect(vi.mocked(ChatSegments)).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Title")).toBeTruthy();
  });

  it("renders a block again when onNavigate changes, so a click goes to the new handler", () => {
    const para = { src: "x", block: p(t(`/notes/${L}`, " ")) };
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(view({ blocks: [para] }, { onNavigate: first }));
    rerender(view({ blocks: [para] }, { onNavigate: second }));
    fireEvent.click(screen.getByRole("link"));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(`/notes/${L}`);
  });

  it("renders a block again when the site origin changes", () => {
    const para = { src: "x", block: p(t(`[a](https://other.example/notes/${L})`)) };
    const { rerender } = render(view({ blocks: [para] }));
    expect(screen.queryByRole("link")).toBeNull();
    rerender(view({ blocks: [para] }, { siteOrigin: "https://other.example" }));
    expect(screen.getByRole("link").getAttribute("href")).toBe(`/notes/${L}`);
  });
});

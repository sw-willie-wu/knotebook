import { describe, expect, it } from "vitest";
import {
  FRAME_HEIGHT_DEFAULT,
  FRAME_HEIGHT_MAX,
  FRAME_HEIGHT_MIN,
  FRAME_HTML_MAX_BYTES,
  FRAME_SCRIPTS_POLICIES,
  carryFrameHeights,
  clampFrameHeight,
  findOversizeFrame,
  frameHeightComment,
  frameHtmlBytes,
  frameHtmlTooLarge,
  frameRunAllowed,
  frameThemeStyle,
} from "./frame-block.js";

type Blk = { id?: string; type: string; props?: Record<string, unknown>; content?: unknown; children?: Blk[] };
const frame = (html: string, height?: number, id?: string): Blk => ({
  ...(id === undefined ? {} : { id }),
  type: "frame",
  props: height === undefined ? { html } : { html, height },
});
const column = (...children: Blk[]): Blk => ({ type: "column", props: { width: 1 }, children });
const columnList = (...columns: Blk[]): Blk => ({ type: "columnList", children: columns });
const codeBlock = (language: unknown, text: string): Blk => ({ type: "codeBlock", props: { language }, content: text === "" ? [] : [{ type: "text", text }] });

describe("constants", () => {
  it("pins the cap and the height bounds", () => {
    expect(FRAME_HTML_MAX_BYTES).toBe(131_072);
    expect([FRAME_HEIGHT_DEFAULT, FRAME_HEIGHT_MIN, FRAME_HEIGHT_MAX]).toEqual([320, 80, 2000]);
  });
});

describe("frameHtmlBytes", () => {
  it("counts CJK as 3 and astral as 4 bytes", () => {
    expect(frameHtmlBytes("")).toBe(0);
    expect(frameHtmlBytes("abc")).toBe(3);
    expect(frameHtmlBytes("中文")).toBe(6);
    expect(frameHtmlBytes("\u{1F600}")).toBe(4);
  });

  it("counts a lone surrogate as the 3-byte replacement character", () => {
    expect(frameHtmlBytes("\uD800")).toBe(3);
    expect(frameHtmlBytes("a\uDC00b")).toBe(5);
  });
});

describe("frameHtmlTooLarge", () => {
  it("is false at exactly the cap and for non-strings", () => {
    expect(frameHtmlTooLarge("a".repeat(FRAME_HTML_MAX_BYTES))).toBe(false);
    expect(frameHtmlTooLarge("a".repeat(FRAME_HTML_MAX_BYTES + 1))).toBe(true);
    for (const v of [undefined, null, 5, {}, ["a".repeat(FRAME_HTML_MAX_BYTES + 1)]]) expect(frameHtmlTooLarge(v)).toBe(false);
  });

  it("counts bytes, not characters", () => {
    expect(frameHtmlTooLarge("中".repeat(Math.floor(FRAME_HTML_MAX_BYTES / 3)))).toBe(false);
    expect(frameHtmlTooLarge("中".repeat(Math.floor(FRAME_HTML_MAX_BYTES / 3) + 1))).toBe(true);
  });
});

describe("clampFrameHeight", () => {
  it("handles NaN, Infinity, strings, 79.6, 2000.4", () => {
    expect(clampFrameHeight(Number.NaN)).toBe(320);
    expect(clampFrameHeight(Infinity)).toBe(320);
    expect(clampFrameHeight(-Infinity)).toBe(320);
    expect(clampFrameHeight("500")).toBe(320);
    expect(clampFrameHeight(undefined)).toBe(320);
    expect(clampFrameHeight(null)).toBe(320);
    expect(clampFrameHeight(79.6)).toBe(80);
    expect(clampFrameHeight(2000.4)).toBe(2000);
  });

  it("rounds and clamps into 80-2000", () => {
    expect(clampFrameHeight(0)).toBe(80);
    expect(clampFrameHeight(-5)).toBe(80);
    expect(clampFrameHeight(5000)).toBe(2000);
    expect(clampFrameHeight(300.4)).toBe(300);
    expect(clampFrameHeight(300.5)).toBe(301);
  });
});

describe("frameHeightComment", () => {
  it.each<[string, number]>([
    ["<!-- height: 500 --><p>x</p>", 500],
    ["<!--height:500-->\n<p>x</p>", 500],
    ["  <!-- Height: 500px -->", 500],
    ["<!-- height: 500 px -->", 500],
    ["<!-- height: 10 -->", 80],
    ["<!-- height: 999999999 -->", 2000],
  ])("%j asks for %i", (html, height) => {
    expect(frameHeightComment(html)).toBe(height);
  });

  it.each([
    "", "<p>x</p>", "<!-- height: tall -->", "<!-- height: 50% -->", "<!-- height: -5 -->", "<!-- height: 500.5 -->", "<!-- height 500 -->",
    "<!-- max-height: 500 -->", "<!-- height: 500; width: 3 -->", "<!-- height: 500", "<p>x</p><!-- height: 500 -->", "\n<!-- height: 500 -->",
    "<!-- height: 9999999999 -->",
  ])("%j is an ordinary source", (html) => {
    expect(frameHeightComment(html)).toBeUndefined();
  });
});

describe("frameThemeStyle", () => {
  it.each(["", "<p>x</p>", '<meta name="viewport" content="width=device-width">', "<style>:root{color-scheme:light}</style>", '<meta name="theme-color" content="x"><p name="color-scheme">'])(
    "is given to %j",
    (html) => {
      expect(frameThemeStyle(html)).toMatch(/^<style>@layer\{.*prefers-color-scheme:dark.*<\/style>$/);
    },
  );

  it.each(['<meta name="color-scheme" content="light">', "<META content=dark name = 'color-scheme'>", "<p>x</p><meta\nname=color-scheme content=dark>"])("is left out for %j", (html) => {
    expect(frameThemeStyle(html)).toBe("");
  });

  it("stays fast on a source at the size limit built to repeat the scan", () => {
    const started = performance.now();
    for (const piece of ["<meta ", "<meta name", "name ", "<meta name="]) frameThemeStyle("<meta " + piece.repeat(Math.floor(FRAME_HTML_MAX_BYTES / piece.length)));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("carryFrameHeights with height comments", () => {
  const at = (height: number, body: string) => `<!-- height: ${height} -->${body}`;
  const fromFence = (html: string): Blk => frame(html, frameHeightComment(html));
  const heights = (before: Blk[], after: Blk[]) => carryFrameHeights(before, after).map((b) => b.props!.height);

  it("an unchanged source keeps the dragged height, not the comment's", () => {
    expect(heights([frame(at(500, "a"), 700)], [fromFence(at(500, "a"))])).toEqual([700]);
  });

  it("a changed source with the same number keeps the dragged height", () => {
    expect(heights([frame(at(500, "a"), 700)], [fromFence(at(500, "b"))])).toEqual([700]);
  });

  it("a changed number wins over the dragged height", () => {
    expect(heights([frame(at(500, "a"), 700)], [fromFence(at(600, "a"))])).toEqual([600]);
  });

  it("a comment added to a frame that had none, and a new frame, take the comment's height", () => {
    expect(heights([frame("a", 700)], [fromFence(at(500, "a"))])).toEqual([500]);
    expect(heights([], [fromFence(at(500, "a"))])).toEqual([500]);
  });

  it("a comment taken out keeps the height the frame had", () => {
    expect(heights([frame(at(500, "a"), 700)], [fromFence("a")])).toEqual([700]);
  });

  it("a new number uses up the place of the frame it replaces", () => {
    expect(heights([frame("a", 700), frame("b", 900)], [fromFence(at(600, "a2")), fromFence("b2")])).toEqual([600, 900]);
    expect(heights([frame("a", 700), frame("b", 900)], [fromFence("a2"), fromFence(at(600, "b2"))])).toEqual([700, 600]);
  });

  it("frames matched by source or by number are not counted among those left", () => {
    const before = [frame("same", 400), frame(at(500, "x"), 800), frame("a", 700)];
    expect(heights(before, [fromFence("a2"), fromFence("same"), fromFence(at(500, "x2"))])).toEqual([700, 400, 800]);
  });

  it("an unchanged frame gets its own height even when a changed one with the same number comes first", () => {
    expect(heights([frame(at(500, "a"), 700), frame(at(500, "b"), 900)], [fromFence(at(500, "new")), fromFence(at(500, "a"))])).toEqual([900, 700]);
  });

  it("each replaced frame gives its height once", () => {
    expect(heights([frame(at(500, "a"), 700)], [fromFence(at(500, "b")), fromFence(at(500, "c"))])).toEqual([700, 500]);
  });

  it("a height written on the block itself, other than the comment's, is left alone", () => {
    expect(heights([frame(at(500, "a"), 700)], [frame(at(500, "a"), 900)])).toEqual([900]);
  });

  it("works for nested frames", () => {
    const out = carryFrameHeights([columnList(column(frame(at(500, "a"), 700)))], [columnList(column(fromFence(at(500, "b"))))]);
    expect(out[0]!.children![0]!.children![0]!.props!.height).toBe(700);
  });
});

describe("carryFrameHeights", () => {
  it("keeps the height of an unchanged frame", () => {
    const out = carryFrameHeights([frame("<p>a</p>", 500)], [frame("<p>a</p>")]);
    expect(out[0]!.props).toEqual({ html: "<p>a</p>", height: 500 });
  });

  it("a changed frame keeps the height of the one it replaces", () => {
    const out = carryFrameHeights([frame("<p>a</p>", 500)], [frame("<p>b</p>")]);
    expect(out[0]!.props).toEqual({ html: "<p>b</p>", height: 500 });
  });

  it("several changed frames keep their heights in document order, nested ones too", () => {
    const before = [columnList(column(frame("a", 500))), frame("b", 700)];
    const out = carryFrameHeights(before, [columnList(column(frame("a2"))), frame("b2")]);
    expect([out[0]!.children![0]!.children![0]!.props!.height, out[1]!.props!.height]).toEqual([500, 700]);
  });

  it("changed frames get no height when one was added or removed, and an unchanged one still keeps its own", () => {
    expect(carryFrameHeights([frame("a", 500)], [frame("a2"), frame("new")]).map((b) => b.props!.height)).toEqual([undefined, undefined]);
    expect(carryFrameHeights([frame("a", 500), frame("b", 700)], [frame("b2")]).map((b) => b.props!.height)).toEqual([undefined]);
    expect(carryFrameHeights([frame("a", 500)], [frame("new"), frame("a")]).map((b) => b.props!.height)).toEqual([undefined, 500]);
  });

  it("assigns heights of identical sources in order, each used once", () => {
    const before = [frame("same", 100), frame("same", 200)];
    const out = carryFrameHeights(before, [frame("same"), frame("same"), frame("same")]);
    expect(out.map((b) => b.props!.height)).toEqual([100, 200, undefined]);
  });

  it("finds the source frame nested in before and the target nested in after", () => {
    const before = [columnList(column(frame("x", 640)))];
    const after = [{ type: "paragraph", children: [frame("x")] }];
    expect(carryFrameHeights(before, after)[0]!.children![0]!.props!.height).toBe(640);

    const afterCol = [columnList(column(frame("x")))];
    expect(carryFrameHeights(before, afterCol)[0]!.children![0]!.children![0]!.props!.height).toBe(640);

    expect(carryFrameHeights([frame("y", 700)], [frame("y")])[0]!.props!.height).toBe(700);
  });

  it("walks before depth first, a block before its children", () => {
    const before = [{ type: "paragraph", children: [frame("x", 111)] }, frame("x", 222)];
    const out = carryFrameHeights(before, [frame("x"), frame("x")]);
    expect(out.map((b) => b.props!.height)).toEqual([111, 222]);
  });

  it("carries across the fence round trip: stored trailing newline, CRLF, and a second newline", () => {
    expect(carryFrameHeights([frame("x\n", 500)], [frame("x")])[0]!.props!.height).toBe(500);
    expect(carryFrameHeights([frame("a\r\nb\r\n", 500)], [frame("a\nb")])[0]!.props!.height).toBe(500);
    expect(carryFrameHeights([frame("a\rb", 500)], [frame("a\nb")])[0]!.props!.height).toBe(500);
    expect(carryFrameHeights([frame("x\n\n", 500)], [frame("x\n")])[0]!.props!.height).toBe(500);
  });

  it("does not take a source with an extra newline on the arriving side for the same source", () => {
    expect(carryFrameHeights([frame("x", 500)], [frame("x\n"), frame("new")])[0]!.props).toEqual({ html: "x\n" });
  });

  it("leaves a frame that already has a height alone", () => {
    const out = carryFrameHeights([frame("a", 500)], [frame("a", 900)]);
    expect(out[0]!.props!.height).toBe(900);
  });

  it("does not consume a source frame for a target that already has a height", () => {
    const out = carryFrameHeights([frame("a", 500)], [frame("a", 900), frame("a")]);
    expect(out.map((b) => b.props!.height)).toEqual([900, 500]);
  });

  it("does not modify before or the input after, and returns a new array", () => {
    const before = [frame("a", 500)];
    const after = [frame("a")];
    const beforeCopy = structuredClone(before);
    const afterCopy = structuredClone(after);
    const out = carryFrameHeights(before, after);
    expect(before).toEqual(beforeCopy);
    expect(after).toEqual(afterCopy);
    expect(out).not.toBe(after);
  });

  it("leaves other block types and blocks without a frame untouched", () => {
    const p = { type: "paragraph", content: [{ type: "text", text: "hi" }] };
    const out = carryFrameHeights([frame("a", 500)], [p]);
    expect(out).toEqual([p]);
    expect(out[0]).toBe(p);
  });

  it("treats a non-string html as matching nothing", () => {
    const out = carryFrameHeights([{ type: "frame", props: { html: 5, height: 500 } }], [{ type: "frame", props: { html: 5 } }]);
    expect(out[0]!.props).toEqual({ html: 5 });
  });
});

describe("findOversizeFrame", () => {
  const big = "a".repeat(FRAME_HTML_MAX_BYTES + 1);

  it("flags an over-cap frame block, and a leftover frame code block", () => {
    expect(findOversizeFrame([frame(big)])).toBe(true);
    expect(findOversizeFrame([{ type: "paragraph", children: [columnList(column(frame(big)))] }])).toBe(true);
    expect(findOversizeFrame([codeBlock("frame", big)])).toBe(true);
    expect(findOversizeFrame([codeBlock("  FRAME ", "<p>x</p>")])).toBe(true);
    expect(findOversizeFrame([{ type: "paragraph", children: [codeBlock("frame", "x")] }])).toBe(true);
  });

  it("passes an at-cap frame and an empty frame code block", () => {
    expect(findOversizeFrame([frame("a".repeat(FRAME_HTML_MAX_BYTES))])).toBe(false);
    expect(findOversizeFrame([codeBlock("frame", "")])).toBe(false);
    expect(findOversizeFrame([])).toBe(false);
  });

  it("ignores other code blocks, non-string html and non-array input pieces", () => {
    expect(findOversizeFrame([codeBlock("html", big), codeBlock(undefined, big), { type: "frame", props: { html: 7 } }, { type: "frame" }])).toBe(false);
  });
});

describe("frameRunAllowed", () => {
  const policies = ["off", "members", "everyone"] as const;
  const contexts = ["member", "public", "none"] as const;
  const expected: Record<(typeof contexts)[number], Record<(typeof policies)[number], boolean>> = {
    member: { off: false, members: true, everyone: true },
    public: { off: false, members: false, everyone: true },
    none: { off: false, members: false, everyone: false },
  };

  it("3x3 matrix plus undefined and unknown", () => {
    expect([...FRAME_SCRIPTS_POLICIES]).toEqual(["off", "members", "everyone"]);
    for (const context of contexts) {
      for (const policy of policies) {
        expect(frameRunAllowed(context, policy), `${context} / ${policy}`).toBe(expected[context][policy]);
      }
      expect(frameRunAllowed(context, undefined), `${context} / undefined`).toBe(false);
      expect(frameRunAllowed(context, "bogus" as never), `${context} / bogus`).toBe(false);
      for (const policy of ["Everyone", "MEMBERS", null, 1, true] as never[]) {
        expect(frameRunAllowed(context, policy), `${context} / ${String(policy)}`).toBe(false);
      }
    }
    for (const context of ["Member", "PUBLIC", "", "bogus", undefined, null, 1] as never[]) {
      for (const policy of [...policies, undefined]) {
        expect(frameRunAllowed(context, policy), `${String(context)} / ${policy}`).toBe(false);
      }
    }
  });
});

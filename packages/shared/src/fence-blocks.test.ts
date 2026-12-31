import { describe, expect, it } from "vitest";
import { FENCE_BLOCKS, fenceBlockFor } from "./fence-blocks.js";
import { FRAME_HTML_MAX_BYTES } from "./frame-block.js";
import { FRAME_LANGUAGE, MATH_LANGUAGE, MERMAID_LANGUAGE, frameBlockConfig, mathBlockConfig, mermaidBlockConfig } from "./note-schema-config.js";

describe("fenceBlockFor", () => {
  it("maps the mermaid and math fences to their block types", () => {
    expect(fenceBlockFor("mermaid", "graph TD")).toEqual({ type: "mermaid", props: { code: "graph TD" } });
    expect(fenceBlockFor("math", "E=mc^2")).toEqual({ type: "math", props: { tex: "E=mc^2" } });
  });

  it.each([
    ["Mermaid", "mermaid", "code"],
    ["MERMAID", "mermaid", "code"],
    ["Math", "math", "tex"],
    ["MATH", "math", "tex"],
    [" math\t", "math", "tex"],
  ])("matches %j without regard to case or surrounding whitespace (#590)", (language, type, prop) => {
    expect(fenceBlockFor(language, "x")).toEqual({ type, props: { [prop]: "x" } });
  });

  it.each(["latex", "tex", "LaTeX", "mathematica", "mathx", "math-foo", "ma th", "", "  ", "constructor", "__proto__", "toString", "hasOwnProperty", "CONSTRUCTOR"])(
    "the language %j is not a fence block",
    (language) => {
      expect(fenceBlockFor(language, "x")).toBeNull();
    },
  );

  it.each([undefined, null, 0, {}, ["math"]])("a non-string language %j is not a fence block", (language) => {
    expect(fenceBlockFor(language, "x")).toBeNull();
  });

  it("is a table of exactly the three fence languages", () => {
    expect([...FENCE_BLOCKS.keys()].sort()).toEqual(["frame", "math", "mermaid"]);
  });

  it("maps the frame fence to a frame block without a height", () => {
    expect(fenceBlockFor("frame", "<p>hi</p>")).toEqual({ type: "frame", props: { html: "<p>hi</p>" } });
    expect(fenceBlockFor(" FRAME ", "<p>hi</p>")).toEqual({ type: "frame", props: { html: "<p>hi</p>" } });
  });

  it("a frame fence that starts with a height comment carries that height and keeps the comment", () => {
    const html = "<!-- height: 500 -->\n<p>hi</p>";
    expect(fenceBlockFor("frame", html)).toEqual({ type: "frame", props: { html, height: 500 } });
    expect(fenceBlockFor("mermaid", html)).toEqual({ type: "mermaid", props: { code: html } });
  });

  it("over-cap frame fence returns null", () => {
    expect(fenceBlockFor("frame", "a".repeat(FRAME_HTML_MAX_BYTES + 1))).toBeNull();
    expect(fenceBlockFor("frame", "中".repeat(Math.floor(FRAME_HTML_MAX_BYTES / 3) + 1))).toBeNull();
  });

  it("at-cap frame fence returns a frame block without height", () => {
    const html = "a".repeat(FRAME_HTML_MAX_BYTES);
    expect(fenceBlockFor("frame", html)).toEqual({ type: "frame", props: { html } });
  });

  it("the size cap does not apply to mermaid or math", () => {
    const big = "a".repeat(FRAME_HTML_MAX_BYTES + 1);
    expect(fenceBlockFor("mermaid", big)).toEqual({ type: "mermaid", props: { code: big } });
    expect(fenceBlockFor("math", big)).toEqual({ type: "math", props: { tex: big } });
  });

  // A fence's content keeps the spaces a line has past the fence's own indentation, so ```math with the line `  x_1` reaches here
  // as "  x_1". Blank lines at the end don't make a second line.
  it.each([
    ["  x_1", "x_1"],
    ["   x_1", "x_1"],
    ["\tx_1", "x_1"],
    [" \t x_1", "x_1"],
    ["x_1", "x_1"],
    ["  x_1  ", "x_1  "],
    ["  x_1\n", "x_1\n"],
    ["\tx_1\n\n", "x_1\n\n"],
    ["  x_1\n  ", "x_1\n  "],
    ["  x_1\n\t\n", "x_1\n\t\n"],
    ["   ", ""],
  ])("a one-line math source %j loses the spaces and tabs before it", (source, tex) => {
    expect(fenceBlockFor("math", source)).toEqual({ type: "math", props: { tex } });
    expect(fenceBlockFor(" Math ", source)).toEqual({ type: "math", props: { tex } });
  });

  // Unlike a space or a tab, these change what KaTeX draws.
  it.each([
    ["a no-break space", "\u00a0x_1", "\u00a0x_1"],
    ["an ideographic space", "\u3000x_1", "\u3000x_1"],
    ["a byte order mark", "\ufeffx_1", "\ufeffx_1"],
    ["a form feed", "\fx_1", "\fx_1"],
    ["spaces before a no-break space", "  \u00a0x_1", "\u00a0x_1"],
  ])("other whitespace before a one-line math source stays: %s", (_name, source, tex) => {
    expect(fenceBlockFor("math", source)).toEqual({ type: "math", props: { tex } });
  });

  it.each([
    ["every line indented", "  a_1 \\\\\n  b_1"],
    ["only the first line indented", "  a\nb"],
    ["a leading line break", "\n  x"],
  ])("a math source of more than one line is kept as written: %s", (_name, source) => {
    expect(fenceBlockFor("math", source)).toEqual({ type: "math", props: { tex: source } });
  });

  it.each(["  graph TD", "\tgraph TD", "  graph TD\n  A-->B"])("a mermaid source %j keeps its leading whitespace", (source) => {
    expect(fenceBlockFor("mermaid", source)).toEqual({ type: "mermaid", props: { code: source } });
    expect(fenceBlockFor("frame", source)).toEqual({ type: "frame", props: { html: source } });
  });
});

describe("FENCE_BLOCKS vs the block configs", () => {
  it("the languages and prop names match the schema constants", () => {
    expect(FENCE_BLOCKS.get(MERMAID_LANGUAGE)).toEqual({ type: mermaidBlockConfig.type, prop: Object.keys(mermaidBlockConfig.propSchema)[0] });
    expect(FENCE_BLOCKS.get(MATH_LANGUAGE)).toEqual({ type: mathBlockConfig.type, prop: Object.keys(mathBlockConfig.propSchema)[0] });
    expect(Object.keys(frameBlockConfig.propSchema)[0]).toBe("html");
    expect(FENCE_BLOCKS.get(FRAME_LANGUAGE)).toEqual({ type: frameBlockConfig.type, prop: "html", maxBytes: FRAME_HTML_MAX_BYTES });
  });
});

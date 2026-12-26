import { describe, expect, it } from "vitest";
import { displayMathSource, fenceDisplayMath } from "./display-math.js";

describe("fenceDisplayMath: a standalone $$ paragraph becomes a math fence", () => {
  it("single line between prose keeps underscores and backslashes untouched", () => {
    expect(fenceDisplayMath("前文\n\n$$R(c) = \\sum_{i} \\frac{w_i}{K + \\mathrm{rank}_i(c)}$$\n\n後文\n")).toBe(
      "前文\n\n```math\nR(c) = \\sum_{i} \\frac{w_i}{K + \\mathrm{rank}_i(c)}\n```\n\n後文\n",
    );
  });

  it("multi-line form keeps the inner lines verbatim", () => {
    expect(fenceDisplayMath("$$\nR(c) = \\sum_{i} w_i\n$$\n")).toBe("```math\nR(c) = \\sum_{i} w_i\n```\n");
    expect(fenceDisplayMath("$$\n  a_1 \\\\\n  b_1\n$$")).toBe("```math\n  a_1 \\\\\n  b_1\n```");
  });

  it("converts every block of a document without one swallowing the next", () => {
    expect(fenceDisplayMath("$$a$$\n\n中間\n\n$$b$$\n")).toBe("```math\na\n```\n\n中間\n\n```math\nb\n```\n");
  });

  it("converts a block inside a column (blank lines around it)", () => {
    const col = (inner: string) => `<div data-kb-column style="flex:1">\n\n${inner}\n\n</div>`;
    expect(fenceDisplayMath(col("$$x_1$$"))).toBe(col("```math\nx_1\n```"));
  });

  it.each(["", " ", "  ", "   "])("accepts 0-3 leading spaces and writes the fence with the same indentation: %j", (pad) => {
    expect(fenceDisplayMath(`${pad}$$x$$\n`)).toBe(`${pad}\`\`\`math\n${pad}x\n${pad}\`\`\`\n`);
    expect(fenceDisplayMath(`${pad}$$\n${pad}x\n${pad}$$\n`)).toBe(`${pad}\`\`\`math\n${pad}x\n${pad}\`\`\`\n`);
  });

  it("a formula on a list item's continuation line stays indented under the item", () => {
    expect(fenceDisplayMath("1. Compute the mean:\n\n   $$\\mu = \\frac{1}{n}\\sum_i x_i$$\n\n2. Next step\n")).toBe(
      "1. Compute the mean:\n\n   ```math\n   \\mu = \\frac{1}{n}\\sum_i x_i\n   ```\n\n2. Next step\n",
    );
    expect(fenceDisplayMath("- item\n\n  $$x$$\n\n  more")).toBe("- item\n\n  ```math\n  x\n  ```\n\n  more");
  });

  it("the multi-line form indents the fence lines and leaves body lines that are indented at least as far unchanged", () => {
    expect(fenceDisplayMath("- item\n\n  $$\n  a_1 \\\\\n    b_1\n  $$\n\n  more")).toBe("- item\n\n  ```math\n  a_1 \\\\\n    b_1\n  ```\n\n  more");
  });

  it("the multi-line form moves a body indented less than the fence right as a whole, so no line falls out of the list item", () => {
    expect(fenceDisplayMath("- item\n\n  $$\nx\n y\n  $$\n\n  more")).toBe("- item\n\n  ```math\n  x\n   y\n  ```\n\n  more");
    expect(fenceDisplayMath("   $$\n a\n     b\n   $$")).toBe("   ```math\n   a\n       b\n   ```");
  });

  it("the fence takes the opening line's indentation when the closing line is indented differently", () => {
    expect(fenceDisplayMath("  $$\n  x\n$$")).toBe("  ```math\n  x\n  ```");
    expect(fenceDisplayMath("$$\nx\n   $$")).toBe("```math\nx\n```");
  });

  it("indentation that is not spaces is written as spaces, so the fence is still a fence", () => {
    expect(fenceDisplayMath("\u00a0$$x$$")).toBe(" ```math\n x\n ```");
  });

  it("accepts a document that starts or ends with the block, and CRLF-free blank lines holding spaces", () => {
    expect(fenceDisplayMath("$$a$$")).toBe("```math\na\n```");
    expect(fenceDisplayMath("x\n  \n$$a$$\n \ny")).toBe("x\n  \n```math\na\n```\n \ny");
  });
});

describe("fenceDisplayMath: everything else is returned unchanged", () => {
  it.each([
    ["inline $$ in a sentence", "答案是 $$x$$ 喔\n"],
    ["inline $...$", "範圍是 $[-1, 1]$。\n"],
    ["currency with $$", "價格 $$5 到 $$10\n"],
    ["a standalone $...$ paragraph", "前文\n\n$x^2$\n\n後文\n"],
    ["a lone amount", "$5\n"],
    ["a lone $5$", "$5$\n"],
    ["two amounts", "$5 to $10\n"],
    ["two amounts mid-sentence", "它花了 $5，另一個 $10。\n"],
    ["no closing line", "$$\nx = 1\n"],
    ["inside a text fence", "```text\n$$x$$\n```\n"],
    ["inside a latex fence", "```latex\n$$x$$\n```\n"],
    ["inside a tilde fence", "~~~\n$$x$$\n~~~\n"],
    ["inside a text fence with blank lines around", "```text\n\n$$x$$\n\n```\n"],
    ["inside a latex fence with blank lines around", "```latex\n\n$$x$$\n\n```\n"],
    ["inside a tilde fence with blank lines around", "~~~\n\n$$x$$\n\n~~~\n"],
    ["inside a longer fence holding a shorter one", "````\n```\n\n$$x$$\n\n```\n````\n"],
    ["multi-line inside a fence", "```\n\n$$\nx\n$$\n\n```\n"],
    ["inline code", "`$$x$$`\n"],
    ["escaped dollars", "\\$\\$x\\$\\$\n"],
    ["four-space indent", "    $$x$$\n"],
    ["tab indent (a tab reaches column 4)", "\t$$x$$\n"],
    ["a space then a tab", " \t$$x$$\n"],
    ["three spaces then a tab", "   \t$$x$$\n"],
    ["tab-indented opener of the multi-line form", "\t$$\nx\n$$\n"],
    ["tab-indented closer of the multi-line form", "$$\nx\n\t$$\n"],
    ["four-space closer of the multi-line form", "$$\nx\n    $$\n"],
    ["quote", "> $$x$$\n"],
    ["list item", "- $$x$$\n"],
    ["empty single line", "$$$$\n"],
    ["empty multi-line", "$$\n$$\n"],
    ["blank-only body", "$$\n \n$$\n"],
    ["text glued after", "$$x$$\n接著的文字\n"],
    ["text glued before", "前一行文字\n$$x$$\n"],
    ["blank line inside the body", "$$\na\n\nb\n$$\n"],
    ["two formulas on one line", "$$a$$ and $$b$$\n"],
    ["triple dollars", "$$$x$$$\n"],
    ["a fence-looking single line", "$$```$$\n"],
    ["a longer fence-looking single line", "$$````$$\n"],
    ["a tilde fence-looking single line", "$$~~~$$\n"],
    ["a trailing backslash that escapes the closer", "$$a\\$$\n"],
    ["three trailing backslashes", "$$a\\\\\\$$\n"],
    ["$$ inside a multi-line body", "$$\na $$ b\n$$\n"],
    ["a fence-looking body line", "$$\n```\nx\n```\n$$\n"],
    ["opener with trailing text", "$$ x\ny\n$$\n"],
    ["the formula after a fence with no blank line", "```\ncode\n```\n$$x$$\n"],
  ])("%s", (_name, input) => {
    expect(fenceDisplayMath(input)).toBe(input);
  });

  it("with leaveFirstBlock the first block is kept as text and later blocks still convert", () => {
    expect(fenceDisplayMath("$$a_1$$\n\nnext\n\n$$b$$\n", { leaveFirstBlock: true })).toBe("$$a_1$$\n\nnext\n\n```math\nb\n```\n");
    expect(fenceDisplayMath("$$\nx\n$$\n\n$$b$$", { leaveFirstBlock: true })).toBe("$$\nx\n$$\n\n```math\nb\n```");
    expect(fenceDisplayMath("# T\n\n$$a$$", { leaveFirstBlock: true })).toBe("# T\n\n```math\na\n```");
    expect(fenceDisplayMath("\n\n$$a$$", { leaveFirstBlock: true })).toBe("\n\n$$a$$");
    expect(fenceDisplayMath("$$a$$")).toBe("```math\na\n```");
  });

  it("with leaveLastBlock the last block is kept as text and earlier blocks still convert", () => {
    expect(fenceDisplayMath("intro\n\n$$a$$", { leaveLastBlock: true })).toBe("intro\n\n$$a$$");
    expect(fenceDisplayMath("intro\n\n$$a$$\n\n", { leaveLastBlock: true })).toBe("intro\n\n$$a$$\n\n");
    expect(fenceDisplayMath("$$a$$\n\nend", { leaveLastBlock: true })).toBe("```math\na\n```\n\nend");
    expect(fenceDisplayMath("$$a$$\n\n$$b$$", { leaveLastBlock: true })).toBe("```math\na\n```\n\n$$b$$");
  });

  it("a single block is kept as text when either end merges into typed text", () => {
    expect(fenceDisplayMath("$$a$$", { leaveFirstBlock: true })).toBe("$$a$$");
    expect(fenceDisplayMath("$$a$$", { leaveLastBlock: true })).toBe("$$a$$");
    expect(fenceDisplayMath("$$a$$", { leaveFirstBlock: false, leaveLastBlock: false })).toBe("```math\na\n```");
  });

  it.each(["```js\nx\n```", "```math\nx\n```", "~~~\nx\n~~~"])("a leading fence counts as the first block: %j", (fenceBlock) => {
    expect(fenceDisplayMath(fenceBlock + "\n\n$$a_1$$", { leaveFirstBlock: true })).toBe(fenceBlock + "\n\n```math\na_1\n```");
  });

  it("a closed fence ends the protection: a block after it is converted", () => {
    expect(fenceDisplayMath("```text\n$$a$$\n```\n\n$$b$$\n")).toBe("```text\n$$a$$\n```\n\n```math\nb\n```\n");
  });
});

describe("displayMathSource", () => {
  it.each([
    ["$$x$$", "x"],
    ["  $$ x_1 $$  ", "x_1"],
    ["$$\na_1\n$$", "a_1"],
    // a body of one line has no spaces or tabs before it; other whitespace changes what KaTeX draws and stays
    ["$$\n  x_1\n$$", "x_1"],
    ["$$\n\t x_1\n$$", "x_1"],
    ["$$\n\u00a0x_1\n$$", "\u00a0x_1"],
    [" $$\n a\n b\n $$ ", " a\n b"],
    ["$$a\\\\$$", "a\\\\"],
    ["$$a \\\\$$", "a \\\\"],
    ["$$\na \\\\\nb\n$$", "a \\\\\nb"],
  ])("reads %j", (text, tex) => {
    expect(displayMathSource(text)).toBe(tex);
  });

  it.each(["", "$$", "$$$$", "x", "$x$", "$$x", "x$$", "答案 $$x$$", "$$\n$$", "$$\n\n$$", "$$a$$ $$b$$", "$$x$$$", "$$```$$", "$$~~~$$", "$$a\\$$", "$$a\\\\\\$$", "$$\na $$ b\n$$"])("rejects %j", (text) => {
    expect(displayMathSource(text)).toBeNull();
  });
});

describe("fenceDisplayMath: running time", () => {
  // Measured on a loaded dev machine before the fix: ~4 s for 40,000 repeats of "$$x$$\n\n" (each candidate rescanned all remaining lines).
  // The limit is far above the linear-time cost (a few ms) and far below the quadratic cost, so load noise cannot turn it red.
  const LIMIT_MS = 1500;
  it.each([
    ["standalone one-line blocks", "$$x$$\n\n".repeat(50000)],
    ["openers that never close", "$$x\n\n".repeat(52429)],
  ])("%s: linear with and without leaveLastBlock", (_name, input) => {
    for (const options of [{}, { leaveLastBlock: true }]) {
      const started = performance.now();
      fenceDisplayMath(input, options);
      expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    }
  });
});

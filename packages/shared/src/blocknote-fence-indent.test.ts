// This repo patches @blocknote/core so that an indented fence's indentation is removed from its content lines, as CommonMark
// section 4.5 says (patches/@blocknote__core@0.52.1.patch, #703); if this fails after upgrading BlockNote, regenerate that patch.
import { markdownToHTML } from "@blocknote/core";
import { describe, expect, it } from "vitest";

const code = (text: string, lang = "") => `<pre><code${lang === "" ? "" : ` data-language="${lang}"`}>${text}</code></pre>`;

describe("markdownToHTML: up to N spaces are removed from each content line of a fence indented N spaces", () => {
  const rows: [string, string, string][] = [
    ["an unindented fence keeps its content as written", "```js\n  const a = 1;\n```", code("  const a = 1;", "js")],
    ["one space", " ```js\n const a = 1;\n ```", code("const a = 1;", "js")],
    ["two spaces", "  ```js\n  const a = 1;\n  ```", code("const a = 1;", "js")],
    ["three spaces", "   ```js\n   const a = 1;\n   ```", code("const a = 1;", "js")],
    ["deeper lines keep what is past the fence's indentation", "  ```js\n  if (x) {\n    y();\n  }\n  ```", code("if (x) {\n  y();\n}", "js")],
    ["a line indented less than the fence loses what it has", "   ```\n a\n  b\nc\n   ```", code("a\nb\nc")],
    ["blank and whitespace-only lines", "  ```\n  a\n\n   \n  b\n  ```", code("a\n\n \nb")],
    ["a tab is not a space and stays", "  ```\n\ta\n  ```", code("\ta")],
    ["a tilde fence", "  ~~~py\n  x = 1\n  ~~~", code("x = 1", "py")],
    ["the closing fence's indentation does not matter", "  ```\n  a\n```", code("a")],
    ["an unindented fence closed by an indented fence", "```\n  a\n   ```", code("  a")],
    ["an unclosed fence", "  ```\n  a\n  b", code("a\nb")],
    ["a fence-looking line indented four or more spaces is content, not the closing fence", "  ```\n      ```\n  ```", code("    ```")],
    ["a fence-looking line indented four spaces stays content even after losing the fence's two", "  ```\n    ```\n  ```", code("  ```")],
    ["math, mermaid and frame fences alike", "  ```math\n  a_1 \\\\\n  b_1\n  ```\n\n  ```mermaid\n  graph TD\n    A-->B\n  ```\n\n  ```frame\n  <pre>\n    x\n  </pre>\n  ```", code("a_1 \\\\\nb_1", "math") + code("graph TD\n  A--&gt;B", "mermaid") + code("&lt;pre&gt;\n  x\n&lt;/pre&gt;", "frame")],
    ["in a list item, a fence at the item's content column is unchanged", "- item\n\n  ```js\n  x\n    y\n  ```", `<ul><li><p>item</p>${code("x\n  y", "js")}</li></ul>`],
    ["in a list item, a fence indented past the content column loses that much", "- item\n\n    ```js\n    x\n    ```", `<ul><li><p>item</p>${code("x", "js")}</li></ul>`],
    ["in a nested list item", "- a\n  - b\n\n    ```js\n    x\n    ```", `<ul><li><p>a</p><ul><li><p>b</p>${code("x", "js")}</li></ul></li></ul>`],
    ["in a quote, after the marker", "> ```js\n> x\n> ```", `<blockquote>${code("x", "js")}</blockquote>`],
    ["in a quote, indented after the marker", ">   ```js\n>   x\n>   ```", `<blockquote>${code("x", "js")}</blockquote>`],
    ["fence-looking lines in an HTML block are not a fence", "<div>\n  ```\n  a\n  ```\n</div>", "<div>\n  ```\n  a\n  ```\n</div>"],
  ];
  for (const [name, input, expected] of rows) {
    it(name, () => {
      expect(markdownToHTML(input)).toBe(expected);
    });
  }
});

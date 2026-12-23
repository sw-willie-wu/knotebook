import { afterEach, describe, expect, it, vi } from "vitest";
import { hasExecutableContent } from "./executable";

const CAP = 131_072;

const EXECUTABLE: [string, string][] = [
  ["script element", "<p>x</p><script>alert(1)</script>"],
  ["upper-case script element", "<SCRIPT>alert(1)</SCRIPT>"],
  ["SVG script element", "<svg><script>alert(1)</script></svg>"],
  ["script inside a template", "<template><script>alert(1)</script></template>"],
  ["onload attribute", '<img src="data:," onload="x()">'],
  ["upper-case event attribute", '<button ONCLICK="x()">go</button>'],
  ["event attribute after a slash", "<img/onerror=alert(1)>"],
  ["event attribute directly after a quoted value", '<img src="x"onload="y()">'],
  ["event attribute after a single-quoted value", "<img src='x'onload='y()'>"],
  ["whitespace and a newline before the equals sign", "<img src=x onerror \n=alert(1)>"],
  ["event attribute on a new line", '<body\nonload="x()">'],
  ["javascript: URL after a tab", '<a href="\tjavascript:alert(1)">go</a>'],
  ["javascript: URL broken by a tab, a newline and upper case", '<a href="java\tSc\nript:alert(1)">go</a>'],
  ["javascript: URL after a C0 control", '<a href="\u0001javascript:alert(1)">go</a>'],
  ["SMIL animate values", '<svg><a><animate attributeName="href" values="https://x;javascript:alert(1)"/><text>go</text></a></svg>'],
  ["SMIL set to", '<svg><a><set attributeName="href" to="javascript:alert(1)"/><text>go</text></a></svg>'],
  ["srcdoc with a script", '<iframe srcdoc="<script>alert(1)</script>"></iframe>'],
  ["srcdoc with plain HTML", '<iframe srcdoc="<p>hello</p>"></iframe>'],
  ["empty srcdoc", '<iframe srcdoc=""></iframe>'],
  ["upper-case srcdoc on another element", '<b SRCDOC="x">x</b>'],
  ["accepted false positive: an attribute named one", '<p one="1">x</p>'],
  ["accepted false positive: javascript: in text", "<p>Never paste javascript: URLs</p>"],
  ["accepted false positive: javascript: in a non-URL attribute", '<p title="see javascript:">x</p>'],
  ["accepted false positive: <script in text", '<p title="<script">x</p>'],
];

const NOT_EXECUTABLE: [string, unknown][] = [
  ["empty", ""],
  ["not a string", 42],
  ["plain markup", '<h1 class="t">Title</h1><p id="p1">hello <b>world</b></p>'],
  ["CSS only", "<style>p{color:red}@keyframes a{to{opacity:0}}</style>"],
  ["SVG with SMIL motion", '<svg viewBox="0 0 10 10"><circle r="4"><animate attributeName="r" values="1;4;1" dur="2s" repeatCount="indefinite"/></circle></svg>'],
  ["link to a web page", '<a href="https://example.com/">site</a>'],
  ["on in the middle of an attribute name", '<p data-on="1" aria-controls="x">x</p>'],
  ["a word starting with on, not followed by an equals sign", "<p>the only one</p>"],
  ["on followed by a non-letter", '<p title="x on = 1">on</p>'],
  ["accepted miss: javascript: behind a character reference", '<a href="&#106;avascript:alert(1)">go</a>'],
];

function capped(unit: string, prefix = ""): string {
  return (prefix + unit.repeat(Math.ceil(CAP / unit.length))).slice(0, CAP);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("hasExecutableContent", () => {
  it.each(EXECUTABLE)("true: %s", (_name, html) => {
    expect(hasExecutableContent(html)).toBe(true);
  });

  it.each(NOT_EXECUTABLE)("false: %s", (_name, html) => {
    expect(hasExecutableContent(html as string)).toBe(false);
  });

  it("never parses the source", () => {
    vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(() => {
      throw new Error("parsed");
    });
    for (const [, html] of EXECUTABLE) expect(hasExecutableContent(html)).toBe(true);
    for (const [, html] of NOT_EXECUTABLE) expect(hasExecutableContent(html as string)).toBe(false);
  });

  const attributes = Array.from({ length: 256 }, (_, i) => `a${i}`).join(" ");
  it.each([
    ["the attribute clone pattern", capped("<p>x", `<p><b ${attributes}>`)],
    ["on after spaces, repeated", capped(" on")],
    ["one long attribute-like name without an equals sign", capped("a", " on")],
    ["spaces", capped(" ")],
    ["javascript without the colon, repeated", capped("javascript")],
    ["<scrip, repeated", capped("<scrip")],
  ])("scans %s at the size cap within 500 ms", (_name, html) => {
    expect(html.length).toBe(CAP);
    const started = performance.now();
    hasExecutableContent(html);
    expect(performance.now() - started).toBeLessThan(500);
  });

  // Not at the cap: a pattern that backtracks over repeated `on` + letters doubles its time with every repeat, so the
  // cap would hang the runner instead of failing; 28 repeats already take such a pattern over a second in V8.
  it("scans a separator then ona repeated 28 times within 500 ms", () => {
    const html = " " + "ona".repeat(28);
    const started = performance.now();
    expect(hasExecutableContent(html)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

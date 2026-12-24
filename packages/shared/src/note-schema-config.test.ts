import { describe, expect, it, vi } from "vitest";
import {
  FRAME_LANGUAGE,
  SUPPORTED_LANGUAGES,
  createHeadlessNoteSchema,
  frameBlockConfig,
  normalizeCodeBlockLanguage,
  resolveCodeBlockLanguage,
} from "./note-schema-config.js";

describe("resolveCodeBlockLanguage (#590)", () => {
  it("resolves every canonical language id and alias regardless of case or surrounding whitespace", () => {
    for (const [id, spec] of Object.entries(SUPPORTED_LANGUAGES)) {
      expect(resolveCodeBlockLanguage(id)).toBe(id);
      expect(resolveCodeBlockLanguage(id.toUpperCase())).toBe(id);
      expect(resolveCodeBlockLanguage(`  ${id[0]!.toUpperCase()}${id.slice(1)}  `)).toBe(id);
      for (const alias of spec.aliases ?? []) {
        expect(resolveCodeBlockLanguage(alias)).toBe(id);
        expect(resolveCodeBlockLanguage(alias.toUpperCase())).toBe(id);
      }
    }
  });

  it("handles common mixed-case names and aliases", () => {
    expect(resolveCodeBlockLanguage("Python")).toBe("python");
    expect(resolveCodeBlockLanguage("PY")).toBe("python");
    expect(resolveCodeBlockLanguage("LaTeX")).toBe("latex");
    expect(resolveCodeBlockLanguage("TypeScript")).toBe("typescript");
    expect(resolveCodeBlockLanguage("TS")).toBe("typescript");
    expect(resolveCodeBlockLanguage("JavaScript")).toBe("javascript");
    expect(resolveCodeBlockLanguage("JS")).toBe("javascript");
    expect(resolveCodeBlockLanguage("C++")).toBe("cpp");
    expect(resolveCodeBlockLanguage("C#")).toBe("csharp");
    expect(resolveCodeBlockLanguage("Dockerfile")).toBe("docker");
    expect(resolveCodeBlockLanguage("Shell")).toBe("bash");
    expect(resolveCodeBlockLanguage("ZSH")).toBe("bash");
    expect(resolveCodeBlockLanguage("Plaintext")).toBe("text");
    expect(resolveCodeBlockLanguage("TXT")).toBe("text");
  });

  it("returns undefined for empty, mermaid, tex, and unknown languages", () => {
    expect(resolveCodeBlockLanguage("")).toBeUndefined();
    expect(resolveCodeBlockLanguage("   ")).toBeUndefined();
    expect(resolveCodeBlockLanguage(null)).toBeUndefined();
    expect(resolveCodeBlockLanguage(undefined)).toBeUndefined();
    expect(resolveCodeBlockLanguage("mermaid")).toBeUndefined();
    expect(resolveCodeBlockLanguage("Mermaid")).toBeUndefined();
    expect(resolveCodeBlockLanguage("tex")).toBeUndefined();
    expect(resolveCodeBlockLanguage("TeX")).toBeUndefined();
    expect(resolveCodeBlockLanguage("notalang")).toBeUndefined();
    expect(resolveCodeBlockLanguage("Ruby")).toBeUndefined();
  });
});

describe("normalizeCodeBlockLanguage (#590)", () => {
  it("normalizes supported languages and aliases to their canonical lowercase id", () => {
    expect(normalizeCodeBlockLanguage("Python")).toBe("python");
    expect(normalizeCodeBlockLanguage("PY")).toBe("python");
    expect(normalizeCodeBlockLanguage("LaTeX")).toBe("latex");
    expect(normalizeCodeBlockLanguage("TS")).toBe("typescript");
    expect(normalizeCodeBlockLanguage("C++")).toBe("cpp");
    expect(normalizeCodeBlockLanguage("C#")).toBe("csharp");
    expect(normalizeCodeBlockLanguage("Dockerfile")).toBe("docker");
    expect(normalizeCodeBlockLanguage("Plaintext")).toBe("text");
  });

  it("normalizes mermaid regardless of case so diagram conversions match uniformly", () => {
    expect(normalizeCodeBlockLanguage("mermaid")).toBe("mermaid");
    expect(normalizeCodeBlockLanguage("Mermaid")).toBe("mermaid");
    expect(normalizeCodeBlockLanguage("MERMAID")).toBe("mermaid");
    expect(normalizeCodeBlockLanguage("  Mermaid  ")).toBe("mermaid");
  });

  it("normalizes math regardless of case, like mermaid, so a typed ```MATH fence becomes a formula; a prefix is not math", () => {
    expect(normalizeCodeBlockLanguage("math")).toBe("math");
    expect(normalizeCodeBlockLanguage("Math")).toBe("math");
    expect(normalizeCodeBlockLanguage("MATH")).toBe("math");
    expect(normalizeCodeBlockLanguage("  Math  ")).toBe("math");
    expect(normalizeCodeBlockLanguage("Mathx")).toBe("Mathx");
    expect(normalizeCodeBlockLanguage("math-foo")).toBe("math-foo");
  });

  it("normalizes FRAME to frame, but frame is not a code language", () => {
    expect(normalizeCodeBlockLanguage("frame")).toBe("frame");
    expect(normalizeCodeBlockLanguage("FRAME")).toBe("frame");
    expect(normalizeCodeBlockLanguage(" FRAME ")).toBe("frame");
    expect(normalizeCodeBlockLanguage("frames")).toBe("frames");
    expect(resolveCodeBlockLanguage("frame")).toBeUndefined();
  });

  it("returns undefined for empty/blank input and preserves unknown language names trimmed", () => {
    expect(normalizeCodeBlockLanguage("")).toBeUndefined();
    expect(normalizeCodeBlockLanguage("   ")).toBeUndefined();
    expect(normalizeCodeBlockLanguage(null)).toBeUndefined();
    expect(normalizeCodeBlockLanguage(undefined)).toBeUndefined();
    expect(normalizeCodeBlockLanguage("notalang")).toBe("notalang");
    expect(normalizeCodeBlockLanguage("  Ruby  ")).toBe("Ruby");
    expect(normalizeCodeBlockLanguage("TeX")).toBe("TeX");
  });
});

describe("headless frame block export", () => {
  type FakeEl = { tag: string; className: string; attrs: Record<string, string>; textContent: string; kids: FakeEl[]; append(...k: FakeEl[]): void; appendChild(k: FakeEl): void; setAttribute(k: string, v: string): void };
  const fakeDocument = {
    createElement(tag: string): FakeEl {
      return {
        tag, className: "", attrs: {}, textContent: "", kids: [],
        append(...k) { this.kids.push(...k); },
        appendChild(k) { this.kids.push(k); },
        setAttribute(k, v) { this.attrs[k] = v; },
      };
    },
  };
  const exportFrame = (html: unknown, props: Record<string, unknown> = {}): FakeEl => {
    const spec = createHeadlessNoteSchema("http://localhost/").blockSpecs.frame as unknown as {
      implementation: { toExternalHTML: (block: unknown, editor: unknown) => { dom: FakeEl } };
    };
    vi.stubGlobal("document", fakeDocument);
    try {
      // BlockNote wraps the spec's output in div.bn-block-content.
      return spec.implementation.toExternalHTML({ type: "frame", props: { html, height: 320, ...props } }, undefined).dom.kids[0]!;
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it("exports a pre > code.language-frame holding the source as text, whatever its size", () => {
    const big = "<p>x</p>".repeat(30_000);
    const pre = exportFrame(big);
    expect(pre.tag).toBe("pre");
    const code = pre.kids[0]!;
    expect(code.tag).toBe("code");
    expect(code.className).toBe("language-frame");
    expect(code.attrs["data-language"]).toBe("frame");
    expect(code.textContent).toBe(big);
    expect(code.kids).toEqual([]);
  });

  it("exports a non-string html as an empty source", () => {
    expect(exportFrame(42).kids[0]!.textContent).toBe("");
    expect(exportFrame({ a: 1 }).kids[0]!.textContent).toBe("");
  });

  it("the block config has the html and height props with their defaults", () => {
    expect(frameBlockConfig).toEqual({ type: "frame", content: "none", propSchema: { html: { default: "" }, height: { default: 320 } } });
    expect(FRAME_LANGUAGE).toBe("frame");
  });
});

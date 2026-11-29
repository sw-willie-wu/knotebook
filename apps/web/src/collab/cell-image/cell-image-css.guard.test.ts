import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Source guard for the table-cell image section of `index.css`. BlockNote's CSS loads later and neither is layered, so a rule not anchored on
 * `.bn-editor` loses at equal specificity and jsdom stays green. Whether the rules reach the build output is checked by grepping `dist/assets/*.css`.
 */

const css = readFileSync(`${process.cwd()}/src/index.css`, "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");

function rules(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(css); m; m = re.exec(css)) out.push([m[1].trim(), m[2]]);
  return out;
}

/** Contents of the last rule whose selector list is verbatim `selector`. */
const block = (selector: string): string | undefined => rules().filter(([s]) => s === selector).at(-1)?.[1];

function declarations(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of body.split(";")) {
    const i = decl.indexOf(":");
    if (i > 0) out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
  }
  return out;
}

describe("index.css table-cell image section", () => {
  it("CG1 every rule mentioning kb-cell-image is anchored on .bn-editor, and read-only hides the placeholder", () => {
    const selectors = rules()
      .map(([s]) => s)
      .filter((s) => s.includes("kb-cell-image"))
      .flatMap((s) => s.split(",").map((part) => part.trim()));
    expect(selectors.length).toBeGreaterThan(0);
    for (const part of selectors) expect(part, part).toMatch(/^\.bn-editor[\s[]/);
    const readOnly = block('.bn-editor[contenteditable="false"] .kb-cell-image[data-kb-pending]');
    expect(readOnly).toBeDefined();
    expect(declarations(readOnly!).display).toBe("none");
    const handle = block('.bn-editor[contenteditable="false"] .kb-cell-image [data-kb-cell-image-part="handle"]');
    expect(handle).toBeDefined();
    expect(declarations(handle!).display).toBe("none");
  });

  it("CG2 the img inside a cell image overrides the preflight max-width with none, and a selected cell image gets the block selection frame", () => {
    const img = block(".bn-editor .kb-cell-image img");
    expect(img).toBeDefined();
    expect(declarations(img!)["max-width"]).toBe("none");
    expect(declarations(block(".bn-editor .kb-cell-image") ?? "")["max-width"]).toBe("none");
    expect(declarations(block(".bn-editor .ProseMirror-selectednode.kb-cell-image") ?? "").outline).toBe("2px solid var(--kb-node-frame, transparent)");
  });
});

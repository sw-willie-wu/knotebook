import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// jsdom does no cascade for native controls, so this pins the source rule.
describe("native radios in the dark theme (#628)", () => {
  const css = readFileSync(`${process.cwd()}/src/index.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

  it("sets color-scheme: dark on radios under .dark", () => {
    expect(css).toMatch(/\.dark input\[type="radio"\]\s*\{[^}]*color-scheme:\s*dark;/);
  });

  it("does not set color-scheme on :root or html (it would change every native control)", () => {
    expect(css).not.toMatch(/(^|\})\s*(:root|html)\s*\{[^}]*color-scheme/);
  });
});

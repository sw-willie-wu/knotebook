import { describe, expect, it } from "vitest";
import { suggestTitle } from "./suggest-title";

const NOTE = "22222222-2222-4222-8222-222222222222";

describe("suggestTitle", () => {
  it.each([
    ["the first heading, also after text", "Words first.\n\n## The **plan** for `v2`\n\n# Later", "The plan for v2"],
    ["the first line without a heading", "\n\nTwo things are open:\n- one\n- two", "Two things are open:"],
    ["the first line of a paragraph", "One\ntwo", "One"],
    ["a list", "- **Tests**: Bob\n- more", "Tests: Bob"],
    ["a quote", "> said so", "said so"],
    ["a table", "| Name | Date |\n|---|---|\n| a | b |", "Name"],
    ["code", "```js\n\nconst a = 1;\n```", "const a = 1;"],
    ["a rule before the text", "---\n\nAfter", "After"],
    ["an empty heading", "#\n\nText", "Text"],
    ["a link shows its text", `See [the plan](/notes/${NOTE}) now`, "See the plan now"],
    ["nothing", "  \n ", ""],
  ])("%s", (_name, text, title) => {
    expect(suggestTitle(text, "https://notes.example")).toBe(title);
  });

  it("is at most 60 characters and never half of one", () => {
    expect(suggestTitle("字".repeat(80))).toBe("字".repeat(60));
    expect(suggestTitle("😀".repeat(80))).toBe("😀".repeat(60));
  });
});

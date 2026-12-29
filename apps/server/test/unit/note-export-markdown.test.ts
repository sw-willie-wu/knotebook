import { describe, expect, it } from "vitest";
import { encodeAssetSegment, extractNoteUploadIds, formatExportMarkdown, rewriteMarkdownUploads } from "../../src/notes/export/markdown.js";

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

describe("formatExportMarkdown", () => {
  it("prepends title heading and ensures a single trailing newline", () => {
    expect(formatExportMarkdown("My Note", "Hello\r\nWorld\n\n")).toBe("# My Note\n\nHello\nWorld\n");
    expect(formatExportMarkdown("Empty", "   \n")).toBe("# Empty\n");
    expect(formatExportMarkdown("  \n  ", "Body")).toBe("# Untitled\n\nBody\n");
  });
});

describe("extractNoteUploadIds", () => {
  it("collects deduplicated upload UUIDs from Markdown and HTML media tags in order, ignoring external URLs", () => {
    const md = [
      `![a](/api/uploads/${ID1.toUpperCase()})`,
      `![ext](https://example.com/api/uploads/${OTHER})`,
      `![extSame](https://example.com/api/uploads/${ID1})`,
      `<img src="/api/uploads/${ID2}" width="320">`,
      `<embed src="/api/uploads/${ID1}" data-name="doc.pdf">`,
      `[link](/api/uploads/${ID2})`,
    ].join("\n");
    expect(extractNoteUploadIds(md)).toEqual([ID1, ID2]);
  });
});

describe("rewriteMarkdownUploads", () => {
  it("rewrites this note's uploads to ./assets/ with deduplicated safe names and leaves unknown uploads untouched", () => {
    const md = [
      `![first](/api/uploads/${ID1})`,
      `<img src="/api/uploads/${ID2}" width="200">`,
      `![other](/api/uploads/${OTHER})`,
    ].join("\n");

    const { markdown, assets } = rewriteMarkdownUploads(md, [
      { id: ID1, mime: "image/png", fileName: "chart.png" },
      { id: ID2, mime: "image/png", fileName: "Chart.PNG" },
    ]);

    expect(assets).toEqual([
      { uploadId: ID1, assetName: "chart.png" },
      { uploadId: ID2, assetName: "Chart (2).PNG" },
    ]);
    expect(markdown).toContain(`![first](./assets/${encodeAssetSegment("chart.png")})`);
    expect(markdown).toContain(`<img src="./assets/${encodeAssetSegment("Chart (2).PNG")}" width="200">`);
    expect(markdown).toContain(`![other](/api/uploads/${OTHER})`);
    expect(encodeAssetSegment("Chart (2).PNG")).toBe("Chart%20%282%29.PNG");
  });

  it("sanitizes path traversal and Windows-illegal characters in stored filenames", () => {
    const md = `[file](/api/uploads/${ID1})`;
    const { assets } = rewriteMarkdownUploads(md, [
      { id: ID1, mime: "application/pdf", fileName: "../con:bad?.pdf" },
    ]);
    expect(assets).toHaveLength(1);
    expect(assets[0]!.assetName).not.toMatch(/[/:*?<>\\]/);
    expect(assets[0]!.assetName.endsWith(".pdf")).toBe(true);
  });

  it("leaves upload URLs inside fenced code blocks and inline code spans as literal text", () => {
    const md = [
      "```md",
      `![in fence](/api/uploads/${ID1})`,
      "```",
      "~~~",
      `<img src="/api/uploads/${ID2}">`,
      "~~~",
      `Use \`![x](/api/uploads/${ID1})\` or \`\` /api/uploads/${ID2} \`\` in docs.`,
      `![real](/api/uploads/${ID1})`,
    ].join("\n");
    expect(extractNoteUploadIds(md)).toEqual([ID1]);

    const { markdown, assets } = rewriteMarkdownUploads(md, [
      { id: ID1, mime: "image/png", fileName: "a.png" },
      { id: ID2, mime: "image/png", fileName: "b.png" },
    ]);
    expect(assets).toEqual([{ uploadId: ID1, assetName: "a.png" }]);
    expect(markdown).toContain(`![in fence](/api/uploads/${ID1})`);
    expect(markdown).toContain(`<img src="/api/uploads/${ID2}">`);
    expect(markdown).toContain(`\`![x](/api/uploads/${ID1})\``);
    expect(markdown).toContain(`\`\` /api/uploads/${ID2} \`\``);
    expect(markdown).toContain("![real](./assets/a.png)");
  });

  it("treats an unclosed fence as code to the end and an unmatched backtick as text", () => {
    expect(extractNoteUploadIds(`a \` b\n\n![x](/api/uploads/${ID1})\n\n\` c`)).toEqual([ID1]);
    expect(extractNoteUploadIds(`![x](/api/uploads/${ID1})\n\n\`\`\`\n![y](/api/uploads/${ID2})`)).toEqual([ID1]);
  });
});

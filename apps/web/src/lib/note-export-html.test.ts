import { describe, expect, it, vi } from "vitest";
import type { ExportDocumentIr } from "@knotebook/shared";
import { buildFrameSrcdoc, renderExportIrToHtml } from "./note-export-html";

const U1 = "11111111-1111-4111-8111-111111111111";

function sampleIr(frameScripts: ExportDocumentIr["frameScripts"] = "members"): ExportDocumentIr {
  return {
    schema_version: 1,
    title: "離線測試 <Note>",
    exportedAt: "2026-12-29T00:00:00.000Z",
    frameScripts,
    assets: [{ id: U1, mime: "image/png", fileName: "chart.png", size: 12 }],
    blocks: [
      {
        id: "h1",
        type: "heading",
        level: 2,
        content: [{ type: "text", text: "Summary", styles: { bold: true, textColor: "blue" } }],
      },
      {
        id: "cols",
        type: "columnList",
        columns: [
          {
            width: 1,
            blocks: [{ id: "img1", type: "image", url: `/api/uploads/${U1}`, assetId: U1, caption: "Diagram" }],
          },
          {
            width: 1,
            blocks: [
              { id: "c1", type: "codeBlock", language: "ts", code: "const n = 42;" },
              { id: "m1", type: "math", tex: "a^2 + b^2 = c^2" },
              { id: "d1", type: "mermaid", code: "graph TD; A-->B;" },
            ],
          },
        ],
      },
      {
        id: "f1",
        type: "frame",
        html: "<div id='x'>Hi</div><script>window.x = 1</script>",
        height: 240,
      },
    ],
  };
}

describe("note-export-html", () => {
  it("renders standalone HTML with inlined images, highlighted code, math, mermaid SVG, and sandboxed frame when frameScripts allows members", async () => {
    const highlightCode = vi.fn().mockResolvedValue([[{ content: "const", color: "var(--code-token-keyword)" }, { content: " n = 42;" }]]);
    const renderMath = vi.fn().mockResolvedValue({ ok: true, html: "<math><mi>a</mi></math>" });
    const renderMermaid = vi.fn().mockResolvedValue({ ok: true, svg: '<svg viewBox="0 0 10 10"></svg>' });
    const dataUris = new Map([[U1, "data:image/png;base64,AAAA"]]);

    const html = await renderExportIrToHtml(sampleIr("members"), {
      assetDataUris: dataUris,
      highlightCode,
      renderMath,
      renderMermaid,
    });

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<title>離線測試 &lt;Note&gt;</title>");
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('style="color:var(--code-token-keyword)"');
    expect(html).toContain("<math><mi>a</mi></math>");
    expect(html).toContain('<svg viewBox="0 0 10 10"></svg>');
    expect(html).toContain('class="kn-columns"');
    // Frame allows scripts when site policy allows members, never allow-same-origin, and includes CSP meta inside srcdoc.
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("window.x = 1");
  });

  it("enforces empty sandbox and strips scripts when frameScripts is off", async () => {
    const html = await renderExportIrToHtml(sampleIr("off"), {
      highlightCode: async () => null,
      renderMath: async () => ({ ok: false, message: "skip" }),
      renderMermaid: async () => ({ ok: false, message: "skip" }),
    });

    expect(html).toContain('sandbox=""');
    expect(html).not.toContain("allow-scripts");
    expect(html).not.toContain("allow-same-origin");
    expect(html).not.toContain("window.x = 1");
  });

  it("injects CSP meta into existing head tags in buildFrameSrcdoc", () => {
    const doc = buildFrameSrcdoc("<html><head><title>T</title></head><body><p>ok</p><script>bad()</script></body></html>", false);
    expect(doc).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(doc).not.toContain("bad()");
  });
});

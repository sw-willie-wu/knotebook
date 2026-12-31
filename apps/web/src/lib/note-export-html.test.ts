import { describe, expect, it, vi } from "vitest";
import { frameThemeStyle, type ExportDocumentIr } from "@knotebook/shared";
import { buildExportFrameSrcdoc } from "@/lib/sandbox-frame/export-frame";
import { renderExportIrToHtml } from "./note-export-html";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const FORBIDDEN_SANDBOX_TOKEN = "allow-" + "same-origin";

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
        id: "p1",
        type: "paragraph",
        content: [{ type: "text", text: "Line one\nLine two" }],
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
  it("renders standalone HTML with static frames by default, Run/Stop toggle when allowed, Shift+Enter breaks, and inlined images", async () => {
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
    expect(html).toContain('<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="frame-src \'none\'">');
    expect(html).toContain("<title>離線測試 &lt;Note&gt;</title>");
    expect(html).toContain("<p>Line one<br>Line two</p>");
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('style="color:var(--code-token-keyword)"');
    expect(html).toContain("<math><mi>a</mi></math>");
    expect(html).toContain('<svg viewBox="0 0 10 10"></svg>');
    expect(html).toContain('class="kn-columns"');
    // Every frame starts static until the reader clicks Run.
    expect(html).toContain('<iframe class="kn-frame" sandbox=""');
    expect(html).toContain('data-frame-toggle="run"');
    expect(html).not.toContain(FORBIDDEN_SANDBOX_TOKEN);
    expect(html).toContain("Content-Security-Policy");

    // Verify clicking Run replaces the iframe element with sandbox="allow-scripts", and Stop swaps back to sandbox="".
    const doc = new DOMParser().parseFromString(html, "text/html");
    const scriptText = doc.querySelector("script")?.textContent ?? "";
    expect(scriptText).toContain("replaceWith");
    const originalIframe = doc.querySelector("iframe.kn-frame");
    expect(originalIframe?.getAttribute("sandbox")).toBe("");
    const runBtn = doc.querySelector<HTMLButtonElement>("[data-frame-toggle]");
    expect(runBtn).not.toBeNull();

    // Execute toggle script against parsed document.
    const runToggle = new Function("document", scriptText);
    runToggle(doc);
    runBtn!.click();
    const runningIframe = doc.querySelector("iframe.kn-frame");
    expect(runningIframe).not.toBe(originalIframe);
    expect(runningIframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(runBtn!.getAttribute("data-frame-toggle")).toBe("stop");

    runBtn!.click();
    const stoppedIframe = doc.querySelector("iframe.kn-frame");
    expect(stoppedIframe).not.toBe(runningIframe);
    expect(stoppedIframe?.getAttribute("sandbox")).toBe("");
    expect(runBtn!.getAttribute("data-frame-toggle")).toBe("run");
  });

  it("omits Run button and toggle script when frameScripts is off", async () => {
    const html = await renderExportIrToHtml(sampleIr("off"), {
      assetDataUris: new Map([[U1, "data:image/png;base64,AAAA"]]),
      highlightCode: async () => null,
      renderMath: async () => ({ ok: false, message: "skip" }),
      renderMermaid: async () => ({ ok: false, message: "skip" }),
    });

    expect(html).toContain('<iframe class="kn-frame" sandbox=""');
    expect(html).not.toContain('data-frame-toggle="run"');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("allow-scripts");
    expect(html).not.toContain(FORBIDDEN_SANDBOX_TOKEN);
    expect(html).toContain("Scripts off");
  });

  it("omits Run button when frame has no executable content even if frameScripts allows members", async () => {
    const ir = sampleIr("members");
    ir.blocks = [{ id: "f1", type: "frame", html: "<div>Static SVG card</div>", height: 180 }];
    const html = await renderExportIrToHtml(ir, {
      highlightCode: async () => null,
      renderMath: async () => ({ ok: false, message: "skip" }),
      renderMermaid: async () => ({ ok: false, message: "skip" }),
    });
    expect(html).toContain('<iframe class="kn-frame" sandbox=""');
    expect(html).not.toContain("data-frame-toggle");
    expect(html).not.toContain("<script>");
  });

  it("shows named placeholders instead of broken /api/uploads/ URLs when images are not inlined", async () => {
    const ir: ExportDocumentIr = {
      schema_version: 1,
      title: "Omitted Images",
      exportedAt: "2026-12-29T00:00:00.000Z",
      frameScripts: "off",
      assets: [
        { id: U1, mime: "image/png", fileName: "huge-photo.png", size: 20 * 1024 * 1024 },
        { id: U2, mime: "image/jpeg", fileName: "inline-pic.jpg", size: 500_000 },
      ],
      blocks: [
        { id: "i1", type: "image", url: `/api/uploads/${U1}`, assetId: U1, caption: "Too big" },
        {
          id: "p1",
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            { type: "inlineImage", url: `/api/uploads/${U2}`, assetId: U2, alt: "inline" },
          ],
        },
        { id: "i3", type: "image", url: "https://example.com/ext.png", caption: "External" },
      ],
    };

    const html = await renderExportIrToHtml(ir, {
      assetDataUris: new Map(),
      highlightCode: async () => null,
      renderMath: async () => ({ ok: false, message: "skip" }),
      renderMermaid: async () => ({ ok: false, message: "skip" }),
    });

    expect(html).not.toContain("/api/uploads/");
    expect(html).toContain("huge-photo.png");
    expect(html).toContain("Image not included in exported file");
    expect(html).toContain("inline-pic.jpg");
    expect(html).toContain("image not included");
    expect(html).toContain('src="https://example.com/ext.png"');
  });

  it("always prepends doctype, charset and CSP meta before source in buildExportFrameSrcdoc", () => {
    const bypassed = buildExportFrameSrcdoc('<!-- <head> --><img src="http://example.com/track.png">', false);
    expect(bypassed.startsWith('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(bypassed.indexOf("Content-Security-Policy")).toBeLessThan(bypassed.indexOf("<!-- <head> -->"));

    const fullDoc = buildExportFrameSrcdoc("<!DOCTYPE html><html><head><title>T</title></head><body><p>ok</p></body></html>", true);
    expect(fullDoc.startsWith('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(fullDoc).toContain("script-src 'unsafe-inline'");
  });

  it("puts the theme style between the CSP meta and the source, unless the source has a color-scheme meta", () => {
    for (const allowScripts of [false, true]) {
      expect(buildExportFrameSrcdoc("<p>x</p>", allowScripts).endsWith(`form-action 'none'">${frameThemeStyle("")}<p>x</p>`)).toBe(true);
      const own = '<meta name="color-scheme" content="light"><p>x</p>';
      expect(buildExportFrameSrcdoc(own, allowScripts).endsWith(`form-action 'none'">${own}`)).toBe(true);
    }
  });
});

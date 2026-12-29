import { describe, expect, it } from "vitest";
import { bindExportIrAssets, blocksToExportIr, collectExportIrUploadIds, extractNoteUploadIdFromUrl } from "./export-ir.js";

const BASE = "https://knotebook.invalid";
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";

describe("export-ir", () => {
  it("converts headings (without knowledge props), inline styles, links, wikilinks, tables, columns, media, and custom blocks", () => {
    const blocks = [
      {
        id: "h1",
        type: "heading",
        props: {
          level: 2,
          isToggleable: true,
          knowledgeId: "k_abc",
          knowledgeWhen: "secret internal note",
          knowledgeStatus: "verified",
        },
        content: [
          { type: "text", text: "Overview ", styles: { bold: true, textColor: "blue" } },
          {
            type: "wikilink",
            props: { targetNoteId: U1.toUpperCase(), snapshotTitle: "Old Title", label: "", anchorBlockId: "sec1" },
          },
        ],
        children: [],
      },
      {
        id: "p1",
        type: "paragraph",
        props: { textAlignment: "center" },
        content: [
          { type: "link", href: "https://example.com", content: [{ type: "text", text: "Safe" }] },
          { type: "link", href: "javascript:alert(1)", content: [{ type: "text", text: "Unsafe" }] },
        ],
        children: [],
      },
      {
        id: "t1",
        type: "table",
        props: {},
        content: {
          type: "tableContent",
          headerRows: 1,
          columnWidths: [120, null],
          rows: [
            {
              cells: [
                { type: "tableCell", content: [{ type: "text", text: "Col A" }], props: { colspan: 2, backgroundColor: "#ffeecc" } },
                {
                  type: "tableCell",
                  content: [
                    { type: "inlineImage", props: { url: `/api/uploads/${U2}`, name: "cell.png", width: 80 } },
                    { type: "inlineImage", props: { url: "", uploadKey: "pending-1" } },
                  ],
                  props: {},
                },
              ],
            },
          ],
        },
        children: [],
      },
      {
        id: "cols",
        type: "columnList",
        props: {},
        children: [
          {
            id: "c1",
            type: "column",
            props: { width: 1.5 },
            children: [{ id: "img1", type: "image", props: { url: `/api/uploads/${U1}`, name: "pic.png", caption: "Cap", previewWidth: 400 }, children: [] }],
          },
          {
            id: "c2",
            type: "column",
            props: { width: 1 },
            children: [
              { id: "code1", type: "codeBlock", props: { language: "ts" }, content: [{ type: "text", text: "const x = 1;" }], children: [] },
              { id: "math1", type: "math", props: { tex: "E = mc^2" }, children: [] },
              { id: "merm1", type: "mermaid", props: { code: "graph TD; A-->B;" }, children: [] },
              { id: "frm1", type: "frame", props: { html: "<p>Hi</p>", height: 50 }, children: [] },
            ],
          },
        ],
      },
      {
        id: "ext",
        type: "image",
        props: { url: `https://evil.example/api/uploads/${U3}`, name: "ext.png" },
        children: [],
      },
    ];

    const ir = blocksToExportIr(blocks, { baseUrl: BASE, titles: new Map([[U1, "Live Title"]]) });
    expect(ir).toHaveLength(5);

    // Heading drops knowledge props and resolves live wikilink title
    expect(ir[0]).toEqual({
      id: "h1",
      type: "heading",
      level: 2,
      isToggleable: true,
      content: [
        { type: "text", text: "Overview ", styles: { bold: true, textColor: "blue" } },
        { type: "wikilink", targetNoteId: U1.toUpperCase(), text: "Live Title", anchorBlockId: "sec1" },
      ],
    });
    expect(JSON.stringify(ir[0])).not.toContain("secret internal note");

    // Unsafe javascript: link unwrapped to plain text
    expect(ir[1]).toEqual({
      id: "p1",
      type: "paragraph",
      textAlignment: "center",
      content: [
        { type: "link", href: "https://example.com", content: [{ type: "text", text: "Safe" }] },
        { type: "text", text: "Unsafe" },
      ],
    });

    // Table drops pending inlineImage placeholder and keeps valid inlineImage
    expect(ir[2]).toMatchObject({
      type: "table",
      headerRows: 1,
      columnWidths: [120, null],
      rows: [
        [
          { content: [{ type: "text", text: "Col A" }], colspan: 2, backgroundColor: "#ffeecc" },
          { content: [{ type: "inlineImage", url: `/api/uploads/${U2}`, alt: "cell.png", width: 80 }] },
        ],
      ],
    });

    // Frame height clamped to FRAME_HEIGHT_MIN (80)
    const cols = ir[3];
    expect(cols?.type).toBe("columnList");
    if (cols?.type === "columnList") {
      expect(cols.columns[1]?.blocks[3]).toEqual({ id: "frm1", type: "frame", html: "<p>Hi</p>", height: 80 });
    }

    // Collect only relative /api/uploads/<uuid>, never external URLs
    const uploadIds = collectExportIrUploadIds(ir);
    expect(uploadIds.sort()).toEqual([U1, U2]);

    // Bind only owned IDs (U1 owned, U2 not owned)
    bindExportIrAssets(ir, new Set([U1]));
    if (cols?.type === "columnList") {
      const img = cols.columns[0]?.blocks[0];
      expect(img?.type === "image" && img.assetId).toBe(U1);
    }
    if (ir[2]?.type === "table") {
      const cellInline = ir[2].rows[0]?.[1]?.content[0];
      expect(cellInline?.type === "inlineImage" && cellInline.assetId).toBeUndefined();
    }
  });

  it("extracts upload IDs only from relative /api/uploads/<uuid> paths", () => {
    expect(extractNoteUploadIdFromUrl(`/api/uploads/${U1}`)).toBe(U1);
    expect(extractNoteUploadIdFromUrl(`/api/uploads/${U1.toUpperCase()}?download=1`)).toBe(U1);
    expect(extractNoteUploadIdFromUrl(`https://example.com/api/uploads/${U1}`)).toBeNull();
    expect(extractNoteUploadIdFromUrl("/api/uploads/not-a-uuid")).toBeNull();
  });
});

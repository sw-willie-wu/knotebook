import { BlockNoteEditor } from "@blocknote/core";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";
import { EditorSession } from "../../src/notes/editing/session.js";
import { blocksToNoteMarkdown, createHeadlessNoteSchema } from "@knotebook/shared";

const rt = new EditingRuntime({ baseUrl: "http://localhost/" }); rt.installGlobals();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple
type Any = any;
const URL1 = "/api/uploads/00000000-0000-4000-8000-000000000021";

const bold = { bold: true };
const tableOf = (cell: Any[]): Any[] => [
  {
    type: "table",
    content: { type: "tableContent", headerRows: 1, rows: [{ cells: ["h1", "h2"] }, { cells: [{ type: "tableCell", content: cell }, "c"] }] },
  },
];
const image = { type: "inlineImage", props: { url: URL1, name: "", width: 200 } };

const readWithSession = async (blocks: Any[]): Promise<string> => {
  const doc = new Y.Doc();
  const s = await EditorSession.open(rt, doc);
  try {
    s.editor.replaceBlocks(s.editor.document, blocks);
    return blocksToNoteMarkdown(s.editor, s.editor.document);
  } finally {
    s.close();
  }
};

describe("reading a table-cell image", () => {
  it("CR1 bold around an image never wraps the img tag or its placeholder", async () => {
    const md = await readWithSession(
      tableOf([
        { type: "text", text: "a", styles: bold },
        { ...image, styles: bold },
        { type: "text", text: "b", styles: bold },
      ])
    );
    expect(md).toContain(`<img src="${URL1}" width="200">`);
    expect(md).not.toMatch(/<(strong|b)>/);
    expect(md).not.toContain("⸀");
    expect(md).toContain(`**a**<img src="${URL1}" width="200">**b**`);
  });

  it("CR2 the server editor and a standalone headless editor read the same markdown", async () => {
    const blocks = tableOf([{ type: "text", text: "a", styles: {} }, { ...image, props: { ...image.props, name: "p|q\nr<s>" } }, { type: "text", text: "b", styles: {} }]);
    const fromServer = await readWithSession(blocks);
    const standalone = BlockNoteEditor.create({ schema: createHeadlessNoteSchema("http://localhost/"), initialContent: blocks });
    const fromShared = blocksToNoteMarkdown(standalone, standalone.document);
    expect(fromShared).toBe(fromServer);
    expect(fromServer).toContain('alt="p&#124;q&#10;r<s>"');
  });
});

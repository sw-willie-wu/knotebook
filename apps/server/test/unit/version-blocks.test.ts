import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { YDOC_FRAGMENT, topLevelBlocks } from "@knotebook/shared";
import { blocksFromSnapshot } from "../../src/notes/editing/apply-version.js";
import { editOnFork } from "../../src/notes/editing/doc-jobs.js";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";
import { EditorSession, forkFrom } from "../../src/notes/editing/session.js";

const BASE = "http://localhost/";
const OTHER = "11111111-1111-4111-8111-111111111111";

describe("blocksFromSnapshot (no mount, no lease, one synchronous section)", () => {
  it("still readable right after the runtime rebuilt its globals; the wikilink's targetNoteId is kept; block ids equal the snapshot's; no mount, no lease held", async () => {
    const rt = new EditingRuntime({ baseUrl: BASE, rebuildEvery: 1 }); // the first mount schedules a rebuild, and release swaps the globals
    rt.installGlobals();
    const src = new Y.Doc();
    const s = await EditorSession.open(rt, src);
    try {
      s.editor.replaceBlocks(s.editor.document, [
        { type: "heading", props: { level: 1 }, content: "標題" },
        { type: "paragraph", content: [{ type: "wikilink", props: { targetNoteId: OTHER, snapshotTitle: "Other" } }, { type: "text", text: " tail", styles: {} }] },
      ] as never);
    } finally {
      s.close();
    }
    expect(rt.rebuilds).toBe(1);
    const mountsBefore = rt.mounts;
    const blocks = blocksFromSnapshot(BASE, Y.encodeStateAsUpdate(src));
    expect(blocks.map(b => b.type)).toEqual(["heading", "paragraph"]);
    expect(JSON.stringify(blocks[1])).toContain(OTHER);
    expect(blocks.map(b => b.id)).toEqual(topLevelBlocks(src.getXmlFragment(YDOC_FRAGMENT)).map(c => c.getAttribute("id")));
    expect(rt.mounts).toBe(mountsBefore);
    expect(rt.inFlight).toBe(0);
  });

  it("VD2 applying a version with a table-cell image and an upload placeholder (snapshot blocks written by replace_all) keeps url, width, name and uploadKey", async () => {
    const rt = new EditingRuntime({ baseUrl: BASE });
    rt.installGlobals();
    const UP = "/api/uploads/00000000-0000-4000-8000-0000000000b1";
    const KEY = "0123456789abcdef0123456789abcdef";
    const build = async (blocks: unknown[]) => {
      const doc = new Y.Doc();
      const s = await EditorSession.open(rt, doc);
      try {
        s.editor.replaceBlocks(s.editor.document, blocks as never);
      } finally {
        s.close();
      }
      return doc;
    };
    const cellImagesOf = async (doc: Y.Doc) => {
      const s = await EditorSession.open(rt, doc);
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote table content is untyped here
        const nodes = s.editor.document.filter(b => b.type === "table").flatMap((t: any) => t.content.rows.flatMap((r: any) => r.cells.flatMap((c: any) => c.content)));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
        return nodes.filter((n: any) => n.type === "inlineImage").map((n: any) => n.props);
      } finally {
        s.close();
      }
    };
    const version = await build([
      {
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: [{ type: "tableCell", content: [{ type: "inlineImage", props: { url: UP, name: "a|b", width: 240 } }, { type: "inlineImage", props: { url: "", name: "", width: 160, uploadKey: KEY } }] }, "x"] }],
        },
      },
    ]);
    const blocks = blocksFromSnapshot(BASE, Y.encodeStateAsUpdate(version));
    const current = await build([{ type: "paragraph", content: "now" }]);
    const { fork, sv } = forkFrom(current);
    const r = await editOnFork(rt, fork, sv, { op: "replace_all", isEmptyDoc: false, section: undefined }, blocks as never);
    expect(r.afterIds).toHaveLength(1);
    const applied = new Y.Doc();
    Y.applyUpdate(applied, Y.encodeStateAsUpdate(current));
    Y.applyUpdate(applied, r.diff);
    expect(await cellImagesOf(applied)).toEqual([
      { url: UP, name: "a|b", width: 240, uploadKey: "" },
      { url: "", name: "", width: 160, uploadKey: KEY },
    ]);
  });

  it("truly empty snapshot -> [] (left to replace_all to keep one empty paragraph)", () => {
    expect(blocksFromSnapshot(BASE, Y.encodeStateAsUpdate(new Y.Doc()))).toEqual([]);
  });

  it("timing (server side; reported, no upper bound asserted): converting a snapshot of 2000 blocks to blocks", () => {
    const doc = new Y.Doc();
    const g = new Y.XmlElement("blockGroup");
    doc.getXmlFragment(YDOC_FRAGMENT).insert(0, [g]);
    const texts: Y.XmlText[] = [];
    g.insert(0, Array.from({ length: 2000 }, (_, i) => {
      const c = new Y.XmlElement("blockContainer");
      c.setAttribute("id", `b${i}`);
      const p = new Y.XmlElement("paragraph");
      const t = new Y.XmlText();
      p.insert(0, [t]);
      c.insert(0, [p]);
      texts.push(t);
      return c;
    }));
    texts.forEach((t, i) => t.insert(0, `第 ${i} 段的一些文字內容`));
    const t0 = performance.now();
    const blocks = blocksFromSnapshot(BASE, Y.encodeStateAsUpdate(doc));
    const ms = Math.round(performance.now() - t0);
    console.log(`MEASURE blocksFromSnapshot 2000 blocks: ${ms} ms`);
    expect(blocks).toHaveLength(2000);
  });
});

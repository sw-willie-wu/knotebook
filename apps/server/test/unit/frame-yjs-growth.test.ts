import { FRAME_HTML_MAX_BYTES } from "@knotebook/shared";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";
import { EditorSession } from "../../src/notes/editing/session.js";

const rt = new EditingRuntime({ baseUrl: "http://localhost/" });
rt.installGlobals();

describe("frame source size in the document", () => {
  it("ten commits of a 128 KiB frame grow a gc'd state by about one source", async () => {
    const doc = new Y.Doc({ gc: true });
    const s = await EditorSession.open(rt, doc);
    try {
      const source = (n: number) => String(n).padStart(2, "0") + "x".repeat(FRAME_HTML_MAX_BYTES - 2);
      s.editor.replaceBlocks(s.editor.document, [{ type: "frame", props: { html: "" } }]);
      const id = s.editor.document.find(b => b.type === "frame")!.id;
      // The editor's undo history keeps replaced values alive in the live doc; a fresh gc'd copy is what a stored state looks like.
      const gcd = () => {
        const copy = new Y.Doc({ gc: true });
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
        return Y.encodeStateAsUpdate(copy).byteLength;
      };
      const base = gcd();
      for (let n = 1; n <= 10; n++) s.editor.updateBlock(id, { type: "frame", props: { html: source(n) } });
      const growth = gcd() - base;
      expect(growth).toBeGreaterThan(FRAME_HTML_MAX_BYTES * 0.9);
      expect(growth).toBeLessThan(FRAME_HTML_MAX_BYTES * 1.1);
    } finally {
      s.close();
    }
  });
});

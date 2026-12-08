import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import * as Y from "yjs";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import { buildCollabTestApp } from "./helpers.js";

const PASSWORD = "correct-horse-battery";
const SECRET = "note text that must not reach a log";

describe("collab onStoreDocument failure", () => {
  it("still rejects, but neither the logged fields nor the thrown error carry the written Y state", async () => {
    const ctx = await buildCollabTestApp();
    try {
      const owner = await ctx.createUser({ email: "store-fail@example.com", password: PASSWORD });
      const note = await ctx.createNote(owner.id);
      // A non-FK database failure on the state write.
      await ctx.db.execute(sql`alter table note_states add constraint note_states_always_fail check (false) not valid`);
      const doc = new Y.Doc();
      const group = new Y.XmlElement("blockGroup");
      doc.getXmlFragment(YDOC_FRAGMENT).insert(0, [group]);
      const text = new Y.XmlText();
      group.insert(0, [text]);
      text.insert(0, SECRET);
      const hook = ctx.collab.hocuspocus.configuration.onStoreDocument!;
      let thrown: unknown;
      try {
        await hook({ documentName: note.id, document: doc, lastContext: undefined } as never);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      const e = thrown as Error;
      expect(e.cause).toBeUndefined();
      expect(e.message).not.toContain(SECRET);
      const lines = ctx.collabLogs.filter(l => l.level === "error" && l.msg === "collab 落盤失敗");
      expect(lines).toHaveLength(1);
      expect(lines[0]!.obj).toMatchObject({ code: "23514", noteId: note.id });
      expect(JSON.stringify(lines)).not.toContain(SECRET);
    } finally {
      await ctx.destroy();
    }
  });
});

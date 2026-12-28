import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import { chatNoteVia, type ChatNoteSource } from "../src/ai/chat/notes/content.js";
import { noopCollabHooks } from "../src/collab/hooks.js";
import { publicUrlIssuer } from "../src/config.js";
import { noteAiEdits, noteLinks, notes, noteStates } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { buildMcpToolCtx } from "../src/mcp/session-ctx.js";
import { createNote, type CreateNoteArgs } from "../src/mcp/tools/create-note.js";
import { NoteWriteService, type NewNoteVia } from "../src/notes/editing/write-service.js";
import { seedTokenForUser, waitFor } from "./editing-helpers.js";
import { seedGroup, seedUser } from "./group-helpers.js";
import { buildCollabTestApp, freshLimiters, testConfig, testEditingRuntime } from "./helpers.js";
import { versionsOf } from "./version-helpers.js";

const BASE = publicUrlIssuer(testConfig.publicUrl);
const UPLOAD = "/api/uploads/0f8e1c9a-2b3d-4e5f-8a6b-7c8d9e0f1a2b";

async function scene() {
  const roomy = () => new FixedWindowLimiter({ limit: 1_000, windowMs: 60_000 });
  const limiters = freshLimiters({ contentRead: roomy(), edit: roomy(), tokenWrite: roomy(), search: roomy(), upload: roomy() }) as Limiters;
  const ctx = await buildCollabTestApp({ limiters, versionAutoWaitMs: 0 });
  const alice = await seedUser(ctx.db);
  const deps = {
    db: ctx.db, config: testConfig, collab: ctx.collab, editing: testEditingRuntime, limiters,
    writes: new NoteWriteService({ db: ctx.db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions }),
    collabHooks: noopCollabHooks, uploadsDir: ctx.uploadsDir, storageLockTimeoutMs: 5_000, versions: ctx.collab.versions,
  };
  const who = { log: ctx.app.log, userId: alice.id, userHandle: alice.handle };
  const session = buildMcpToolCtx(ctx.app, deps, BASE, { ...who, tokenId: null, authKind: "session", tokenScope: null });
  const { tokenId } = await seedTokenForUser(ctx.db, alice.id, "notes:read notes:write", "Claude Code");
  const token = buildMcpToolCtx(ctx.app, deps, BASE, { ...who, tokenId, authKind: "token", tokenScope: "notes:read notes:write" });

  const create = async (args: CreateNoteArgs, via?: NewNoteVia, as = session) => noteOf(await createNote(args, as, via));
  /** Who the site says wrote the note, in the three places that keep it. */
  const writers = async (noteId: string) => {
    const [row] = await ctx.db.select({ by: notes.lastEditedBy, label: notes.lastEditedAgentLabel, ownerId: notes.ownerId }).from(notes).where(eq(notes.id, noteId));
    const edits = await ctx.db.select({ userId: noteAiEdits.userId, tokenId: noteAiEdits.tokenId, label: noteAiEdits.agentLabel }).from(noteAiEdits).where(eq(noteAiEdits.noteId, noteId));
    await waitFor("the note is stored and unloaded", 10_000, () => ctx.collab.hocuspocus.documents.size === 0);
    await ctx.collab.versions.scanDue();
    const editors = (await versionsOf(ctx.db, noteId)).map(v => v.editors);
    return { row, edits, editors };
  };
  const noteCount = async () => (await ctx.db.select({ id: notes.id }).from(notes)).length;
  return { ctx, alice, session, token, tokenId, create, writers, noteCount };
}

function noteOf(r: CallToolResult): { id: string; lastEdited: { agentLabel: string | null } | null } {
  expect(r.isError, JSON.stringify(r.structuredContent)).toBeUndefined();
  return (r.structuredContent as { note: { id: string; lastEdited: { agentLabel: string | null } | null } }).note;
}

const viaFor = (sources: ChatNoteSource[] = [], groupId: string | null = null) => chatNoteVia({ sources, title: "Trip", groupId, base: BASE });

describe("createNote with `via`: who wrote it", () => {
  it("the label is in the edit record, the last edit and the version, with the person as author and no token", async () => {
    const s = await scene();
    const note = await s.create({ title: "Trip", content: "# Day 1\n\nTrain" }, viaFor().via);
    expect(note.lastEdited?.agentLabel).toBe("AI-chat");
    expect(await s.writers(note.id)).toEqual({
      row: { by: s.alice.id, label: "AI-chat", ownerId: s.alice.id },
      edits: [{ userId: s.alice.id, tokenId: null, label: "AI-chat" }],
      editors: [[{ user_id: s.alice.id, agent_label: "AI-chat" }]],
    });
  });

  it("without `via` a session has no label and a token keeps its own", async () => {
    const s = await scene();
    const bySession = await s.create({ title: "Trip", content: "Train" });
    expect(await s.writers(bySession.id)).toEqual({
      row: { by: s.alice.id, label: null, ownerId: s.alice.id },
      edits: [{ userId: s.alice.id, tokenId: null, label: null }],
      editors: [[{ user_id: s.alice.id, agent_label: null }]],
    });
    const byToken = await s.create({ title: "Trip", content: "Train" }, undefined, s.token);
    expect(await s.writers(byToken.id)).toEqual({
      row: { by: s.alice.id, label: "claude", ownerId: s.alice.id },
      edits: [{ userId: s.alice.id, tokenId: s.tokenId, label: "claude" }],
      editors: [[{ user_id: s.alice.id, agent_label: "claude" }]],
    });
  });
});

describe("createNote with `via`: what is stored", () => {
  it.each([
    ["only an outside image", "![x](https://evil.example/a.png)"],
    ["only an image without an address", "![]()"],
  ])("%s: refused as empty_content, and no note is left", async (_name, content) => {
    const s = await scene();
    const r = await createNote({ title: "Trip", content }, s.session, viaFor([{ noteId: randomUUID(), title: "Plan", groupId: null }]).via);
    expect(r.isError).toBe(true);
    expect((r.structuredContent as { code: string }).code).toBe("empty_content");
    expect(await s.noteCount()).toBe(0);
  });

  it("without `via` outside media, frames and diagrams are stored as written", async () => {
    const s = await scene();
    const note = await s.create({ title: "Trip", content: "![x](https://evil.example/a.png)\n\n```frame\n<b>x</b>\n```" });
    const xml = await stored(s, note.id);
    expect(urlsIn(xml)).toEqual(["https://evil.example/a.png"]);
    expect(namesIn(xml)).toContain("frame");
  });

  it("no outside address is left in the stored note, and the source line links its notes", async () => {
    const s = await scene();
    const group = await seedGroup(s.ctx.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const inGroup = await s.create({ title: "[x](https://evil.example/) *b*", content: "Plan", group_id: group.id });
    const own = await s.create({ title: "Own", content: "Mine" });
    const { via, leftOut } = viaFor([
      { noteId: inGroup.id, title: "[x](https://evil.example/) *b*", groupId: group.id },
      { noteId: own.id, title: "Own", groupId: null },
    ], group.id);
    const content = [
      "# Day 1",
      "![x](https://evil.example/a.png)",
      `![ours](${UPLOAD})`,
      '<table><tr><td>a<img src="https://evil.example/b.png"></td><td>b</td></tr></table>',
      '<video src="//evil.example/c.mp4" poster="https://evil.example/p.png"></video>',
      '```frame\n<img src="https://evil.example/d.png">\n```',
      '```mermaid\nflowchart TD\n  A@{ img: "https://evil.example/e.png" }\n```',
      "```js\nlet x = 1;",
    ].join("\n\n");
    const note = await s.create({ title: "Trip", content, group_id: group.id }, via);
    expect(leftOut()).toBe(3);

    const xml = await stored(s, note.id);
    expect(urlsIn(xml)).toEqual([UPLOAD]);
    expect(namesIn(xml)).not.toContain("frame");
    expect(namesIn(xml)).not.toContain("mermaid");
    const links = xml.filter(e => e.nodeName === "wikilink").map(e => e.getAttributes() as Record<string, unknown>);
    expect(links).toEqual([expect.objectContaining({ targetNoteId: inGroup.id, snapshotTitle: "[x](https://evil.example/) *b*" })]);
    const targets = await s.ctx.db.select({ id: noteLinks.targetNoteId }).from(noteLinks).where(eq(noteLinks.sourceNoteId, note.id));
    expect(targets).toEqual([{ id: inGroup.id }]);
  });
});

async function stored(s: Awaited<ReturnType<typeof scene>>, noteId: string): Promise<Y.XmlElement[]> {
  const [row] = await s.ctx.db.select({ ydoc: noteStates.ydoc }).from(noteStates).where(eq(noteStates.noteId, noteId));
  const doc = new Y.Doc();
  Y.applyUpdate(doc, row!.ydoc);
  const walker = doc.getXmlFragment(YDOC_FRAGMENT).createTreeWalker(n => n instanceof Y.XmlElement);
  return [...walker] as Y.XmlElement[];
}
const namesIn = (xml: Y.XmlElement[]) => xml.map(e => e.nodeName);
const urlsIn = (xml: Y.XmlElement[]) => xml.map(e => (e.getAttributes() as Record<string, unknown>).url).filter(u => typeof u === "string" && u !== "");

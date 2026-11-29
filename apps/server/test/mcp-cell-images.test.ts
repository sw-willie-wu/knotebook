import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { noteAiEdits, notes, noteStates } from "../src/db/schema.js";
import { loadNoteDoc } from "../src/notes/editing/read.js";
import { EditorSession } from "../src/notes/editing/session.js";
import { buildCollabTestApp, testEditingRuntime, type CollabTestCtx } from "./helpers.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";

const PASSWORD = "correct-horse-battery";

interface ToolResultBody {
  isError?: true;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown> & { code?: string; message?: string };
}
interface ToolCall {
  status: number;
  result: ToolResultBody;
}
// callTool/payloadOf/errorOf are copies of the same helpers in several other MCP test files, deliberately not moved into mcp-helpers.ts (a few lines each).
async function callTool(app: FastifyInstance, token: string, name: string, args: unknown = {}): Promise<ToolCall> {
  const res = await mcpPost(app, rpc("tools/call", { name, arguments: args }), { token });
  return { status: res.statusCode, result: res.json().result };
}
function payloadOf<T>(call: ToolCall): T {
  expect(call.status).toBe(200);
  expect(call.result.isError, JSON.stringify(call.result)).toBeUndefined();
  return call.result.structuredContent as unknown as T;
}
function errorOf(call: ToolCall): Record<string, unknown> & { code?: string; message?: string } {
  expect(call.status).toBe(200);
  expect(call.result.isError).toBe(true);
  expect(call.result.content[0]!.text).toBe(JSON.stringify(call.result.structuredContent));
  return call.result.structuredContent!;
}

interface Scene {
  ctx: CollabTestCtx;
  ownerId: string;
  token: string;
}
async function scene(): Promise<Scene> {
  const ctx = await buildCollabTestApp();
  const owner = await ctx.createUser({ email: `o-${randomUUID()}@example.com`, password: PASSWORD });
  const { token } = await seedTokenForUser(ctx.db, owner.id, "notes:read notes:write", "Claude Code");
  return { ctx, ownerId: owner.id, token };
}

const countNotes = async (s: Scene) => (await s.ctx.db.select().from(notes).where(eq(notes.ownerId, s.ownerId))).length;
const countEdits = async (s: Scene, noteId: string) => (await s.ctx.db.select().from(noteAiEdits).where(eq(noteAiEdits.noteId, noteId))).length;
const stateBytes = async (s: Scene, noteId: string) => {
  const [r] = await s.ctx.db.select({ y: noteStates.ydoc }).from(noteStates).where(eq(noteStates.noteId, noteId));
  return r ? Buffer.from(r.y).toString("base64") : null;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's generic triple
type AnyBlock = any;
async function storedBlocks(s: Scene, noteId: string): Promise<AnyBlock[]> {
  const { doc } = await loadNoteDoc({ db: s.ctx.db, collab: s.ctx.collab }, noteId);
  const es = await EditorSession.open(testEditingRuntime, doc);
  try {
    return es.editor.document;
  } finally {
    es.close();
  }
}
const cellImagesOf = (blocks: AnyBlock[]) =>
  blocks
    .filter(b => b.type === "table")
    .flatMap(b => b.content.rows.flatMap((r: AnyBlock) => r.cells.flatMap((c: AnyBlock) => (Array.isArray(c) ? c : c.content))))
    .filter((n: AnyBlock) => n.type === "inlineImage")
    .map((n: AnyBlock) => ({ url: n.props.url, name: n.props.name, width: n.props.width }));

const UPLOAD = "/api/uploads/0f8e1c9a-2b3d-4e5f-8a6b-7c8d9e0f1a2b";
const TABLE = `| a | b |\n| --- | --- |\n| <img alt="x&#124;y" src="${UPLOAD}" width="240"> | ![p](${UPLOAD}) |\n`;
const UNSAFE = '| a |\n| --- |\n| <img alt="x" src="javascript:alert(1)" width="200"> |\n';
const UNSAFE_MESSAGE = "An image in a table cell has an address this editor won't store, so nothing was written. Use an http(s) address or an /api/uploads/ address.";
const goldens = JSON.parse(readFileSync(new URL("../../../packages/shared/test-fixtures/note-markdown-goldens.json", import.meta.url), "utf8")) as { cases: Array<{ id: string; markdown: string }> };
/** The read-out form: alt with &#124;, alt omitted when empty, image between text runs. */
const CANONICAL = ["G6-cell-pipe", "G6-cell-text", "G6-cell-one"].map(id => goldens.cases.find(c => c.id === id)!.markdown).join("\n");

async function createNote(s: Scene, content: string): Promise<string> {
  const { note } = payloadOf<{ note: { id: string } }>(await callTool(s.ctx.app, s.token, "create_note", { title: "T", content }));
  return note.id;
}

describe("MCP writes with table cell images", () => {
  it("MC2 a cell image with a javascript: address is refused with unsafe_url on edit_note, create_note and REST, and nothing is written", async () => {
    const s = await scene();
    const noteId = await createNote(s, "plain");
    const beforeState = await stateBytes(s, noteId);
    const beforeEdits = await countEdits(s, noteId);

    const edit = errorOf(await callTool(s.ctx.app, s.token, "edit_note", { note_id: noteId, op: "append", markdown: UNSAFE }));
    expect(edit.code).toBe("unsupported_block");
    expect(edit.message).toBe(UNSAFE_MESSAGE);
    expect(await stateBytes(s, noteId)).toBe(beforeState);
    expect(await countEdits(s, noteId)).toBe(beforeEdits);

    const before = await countNotes(s);
    const create = errorOf(await callTool(s.ctx.app, s.token, "create_note", { title: "B", content: UNSAFE }));
    expect(create.code).toBe("unsupported_block");
    expect(create.message).toBe(UNSAFE_MESSAGE);
    expect(await countNotes(s)).toBe(before);

    const rest = await s.ctx.app.inject({ method: "POST", url: `/api/notes/${noteId}/edits`, headers: bearer(s.token), payload: { op: "append", markdown: UNSAFE } });
    expect(rest.statusCode).toBe(400);
    expect(rest.json().error).toMatchObject({ code: "unsupported_block", message: UNSAFE_MESSAGE });
    expect(await stateBytes(s, noteId)).toBe(beforeState);
  });

  it("MC4 create_note and edit_note replace_section store the cell images in the document with url, name and width", async () => {
    const s = await scene();
    const expected = [
      { url: UPLOAD, name: "x|y", width: 240 },
      { url: UPLOAD, name: "p", width: 160 },
    ];

    const created = await createNote(s, `intro\n\n${TABLE}`);
    expect(cellImagesOf(await storedBlocks(s, created))).toEqual(expected);

    const edited = await createNote(s, "plain");
    const top = payloadOf<{ section: { fingerprint: string } }>(await callTool(s.ctx.app, s.token, "read_note_section", { note_id: edited, section_id: "_top" }));
    payloadOf(await callTool(s.ctx.app, s.token, "edit_note", { note_id: edited, op: "replace_section", section_id: "_top", markdown: TABLE, if_match: top.section.fingerprint }));
    const blocks = await storedBlocks(s, edited);
    expect(blocks.map(b => b.type)).toEqual(["table"]);
    expect(cellImagesOf(blocks)).toEqual(expected);
  });

  const readTop = async (s: Scene, noteId: string) =>
    payloadOf<{ section: { markdown: string; fingerprint: string }; truncated: boolean }>(await callTool(s.ctx.app, s.token, "read_note_section", { note_id: noteId, section_id: "_top" }));

  it("MC1 edit_note replace_section with a table holding cell images, then read_note_section -> the same markdown", async () => {
    const s = await scene();
    const noteId = await createNote(s, "plain");
    const top = await readTop(s, noteId);
    payloadOf(await callTool(s.ctx.app, s.token, "edit_note", { note_id: noteId, op: "replace_section", section_id: "_top", markdown: CANONICAL, if_match: top.section.fingerprint }));
    const again = await readTop(s, noteId);
    expect(again.truncated).toBe(false);
    expect(again.section.markdown).toBe(CANONICAL);
  });

  it("MC3 create_note with a table holding cell images, then read_note_section -> the same markdown", async () => {
    const s = await scene();
    const noteId = await createNote(s, CANONICAL);
    const top = await readTop(s, noteId);
    expect(top.truncated).toBe(false);
    expect(top.section.markdown).toBe(CANONICAL);
  });
});

import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { NotificationListDto } from "@knotebook/shared";
import { agentLabelOf } from "../src/auth/agent-label.js";
import { notes } from "../src/db/schema.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare, seedUser } from "./group-helpers.js";
import { buildTestApp } from "./helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { accessRowsOf, failNotificationInserts, recordingHub } from "./note-access-helpers.js";
import { inject, trashCols } from "./trash-helpers.js";

async function scene() {
  const { hub, calls } = recordingHub();
  const { app, db } = await buildTestApp({ notifications: hub });
  const alice = await seedUser(db);
  const bob = await seedUser(db);
  const carol = await seedUser(db);
  const note = await seedNote(db, { ownerId: alice.id }, { title: "Plan" });
  const trash = async (id = note.id) => app.inject({ method: "DELETE", url: `/api/notes/${id}`, cookies: await cookieOf(alice.id) });
  return { app, db, calls, alice, bob, carol, note, trash };
}

describe("trashing a note notifies its sharees", () => {
  it("trashing a shared note notifies every sharee with the reason and title", async () => {
    const { db, calls, alice, bob, carol, note, trash } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    await seedShare(db, note.id, carol.id, "editor");
    expect((await trash()).statusCode).toBe(204);
    const rows = await accessRowsOf(db);
    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.userId).sort()).toEqual([bob.id, carol.id].sort());
    for (const r of rows) {
      expect(r).toEqual({ kind: "note_access_removed", userId: r.userId, noteId: note.id, actorId: alice.id, actorAgentLabel: null, noteTitle: "Plan", reason: "trashed" });
    }
    expect(calls).toEqual([[bob.id, carol.id].sort()]);
  });

  it("a note shared with nobody writes nothing and notifies nobody", async () => {
    const { db, calls, trash } = await scene();
    expect((await trash()).statusCode).toBe(204);
    expect(await accessRowsOf(db)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("a group note with a leftover share row notifies nobody", async () => {
    const { app, db, calls, alice, bob } = await scene();
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "admin" }]);
    const gn = await seedNote(db, { groupId: g.id }, { title: "Team plan" });
    await seedShare(db, gn.id, bob.id, "viewer");
    const res = await app.inject({ method: "DELETE", url: `/api/notes/${gn.id}`, cookies: await cookieOf(alice.id) });
    expect(res.statusCode).toBe(204);
    expect((await trashCols(db.$client, gn.id))?.deleted_at).not.toBeNull();
    expect(await accessRowsOf(db)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("a share row for the actor is skipped, the trash still succeeds", async () => {
    const { db, alice, bob, note, trash } = await scene();
    await seedShare(db, note.id, alice.id, "viewer");
    await seedShare(db, note.id, bob.id, "viewer");
    expect((await trash()).statusCode).toBe(204);
    expect((await accessRowsOf(db)).map(r => r.userId)).toEqual([bob.id]);
  });

  it("MCP delete_note records the token's agent label", async () => {
    const { app, db, alice, bob, note } = await scene();
    const other = await seedNote(db, { ownerId: alice.id }, { title: "Second" });
    await seedShare(db, note.id, bob.id, "viewer");
    await seedShare(db, other.id, bob.id, "viewer");
    const { token } = await seedTokenForUser(db, alice.id, "notes:read notes:write notes:delete", "Claude Desktop");
    const res = await mcpPost(app, rpc("tools/call", { name: "delete_note", arguments: { note_id: note.id } }), { token });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.isError).toBeUndefined();
    const viaToken = (await accessRowsOf(db)).filter(r => r.noteId === note.id);
    expect(viaToken).toEqual([expect.objectContaining({ userId: bob.id, actorAgentLabel: agentLabelOf({ agentLabel: null, name: "Claude Desktop" }) })]);

    const viaSession = await app.inject({ method: "DELETE", url: `/api/notes/${other.id}`, cookies: await cookieOf(alice.id) });
    expect(viaSession.statusCode).toBe(204);
    const rows = (await accessRowsOf(db)).filter(r => r.noteId === other.id);
    expect(rows).toEqual([expect.objectContaining({ userId: bob.id, actorAgentLabel: null })]);
  });

  it("restore writes nothing and the trashed row opens again", async () => {
    const { app, db, bob, note, alice, trash } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    expect((await trash()).statusCode).toBe(204);
    const res = await inject(app, "POST", "/api/trash/restore", alice.id, { ids: [note.id] });
    expect(res.statusCode, res.body).toBe(200);
    expect(await accessRowsOf(db)).toHaveLength(1);
    const list = await inject(app, "GET", "/api/notifications", bob.id);
    const [n] = (list.json() as NotificationListDto).notifications;
    expect(n).toMatchObject({ kind: "note_access_removed", reason: "trashed", canOpen: true, noteId: note.id });
  });

  it("a failed notification write fails the trash and the note stays live", async () => {
    const { db, calls, bob, note, trash } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    await failNotificationInserts(db.$client);
    expect((await trash()).statusCode).toBe(500);
    expect((await db.select({ d: notes.deletedAt }).from(notes).where(eq(notes.id, note.id)))[0]!.d).toBeNull();
    expect(calls).toEqual([]);
  });
});

import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { agentLabelOf } from "../src/auth/agent-label.js";
import { notes } from "../src/db/schema.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole, sharesOf } from "./group-helpers.js";
import { buildTestApp } from "./helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { accessRowsOf, failNotificationInserts, recordingHub } from "./note-access-helpers.js";

async function scene() {
  const { hub, calls } = recordingHub();
  const { app, db } = await buildTestApp({ notifications: hub });
  const alice = await seedUser(db);
  const bob = await seedUser(db);
  const carol = await seedUser(db);
  const dave = await seedUser(db);
  const group = await seedGroup(db, "Team", [{ userId: alice.id, role: "member" }, { userId: carol.id, role: "member" }, { userId: dave.id, role: "member" }]);
  const note = await seedNote(db, { ownerId: alice.id }, { title: "Plan" });
  const move = async (payload: Record<string, unknown> = {}, id = note.id) =>
    app.inject({ method: "POST", url: `/api/notes/${id}/move`, cookies: await cookieOf(alice.id), payload: { groupId: group.id, ...payload } });
  return { app, db, calls, alice, bob, carol, dave, group, note, move };
}

describe("moving a note into a group notifies sharees who lose access", () => {
  it("moving notifies sharees who aren't in the group", async () => {
    const { db, calls, alice, bob, carol, note, move } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    await seedShare(db, note.id, carol.id, "editor");
    const res = await move();
    expect(res.statusCode, res.body).toBe(200);
    expect(await accessRowsOf(db)).toEqual([
      { kind: "note_access_removed", userId: bob.id, noteId: note.id, actorId: alice.id, actorAgentLabel: null, noteTitle: "Plan", reason: "moved_to_group" },
    ]);
    expect(calls).toEqual([[bob.id]]);
  });

  it("a member whose role can't read is notified", async () => {
    const { db, calls, group, dave, note, move } = await scene();
    const blind = await seedRole(db, group.id, "Blind", {});
    await setMemberRole(db, group.id, dave.id, blind);
    await seedShare(db, note.id, dave.id, "viewer");
    expect((await move()).statusCode).toBe(200);
    expect((await accessRowsOf(db)).map(r => [r.userId, r.reason])).toEqual([[dave.id, "moved_to_group"]]);
    expect(calls).toEqual([[dave.id]]);
  });

  it("keepHistory true still notifies a sharee who loses access", async () => {
    const { db, calls, bob, carol, note, move } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    await seedShare(db, note.id, carol.id, "viewer");
    expect((await move({ keepHistory: true })).statusCode).toBe(200);
    expect((await accessRowsOf(db)).map(r => r.userId)).toEqual([bob.id]);
    expect(calls).toEqual([[bob.id]]);
  });

  it("MCP move_note_to_group records the agent label", async () => {
    const { app, db, calls, alice, bob, note, group } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    const { token } = await seedTokenForUser(db, alice.id, "notes:read notes:write notes:move", "Claude Desktop");
    const res = await mcpPost(app, rpc("tools/call", { name: "move_note_to_group", arguments: { note_id: note.id, group_id: group.id } }), { token });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.isError).toBeUndefined();
    expect(await accessRowsOf(db)).toEqual([
      expect.objectContaining({ userId: bob.id, reason: "moved_to_group", actorAgentLabel: agentLabelOf({ agentLabel: null, name: "Claude Desktop" }) }),
    ]);
    expect(calls).toEqual([[bob.id]]);
  });

  it("a move refused because the mover isn't a member writes nothing", async () => {
    const { db, calls, bob, note, move } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    const outsider = await seedGroup(db, "Other", [{ userId: bob.id, role: "member" }]);
    const res = await move({ groupId: outsider.id });
    expect(res.statusCode).toBe(404);
    expect(await accessRowsOf(db)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("a failed notification write fails the move; the note stays personal and the shares stay", async () => {
    const { db, calls, alice, bob, note, move } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    await failNotificationInserts(db.$client);
    expect((await move()).statusCode).toBe(500);
    const [row] = await db.select({ ownerId: notes.ownerId, groupId: notes.groupId }).from(notes).where(eq(notes.id, note.id));
    expect(row).toEqual({ ownerId: alice.id, groupId: null });
    expect((await sharesOf(db, note.id)).length).toBe(1);
    expect(calls).toEqual([]);
  });
});

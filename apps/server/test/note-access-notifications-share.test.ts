import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { noteShares, notifications } from "../src/db/schema.js";
import { writeNoteAccessNotificationsInTx } from "../src/notifications/tx/note-access.js";
import { removeShareInTx, upsertShareInTx } from "../src/notes/tx/shares.js";
import { buildTestApp } from "./helpers.js";
import { cookieOf, seedNote, seedShare, seedUser } from "./group-helpers.js";
import { accessRowsOf, failNotificationInserts, recordingHub } from "./note-access-helpers.js";
import { markTrashed } from "./trash-helpers.js";
import type { Pool } from "pg";

async function scene() {
  const { hub, calls } = recordingHub();
  const { app, db } = await buildTestApp({ notifications: hub });
  const owner = await seedUser(db);
  const bob = await seedUser(db);
  const carol = await seedUser(db);
  const note = await seedNote(db, { ownerId: owner.id }, { title: "Plan" });
  const cookies = await cookieOf(owner.id);
  const share = (who: { email: string }, role: "viewer" | "editor" = "viewer") =>
    app.inject({ method: "PUT", url: `/api/notes/${note.id}/shares`, cookies, payload: { email: who.email, role } });
  const unshare = (who: { id: string }) => app.inject({ method: "DELETE", url: `/api/notes/${note.id}/shares/${who.id}`, cookies });
  return { app, db, calls, owner, bob, carol, note, share, unshare };
}

describe("note shared and unshared notifications", () => {
  it("first share notifies the sharee once, with the title and the owner as actor", async () => {
    const { db, calls, owner, bob, note, share } = await scene();
    expect((await share(bob)).statusCode).toBe(200);
    expect(await accessRowsOf(db)).toEqual([
      { kind: "note_shared", userId: bob.id, noteId: note.id, actorId: owner.id, actorAgentLabel: null, noteTitle: "Plan", reason: null },
    ]);
    expect(calls).toEqual([[bob.id]]);
  });

  it("returns the id of the row it wrote", async () => {
    const { db, owner, bob, note } = await scene();
    const out = await db.transaction(tx => upsertShareInTx(tx, { noteId: note.id, targetUserId: bob.id, role: "viewer", actorId: owner.id }));
    const rows = await db.select({ id: notifications.id }).from(notifications);
    expect(out.newNotifications).toEqual([{ id: rows[0]!.id, userId: bob.id, agentLabel: null }]);
  });

  it("changing the role notifies nobody", async () => {
    const { db, calls, bob, share } = await scene();
    expect((await share(bob, "viewer")).statusCode).toBe(200);
    expect((await share(bob, "editor")).statusCode).toBe(200);
    expect(await accessRowsOf(db)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("two first shares at once give one notification", async () => {
    const { db, bob, share } = await scene();
    const [a, b] = await Promise.all([share(bob, "viewer"), share(bob, "editor")]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(await accessRowsOf(db)).toHaveLength(1);
  });

  it("share, unshare, share again: three notifications", async () => {
    const { db, bob, share, unshare } = await scene();
    await share(bob);
    expect((await unshare(bob)).statusCode).toBe(204);
    await share(bob);
    const rows = (await accessRowsOf(db)).map(r => [r.kind, r.reason]);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(expect.arrayContaining([["note_shared", null], ["note_access_removed", "unshared"]]));
    expect(rows.filter(r => r[0] === "note_shared")).toHaveLength(2);
  });

  it("unshare notifies only the removed sharee", async () => {
    const { db, calls, bob, carol, note, share, unshare } = await scene();
    await share(bob);
    await share(carol);
    expect((await unshare(bob)).statusCode).toBe(204);
    const removed = (await accessRowsOf(db)).filter(r => r.kind === "note_access_removed");
    expect(removed).toEqual([expect.objectContaining({ userId: bob.id, reason: "unshared", noteTitle: "Plan" })]);
    expect(calls.at(-1)).toEqual([bob.id]);
    expect((await db.select().from(noteShares).where(eq(noteShares.noteId, note.id))).map(r => r.userId)).toEqual([carol.id]);
  });

  it("unshare of a share that isn't there is 404 share_not_found and writes nothing", async () => {
    const { db, calls, bob, unshare } = await scene();
    const res = await unshare(bob);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("share_not_found");
    expect(await accessRowsOf(db)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("unshare on a trashed or missing note is the same 404 not_found", async () => {
    const { app, db, owner, bob, note, unshare } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    await markTrashed((db as unknown as { $client: Pool }).$client, note.id, owner.id);
    const trashed = await unshare(bob);
    const missing = await app.inject({
      method: "DELETE",
      url: `/api/notes/00000000-0000-4000-8000-000000000001/shares/${bob.id}`,
      cookies: await cookieOf(owner.id),
    });
    expect(trashed.statusCode).toBe(404);
    expect(trashed.json().error.code).toBe("not_found");
    expect(trashed.body).toBe(missing.body);
    expect(await db.select().from(noteShares).where(eq(noteShares.noteId, note.id))).toHaveLength(1);
  });

  it("a failed notification write fails the share and the unshare, and nothing changes", async () => {
    const { db, calls, bob, carol, note, share, unshare } = await scene();
    await seedShare(db, note.id, carol.id, "viewer");
    await failNotificationInserts((db as unknown as { $client: Pool }).$client);
    expect((await share(bob)).statusCode).toBe(500);
    expect(await db.select().from(noteShares).where(eq(noteShares.userId, bob.id))).toEqual([]);
    expect((await unshare(carol)).statusCode).toBe(500);
    expect(await db.select().from(noteShares).where(eq(noteShares.userId, carol.id))).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it("rolled back after the write, nothing is left", async () => {
    const { db, owner, bob, note } = await scene();
    await seedShare(db, note.id, bob.id, "viewer");
    await expect(
      db.transaction(async tx => {
        await removeShareInTx(tx, { noteId: note.id, targetUserId: bob.id, actorId: owner.id });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(noteShares).where(eq(noteShares.noteId, note.id))).toHaveLength(1);
    expect(await accessRowsOf(db)).toEqual([]);
  });

  it("the helper skips a target that is the actor", async () => {
    const { db, owner, bob, note } = await scene();
    const out = await db.transaction(tx =>
      writeNoteAccessNotificationsInTx(tx, {
        event: { kind: "note_shared" },
        actor: { userId: owner.id, agentLabel: null },
        targets: [
          { noteId: note.id, title: "Plan", userId: owner.id },
          { noteId: note.id, title: "Plan", userId: bob.id },
        ],
      }),
    );
    expect(out).toEqual([{ id: expect.any(String), userId: bob.id, agentLabel: null }]);
    expect((await accessRowsOf(db)).map(r => r.userId)).toEqual([bob.id]);
  });
});

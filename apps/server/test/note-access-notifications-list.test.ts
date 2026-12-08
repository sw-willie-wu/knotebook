import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, type NotificationListDto } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteComments, notifications } from "../src/db/schema.js";
import { scanAgentNotifications } from "../src/notifications/queries.js";
import { seedNamedUser } from "./comment-helpers.js";
import { cookieOf, seedNote, seedShare } from "./group-helpers.js";
import { buildTestApp, freshDb } from "./helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { inject, markRestored, markTrashed } from "./trash-helpers.js";

async function scene() {
  const fresh = await freshDb();
  const { app, db } = await buildTestApp({ db: fresh.db });
  const alice = await seedNamedUser(db, "alice");
  const bob = await seedNamedUser(db, "bob");
  const note = await seedNote(db, { ownerId: alice.id }, { title: "Weekly meeting" });
  await seedShare(db, note.id, bob.id, "editor");
  return { app, db, pool: db.$client, alice, bob, noteId: note.id };
}

async function insertRow(db: Db, row: { kind: "note_shared" | "note_access_removed"; userId: string; actorId: string; noteId: string; noteTitle: string; reason?: string; actorAgentLabel?: string }): Promise<string> {
  const [r] = await db
    .insert(notifications)
    .values({ ...row, reason: row.kind === "note_access_removed" ? (row.reason ?? "trashed") : null })
    .returning({ id: notifications.id });
  return r!.id;
}

const listOf = async (app: FastifyInstance, userId: string): Promise<NotificationListDto> => {
  const res = await inject(app, "GET", "/api/notifications", userId);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as NotificationListDto;
};

const actorShape = (u: { id: string; handle: string }, agentLabel: string | null = null) => ({
  userId: u.id,
  handle: u.handle,
  displayName: u.handle[0]!.toUpperCase() + u.handle.slice(1),
  avatar: null,
  agentLabel,
});

describe("share and access-removed notifications in the list", () => {
  it("note_shared while readable: current title, note id, actor with avatar, can open", async () => {
    const { app, db, alice, bob, noteId } = await scene();
    const id = await insertRow(db, { kind: "note_shared", userId: bob.id, actorId: alice.id, noteId, noteTitle: "Old title" });
    await db.$client.query(`update notes set title = 'New title' where id = $1`, [noteId]);

    const [n] = (await listOf(app, bob.id)).notifications;
    const [row] = await db.select().from(notifications).where(eq(notifications.id, id));
    expect(n).toEqual({
      id,
      kind: "note_shared",
      actor: actorShape(alice),
      createdAt: row!.createdAt.toISOString(),
      canOpen: true,
      noteId,
      noteTitle: "New title",
      isNew: true,
    });
  });

  it("note_shared once unreadable: the snapshot title, no note id", async () => {
    const { app, db, pool, alice, bob, noteId } = await scene();
    await insertRow(db, { kind: "note_shared", userId: bob.id, actorId: alice.id, noteId, noteTitle: "Old title" });
    await markTrashed(pool, noteId, alice.id);

    const [n] = (await listOf(app, bob.id)).notifications;
    expect(n).toMatchObject({ kind: "note_shared", canOpen: false, noteId: null, noteTitle: "Old title" });
  });

  it("note_access_removed: always the snapshot title, and the reason", async () => {
    const { app, db, pool, alice, bob, noteId } = await scene();
    await insertRow(db, { kind: "note_access_removed", userId: bob.id, actorId: alice.id, noteId, noteTitle: "Old title", reason: "unshared" });
    await db.$client.query(`update notes set title = 'New title' where id = $1`, [noteId]);

    const [open] = (await listOf(app, bob.id)).notifications;
    expect(open).toMatchObject({ kind: "note_access_removed", reason: "unshared", canOpen: true, noteId, noteTitle: "Old title" });

    await markTrashed(pool, noteId, alice.id);
    const [gone] = (await listOf(app, bob.id)).notifications;
    expect(gone).toMatchObject({ kind: "note_access_removed", reason: "unshared", canOpen: false, noteId: null, noteTitle: "Old title" });
  });

  it("note_access_removed becomes openable again when access comes back", async () => {
    const { app, db, pool, alice, bob, noteId } = await scene();
    const id = await insertRow(db, { kind: "note_access_removed", userId: bob.id, actorId: alice.id, noteId, noteTitle: "Old title", reason: "trashed" });
    await markTrashed(pool, noteId, alice.id);
    const [gone] = (await listOf(app, bob.id)).notifications;
    expect(gone).toMatchObject({ id, canOpen: false, noteId: null });

    await markRestored(pool, noteId);
    const [back] = (await listOf(app, bob.id)).notifications;
    expect(back).toMatchObject({ id, canOpen: true, noteId });
  });

  it("an agent actor's label is carried", async () => {
    const { app, db, alice, bob, noteId } = await scene();
    await insertRow(db, { kind: "note_shared", userId: bob.id, actorId: alice.id, noteId, noteTitle: "Old title", actorAgentLabel: "claude" });
    const [n] = (await listOf(app, bob.id)).notifications;
    expect(n).toMatchObject({ kind: "note_shared", actor: actorShape(alice, "claude") });
  });

  it("the new kinds count as unread and are deleted like the others", async () => {
    const { app, db, alice, bob, noteId } = await scene();
    const a = await insertRow(db, { kind: "note_shared", userId: bob.id, actorId: alice.id, noteId, noteTitle: "Old title" });
    await insertRow(db, { kind: "note_access_removed", userId: bob.id, actorId: alice.id, noteId, noteTitle: "Old title" });
    const count = async () => ((await inject(app, "GET", "/api/notifications/unread-count", bob.id)).json() as { count: number }).count;
    expect(await count()).toBe(2);

    expect((await inject(app, "DELETE", `/api/notifications/${a}`, bob.id)).statusCode).toBe(204);
    expect(await count()).toBe(1);
  });

  it("MCP never lists them", async () => {
    const { app, db, pool, alice, bob, noteId } = await scene();
    await insertRow(db, { kind: "note_shared", userId: alice.id, actorId: bob.id, noteId, noteTitle: "Weekly meeting" });
    await insertRow(db, { kind: "note_access_removed", userId: alice.id, actorId: bob.id, noteId, noteTitle: "Weekly meeting" });
    const [mention] = await db
      .insert(notifications)
      .values({ kind: "mention", userId: alice.id, actorId: bob.id, noteId, commentId: await commentOn(db, noteId, bob.id) })
      .returning({ id: notifications.id });
    await pool.query(`update note_comments set created_at = created_at - interval '3 seconds'`);
    await pool.query(`update notifications set created_at = created_at - interval '3 seconds'`);

    const scanned = await scanAgentNotifications(db, { userId: alice.id, agentLabel: null, after: null, max: 20 });
    expect(scanned.rows.map(r => r.kind)).toEqual(["mention"]);

    const cookie = (await cookieOf(alice.id))[SESSION_COOKIE]!;
    const res = await mcpPost(app, rpc("tools/call", { name: "list_notifications", arguments: {} }), { cookie });
    expect(res.statusCode, res.body).toBe(200);
    const out = res.json().result.structuredContent as { notifications: Array<{ id: string; kind: string }> };
    expect(out.notifications.map(n => [n.id, n.kind])).toEqual([[mention!.id, "mention"]]);
  });
});

async function commentOn(db: Db, noteId: string, authorId: string): Promise<string> {
  const [c] = await db.insert(noteComments).values({ noteId, authorId, body: "@alice look" }).returning({ id: noteComments.id });
  return c!.id;
}

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { agentLabelOf } from "../src/auth/agent-label.js";
import type { Db } from "../src/db/index.js";
import { notes } from "../src/db/schema.js";
import { DELETE_FOLDER_TRASH_CHUNK, deleteFolderInTx } from "../src/folders/tx/delete-folder.js";
import { recipientIds } from "../src/notifications/created.js";
import { DEFAULT_STORAGE_LOCK_TIMEOUT_MS } from "../src/storage/tx/quota.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { seedFolder, seedManyNotesInFolder, seedPlacement, setNoteFolder } from "./folder-helpers.js";
import { cookieOf, seedNote, seedShare, seedUser } from "./group-helpers.js";
import { buildTestApp } from "./helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { accessRowsOf, failNotificationInserts, recordingHub } from "./note-access-helpers.js";

async function scene() {
  const { hub, calls } = recordingHub();
  const { app, db } = await buildTestApp({ notifications: hub });
  const alice = await seedUser(db);
  const bob = await seedUser(db);
  const carol = await seedUser(db);
  const folder = (await seedFolder(db, { personal: alice.id })).id;
  const noteIn = async (title: string) => {
    const n = await seedNote(db, { ownerId: alice.id }, { title });
    await setNoteFolder(db.$client, n.id, folder);
    return n;
  };
  const remove = async () => app.inject({ method: "DELETE", url: `/api/folders/${folder}`, cookies: await cookieOf(alice.id) });
  return { app, db, calls, alice, bob, carol, folder, noteIn, remove };
}

describe("deleting a folder notifies the sharees of the notes it trashes", () => {
  it("deleting a folder notifies each sharee of each trashed note once", async () => {
    const { db, calls, alice, bob, carol, noteIn, remove } = await scene();
    const a = await noteIn("A");
    const b = await noteIn("B");
    await noteIn("C");
    await seedShare(db, a.id, bob.id, "viewer");
    await seedShare(db, b.id, bob.id, "viewer");
    await seedShare(db, b.id, carol.id, "editor");
    expect((await remove()).statusCode).toBe(200);
    const rows = await accessRowsOf(db);
    const shape = (r: (typeof rows)[number]) => [r.userId, r.noteId, r.kind, r.reason, r.actorId];
    expect(rows.map(shape).sort()).toEqual(
      [
        [bob.id, a.id, "note_access_removed", "trashed", alice.id],
        [bob.id, b.id, "note_access_removed", "trashed", alice.id],
        [carol.id, b.id, "note_access_removed", "trashed", alice.id],
      ].sort(),
    );
    expect(calls).toEqual([[bob.id, carol.id].sort()]);
  });

  it("a big folder writes in batches, within the parameter limit, and notifies across batches", async () => {
    const { db, alice, bob, carol, folder } = await scene();
    const pool = db.$client;
    const ids = await seedManyNotesInFolder(pool, { ownerId: alice.id }, folder, 1200);
    await pool.query(
      "insert into note_shares (note_id, user_id, role) select id, $1, 'viewer' from unnest($2::uuid[]) as id",
      [bob.id, ids.slice(0, 1000)],
    );
    await pool.query(
      "insert into note_shares (note_id, user_id, role) select id, $1, 'viewer' from unnest($2::uuid[]) as id",
      [carol.id, ids.slice(1000)],
    );
    const queries: string[] = [];
    let maxParams = 0;
    const logged = drizzle(pool, {
      logger: { logQuery: (q: string, params: unknown[]) => { queries.push(q); maxParams = Math.max(maxParams, params.length); } },
    }) as unknown as Db;
    const out = await logged.transaction(tx => deleteFolderInTx(tx, {
      by: alice.id, folderId: folder, space: { kind: "personal", ownerId: alice.id }, gatedNoteIds: ids, lockTimeoutMs: DEFAULT_STORAGE_LOCK_TIMEOUT_MS,
    }));
    expect(recipientIds(out.newNotifications).sort()).toEqual([bob.id, carol.id].sort());
    expect(new Set(out.newNotifications.map(n => n.id)).size).toBe(out.newNotifications.length);
    expect(queries.filter(q => /^\s*insert\s+into\s+"?notifications"?[\s(]/i.test(q))).toHaveLength(2);
    expect(maxParams).toBeLessThanOrEqual(DELETE_FOLDER_TRASH_CHUNK + 10);
    expect(await accessRowsOf(db)).toHaveLength(1200);
  });

  it("a shared-space folder delete trashes nothing and notifies nobody", async () => {
    const { app, db, calls, alice, bob } = await scene();
    const folder = (await seedFolder(db, { shared: alice.id })).id;
    const n = await seedNote(db, { ownerId: bob.id }, { title: "Theirs" });
    await seedShare(db, n.id, alice.id, "viewer");
    await seedPlacement(db.$client, alice.id, n.id, folder);
    const res = await app.inject({ method: "DELETE", url: `/api/folders/${folder}`, cookies: await cookieOf(alice.id) });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().trashedNoteIds).toEqual([]);
    expect((await db.select({ d: notes.deletedAt }).from(notes).where(eq(notes.id, n.id)))[0]!.d).toBeNull();
    expect(await accessRowsOf(db)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("MCP delete_folder records the agent label", async () => {
    const { app, db, alice, bob, noteIn, folder } = await scene();
    const n = await noteIn("Plan");
    await seedShare(db, n.id, bob.id, "viewer");
    const { token } = await seedTokenForUser(db, alice.id, "notes:read notes:write notes:delete", "Claude Desktop");
    const res = await mcpPost(app, rpc("tools/call", { name: "delete_folder", arguments: { folder_id: folder } }), { token });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.isError).toBeUndefined();
    expect(await accessRowsOf(db)).toEqual([
      expect.objectContaining({ userId: bob.id, noteId: n.id, reason: "trashed", actorAgentLabel: agentLabelOf({ agentLabel: null, name: "Claude Desktop" }) }),
    ]);
  });

  it("a failed notification write fails the folder delete; folder and notes stay", async () => {
    const { db, calls, bob, noteIn, folder, remove } = await scene();
    const n = await noteIn("Plan");
    await seedShare(db, n.id, bob.id, "viewer");
    await failNotificationInserts(db.$client);
    expect((await remove()).statusCode).toBe(500);
    expect((await db.select({ d: notes.deletedAt }).from(notes).where(eq(notes.id, n.id)))[0]!.d).toBeNull();
    const { rows } = await db.$client.query("select 1 from folders where id = $1", [folder]);
    expect(rows).toHaveLength(1);
    expect(calls).toEqual([]);
  });
});

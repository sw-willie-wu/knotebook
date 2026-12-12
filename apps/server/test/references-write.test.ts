import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { normalizeLinkUrl } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteReferenceEvents, noteReferences, notes, spaceItems } from "../src/db/schema.js";
import type { GroupTestHook } from "../src/groups/test-hook.js";
import { TxAbort } from "../src/http/tx-abort.js";
import { findOrCreateSpaceLinkInTx } from "../src/space-items/tx/links.js";
import { addReferencesInTx } from "../src/references/tx/write.js";
import { addLinkReference, addReferences, removeReference, type ReferenceServiceDeps } from "../src/references/service.js";
import type { ReferenceActor } from "../src/references/tx/write.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { seedGroup, seedNote, seedShare, seedUser, waitForBlockedOrSettled, waitForLockWaiters } from "./group-helpers.js";
import { freshDb } from "./helpers.js";

const webActor = (userId: string): ReferenceActor => ({ userId, tokenId: null, agentLabel: null, source: "web" });
const depsOf = (db: Db, groupTestHook?: GroupTestHook): ReferenceServiceDeps => ({ db, storageLockTimeoutMs: 5000, ...(groupTestHook ? { groupTestHook } : {}) });
const url = (raw: string): string => {
  const r = normalizeLinkUrl(raw);
  if (!r.ok) throw new Error(`bad test url ${raw}`);
  return r.url;
};

async function seedLink(db: Db, ownerId: string, u: string, title: string | null = null): Promise<string> {
  const [r] = await db.insert(spaceItems).values({ ownerId, kind: "link", url: u, title }).returning({ id: spaceItems.id });
  return r!.id;
}
async function seedFile(db: Db, space: { ownerId: string } | { groupId: string }): Promise<string> {
  const [r] = await db.insert(spaceItems).values({ ...space, kind: "file", fileName: "a.png", mime: "image/png", size: 10 }).returning({ id: spaceItems.id });
  return r!.id;
}
const refsOf = (db: Db, noteId: string) => db.select().from(noteReferences).where(eq(noteReferences.noteId, noteId));
const eventsOf = (db: Db, noteId: string) => db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, noteId));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe("reference writes", () => {
  it("adds same-space notes and library items, records one event each with the actor and source", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const file = await seedFile(db, { ownerId: alice.id });
    const link = await seedLink(db, alice.id, url("https://a.example/x"));
    const { tokenId } = await seedTokenForUser(db, alice.id);
    const actor: ReferenceActor = { userId: alice.id, tokenId, agentLabel: "helper", source: "mcp" };

    const r = await addReferences(depsOf(db), {
      noteId: host.id,
      actor,
      targets: [{ kind: "note", noteId: other.id }, { kind: "item", itemId: file }, { kind: "item", itemId: link }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.alreadyPresent).toEqual([]);
    expect(r.value.added).toHaveLength(3);

    const refs = await refsOf(db, host.id);
    expect(refs.map(x => x.addedBy)).toEqual([alice.id, alice.id, alice.id]);
    const events = await eventsOf(db, host.id);
    expect(events).toHaveLength(3);
    const byTarget = new Map(events.map(e => [e.targetId, e]));
    for (const [id, kind] of [[other.id, "note"], [file, "file"], [link, "link"]] as const) {
      const e = byTarget.get(id)!;
      expect(e).toMatchObject({ action: "add", source: "mcp", tokenId, agentLabel: "helper", userId: alice.id, targetKind: kind });
      expect(r.value.added.find(a => a.referenceId === e.referenceId)?.kind).toBe(kind);
    }
  });

  it("refuses other-space, unreadable, missing and self targets with the same 404", async () => {
    const { db } = await freshDb();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const host = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, host.id, bob.id, "editor");
    const unreadable = await seedNote(db, { ownerId: alice.id });
    const otherSpace = await seedNote(db, { ownerId: bob.id });
    const results = await Promise.all([
      { kind: "note" as const, noteId: unreadable.id },
      { kind: "note" as const, noteId: otherSpace.id },
      { kind: "note" as const, noteId: randomUUID() },
      { kind: "note" as const, noteId: host.id },
    ].map(t => addReferences(depsOf(db), { noteId: host.id, actor: webActor(bob.id), targets: [t] })));
    expect(results[0]).toEqual({ ok: false, status: 404, code: "not_found", message: "No note with that id." });
    expect(new Set(results.map(r => JSON.stringify(r))).size).toBe(1);
    expect(await refsOf(db, host.id)).toEqual([]);
  });

  it("a share editor who isn't a library member can add notes and links but not library items", async () => {
    const { db } = await freshDb();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const host = await seedNote(db, { ownerId: alice.id });
    const readable = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, host.id, bob.id, "editor");
    await seedShare(db, readable.id, bob.id, "viewer");
    const file = await seedFile(db, { ownerId: alice.id });

    expect((await addReferences(depsOf(db), { noteId: host.id, actor: webActor(bob.id), targets: [{ kind: "note", noteId: readable.id }] })).ok).toBe(true);
    expect((await addLinkReference(depsOf(db), { noteId: host.id, url: url("https://b.example/"), title: null, actor: webActor(bob.id) })).ok).toBe(true);
    expect(await addReferences(depsOf(db), { noteId: host.id, actor: webActor(bob.id), targets: [{ kind: "item", itemId: file }] }))
      .toEqual({ ok: false, status: 404, code: "not_found", message: "No item with that id." });
  });

  it("a viewer gets 403 and a user without access gets 404", async () => {
    const { db } = await freshDb();
    const [alice, bob, carol] = await Promise.all([seedUser(db), seedUser(db), seedUser(db)]);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, host.id, bob.id, "viewer");
    const targets = [{ kind: "note" as const, noteId: other.id }];
    expect(await addReferences(depsOf(db), { noteId: host.id, actor: webActor(bob.id), targets })).toMatchObject({ ok: false, status: 403, code: "forbidden" });
    expect(await addReferences(depsOf(db), { noteId: host.id, actor: webActor(carol.id), targets })).toMatchObject({ ok: false, status: 404, code: "not_found" });
  });

  it("already referenced targets are skipped without an event", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const targets = [{ kind: "note" as const, noteId: other.id }];
    const first = await addReferences(depsOf(db), { noteId: host.id, actor: webActor(alice.id), targets });
    const second = await addReferences(depsOf(db), { noteId: host.id, actor: webActor(alice.id), targets });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.added).toEqual([]);
    expect(second.value.alreadyPresent).toEqual([{ referenceId: first.value.added[0]!.referenceId, target: targets[0], kind: "note" }]);
    expect(await eventsOf(db, host.id)).toHaveLength(1);
    expect(await refsOf(db, host.id)).toHaveLength(1);
  });

  it("duplicate targets in one batch, differing only in id case, add one reference and one event", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const r = await addReferences(depsOf(db), {
      noteId: host.id,
      actor: webActor(alice.id),
      targets: [{ kind: "note", noteId: other.id }, { kind: "note", noteId: other.id.toUpperCase() }],
    });
    expect(r.ok && r.value.added.length).toBe(1);
    expect(await refsOf(db, host.id)).toHaveLength(1);
    expect(await eventsOf(db, host.id)).toHaveLength(1);
  });

  it("200th reference succeeds, 201st is 409 reference_limit_reached and nothing is written", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    await pool.query(
      `with ins as (insert into space_items (owner_id, kind, url) select $1::uuid, 'link', 'https://filler.example/' || g from generate_series(1, 199) g returning id)
       insert into note_references (note_id, target_item_id) select $2::uuid, id from ins`,
      [alice.id, host.id],
    );
    const n200 = await seedNote(db, { ownerId: alice.id });
    const n201 = await seedNote(db, { ownerId: alice.id });
    const n202 = await seedNote(db, { ownerId: alice.id });

    expect((await addReferences(depsOf(db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: n200.id }] })).ok).toBe(true);
    expect(await refsOf(db, host.id)).toHaveLength(200);
    const eventsBefore = (await eventsOf(db, host.id)).length;

    const over = { ok: false, status: 409, code: "reference_limit_reached", message: "This note already has 200 references. Remove one before adding another." };
    expect(await addReferences(depsOf(db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: n201.id }] })).toEqual(over);
    expect(await addLinkReference(depsOf(db), { noteId: host.id, url: url("https://new.example/"), title: null, actor: webActor(alice.id) })).toEqual(over);
    expect(await refsOf(db, host.id)).toHaveLength(200);
    expect(await eventsOf(db, host.id)).toHaveLength(eventsBefore);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.url, "https://new.example/"))).toEqual([]);

    // A batch that would cross the limit writes none of its members.
    await removeReference(depsOf(db), { noteId: host.id, referenceId: (await refsOf(db, host.id))[0]!.id, actor: webActor(alice.id) });
    const batch = await addReferences(depsOf(db), {
      noteId: host.id,
      actor: webActor(alice.id),
      targets: [{ kind: "note", noteId: n201.id }, { kind: "note", noteId: n202.id }],
    });
    expect(batch).toEqual(over);
    expect(await refsOf(db, host.id)).toHaveLength(199);
  });

  it("link reuse: same normalized URL reuses the item and keeps its title; reuse passes even at 10,000 links", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const first = await seedNote(db, { ownerId: alice.id });
    const second = await seedNote(db, { ownerId: alice.id });
    await pool.query(
      `insert into space_items (owner_id, kind, url) select $1::uuid, 'link', 'https://filler.example/' || g from generate_series(1, 9999) g`,
      [alice.id],
    );

    const a = await addLinkReference(depsOf(db), { noteId: first.id, url: url("HTTPS://A.example:443"), title: "First", actor: webActor(alice.id) });
    expect(a).toMatchObject({ ok: true, value: { created: true, alreadyReferenced: false } });
    const [{ n }] = (await pool.query<{ n: number }>(`select count(*)::int as n from space_items where owner_id = $1 and kind = 'link'`, [alice.id])).rows as [{ n: number }];
    expect(n).toBe(10_000);

    const b = await addLinkReference(depsOf(db), { noteId: second.id, url: url("https://a.example/"), title: "Second", actor: webActor(alice.id) });
    expect(b).toMatchObject({ ok: true, value: { created: false, alreadyReferenced: false } });
    if (!a.ok || !b.ok) return;
    expect(b.value.itemId).toBe(a.value.itemId);
    const [item] = await db.select().from(spaceItems).where(eq(spaceItems.id, a.value.itemId));
    expect(item!.title).toBe("First");

    expect(await addLinkReference(depsOf(db), { noteId: second.id, url: url("https://z.example/"), title: null, actor: webActor(alice.id) }))
      .toEqual({ ok: false, status: 409, code: "link_limit_reached", message: "This space already has 10,000 links. Remove one before adding another." });
    expect(await refsOf(db, second.id)).toHaveLength(1);
  });

  it("findOrCreateSpaceLinkInTx reuses an existing link at the limit and refuses a new one", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const existing = await seedLink(db, alice.id, url("https://keep.example/"), "Kept");
    await pool.query(
      `insert into space_items (owner_id, kind, url) select $1::uuid, 'link', 'https://filler.example/' || g from generate_series(1, 9999) g`,
      [alice.id],
    );
    const space = { kind: "user" as const, id: alice.id };
    const reused = await db.transaction(tx => findOrCreateSpaceLinkInTx(tx, { space, url: url("https://keep.example/"), title: "Other", createdBy: alice.id }));
    expect(reused).toEqual({ itemId: existing, created: false });
    const refused = await db.transaction(tx => findOrCreateSpaceLinkInTx(tx, { space, url: url("https://fresh.example/"), title: null, createdBy: alice.id })).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(TxAbort);
    expect(refused).toMatchObject({ status: 409, errCode: "link_limit_reached" });
  });

  it("adding a link the note already references is idempotent: no reference row, no event", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const input = { noteId: host.id, url: url("https://a.example/p"), title: null, actor: webActor(alice.id) };
    const a = await addLinkReference(depsOf(db), input);
    const b = await addLinkReference(depsOf(db), input);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.value).toEqual({ itemId: a.value.itemId, referenceId: a.value.referenceId, created: false, alreadyReferenced: true });
    expect(await refsOf(db, host.id)).toHaveLength(1);
    expect(await eventsOf(db, host.id)).toHaveLength(1);
    expect((await eventsOf(db, host.id))[0]).toMatchObject({ action: "add_link", targetKind: "link", targetId: a.value.itemId, referenceId: a.value.referenceId });
  });

  it("two concurrent adds of the same URL end with one item", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const first = await seedNote(db, { ownerId: alice.id });
    const second = await seedNote(db, { ownerId: alice.id });
    const entered = deferred();
    const release = deferred();
    const hook: GroupTestHook = async (point, ctx) => {
      if (point !== "storage-space-locked" || ctx.noteId !== first.id) return;
      entered.resolve();
      await release.promise;
    };
    const u = url("https://race.example/");
    const pFirst = addLinkReference(depsOf(db, hook), { noteId: first.id, url: u, title: "One", actor: webActor(alice.id) });
    await entered.promise;
    const pSecond = addLinkReference(depsOf(db, hook), { noteId: second.id, url: u, title: "Two", actor: webActor(alice.id) });
    // The second request must be parked on the space lock the first one holds, otherwise the interleaving never happened.
    const state = await waitForBlockedOrSettled(pool, pSecond);
    release.resolve();
    expect(state).toBe("blocked");
    const [a, b] = await Promise.all([pFirst, pSecond]);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.value.created).toBe(true);
    expect(b.value.created).toBe(false);
    expect(b.value.itemId).toBe(a.value.itemId);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.url, u))).toHaveLength(1);
    expect(await refsOf(db, first.id)).toHaveLength(1);
    expect(await refsOf(db, second.id)).toHaveLength(1);
  });

  it("remove deletes only the reference row, records target kind and id, keeps the item", async () => {
    const { db } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const added = await addLinkReference(depsOf(db), { noteId: host.id, url: url("https://r.example/"), title: null, actor: webActor(alice.id) });
    if (!added.ok) throw new Error("setup");
    const { itemId, referenceId } = added.value;

    expect(await removeReference(depsOf(db), { noteId: host.id, referenceId: randomUUID(), actor: webActor(alice.id) }))
      .toEqual({ ok: false, status: 404, code: "not_found", message: "No reference with that id." });
    const stranger = await seedNote(db, { ownerId: alice.id });
    expect(await removeReference(depsOf(db), { noteId: stranger.id, referenceId, actor: webActor(alice.id) }))
      .toMatchObject({ ok: false, status: 404 });

    expect(await removeReference(depsOf(db), { noteId: host.id, referenceId, actor: { ...webActor(alice.id), source: "mcp" } })).toEqual({ ok: true, value: undefined });
    expect(await refsOf(db, host.id)).toEqual([]);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.id, itemId))).toHaveLength(1);
    const events = await eventsOf(db, host.id);
    const removal = events.find(e => e.action === "remove")!;
    expect(removal).toMatchObject({ targetKind: "link", targetId: itemId, referenceId: null, source: "mcp" });
  });

  it("keeps the newest 500 events per note and trims in the same transaction", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const bystander = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const seed = `insert into note_reference_events (note_id, user_id, action, source, target_kind, target_id, agent_label, created_at)
      select $1::uuid, $2::uuid, 'add', 'web', 'note', gen_random_uuid(), g::text, now() - (g || ' seconds')::interval from generate_series(1, 600) g`;
    await pool.query(seed, [host.id, alice.id]);
    await pool.query(seed, [bystander.id, alice.id]);

    const r = await addReferences(depsOf(db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: other.id }] });
    expect(r.ok).toBe(true);

    const kept = await eventsOf(db, host.id);
    expect(kept).toHaveLength(500);
    const labels = new Set(kept.map(e => e.agentLabel));
    expect(labels.has(null)).toBe(true);
    for (let g = 1; g <= 499; g++) expect(labels.has(String(g))).toBe(true);
    expect(labels.has("500")).toBe(false);
    expect(await eventsOf(db, bystander.id)).toHaveLength(600);
  });

  it("a writer that waited on the note lock gets a later event timestamp than the writer it waited for", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const xStarted = deferred();
    const yParked = deferred();
    const release = deferred();
    const hook: GroupTestHook = async (point, ctx) => {
      if (point !== "storage-space-locked" || ctx.noteId !== host.id) return;
      yParked.resolve();
      await release.promise;
    };
    // X's transaction starts first (older now()) but queues behind Y, which starts later and commits first.
    const x = db.transaction(async tx => {
      await tx.execute(sql`select 1`);
      xStarted.resolve();
      await yParked.promise;
      return addReferencesInTx(tx, { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: other.id }], lockTimeoutMs: 5000 });
    });
    await xStarted.promise;
    const y = addLinkReference(depsOf(db, hook), { noteId: host.id, url: url("https://order.example/"), title: null, actor: webActor(alice.id) });
    await yParked.promise;
    await waitForLockWaiters(pool, 1);
    release.resolve();
    await Promise.all([x, y]);
    const events = await eventsOf(db, host.id);
    const yEvent = events.find(e => e.action === "add_link")!;
    const xEvent = events.find(e => e.action === "add")!;
    expect(xEvent.createdAt.getTime()).toBeGreaterThan(yEvent.createdAt.getTime());
  });

  it("a group note path takes groups KEY SHARE before the note lock", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const group = await seedGroup(db, "g", [{ userId: alice.id, role: "admin" }]);
    const note = await seedNote(db, { groupId: group.id });
    const c1 = await pool.connect();
    const c3 = await pool.connect();
    try {
      await c1.query("begin");
      await c1.query("select id from groups where id = $1 for update", [group.id]);
      const parked = addLinkReference(depsOf(db), { noteId: note.id, url: url("https://g.example/"), title: null, actor: webActor(alice.id) });
      await waitForLockWaiters(pool, 1);

      // The parked writer must not hold the note yet: it is still waiting for the group row.
      await c3.query("begin");
      await c3.query("set local lock_timeout = '50ms'");
      const locked = await c3.query("select id from notes where id = $1 for update", [note.id]);
      expect(locked.rowCount).toBe(1);
      await c3.query("rollback");

      await c1.query("rollback");
      expect((await parked).ok).toBe(true);
    } finally {
      await c1.query("rollback").catch(() => undefined);
      await c3.query("rollback").catch(() => undefined);
      c1.release();
      c3.release();
    }
  });

  it("a note trashed while waiting turns into 404", async () => {
    const { db, pool } = await freshDb();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const c1 = await pool.connect();
    try {
      await c1.query("begin");
      await c1.query("select id from notes where id = $1 for update", [host.id]);
      const parked = addReferences(depsOf(db), { noteId: host.id, actor: webActor(alice.id), targets: [{ kind: "note", noteId: other.id }] });
      await waitForLockWaiters(pool, 1);
      await c1.query("update notes set deleted_at = now() where id = $1", [host.id]);
      await c1.query("commit");
      expect(await parked).toEqual({ ok: false, status: 404, code: "not_found", message: "No note with that id." });
    } finally {
      await c1.query("rollback").catch(() => undefined);
      c1.release();
    }
    expect(await refsOf(db, host.id)).toEqual([]);
    expect(await db.select({ id: notes.id }).from(notes).where(and(eq(notes.id, host.id)))).toHaveLength(1);
  });
});

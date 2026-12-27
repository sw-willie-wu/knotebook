/**
 * The account deletion (#73) against concurrent writers. One side is held at a test hook inside its transaction, or behind a lock the test takes; the other
 * is sent, and the test records whether it really waits on a lock (or finishes) before releasing, then asserts both answers and the rows.
 * Every wait is bounded and everything held is released in `finally`, so a race that reopens fails an assertion within seconds instead of hanging.
 */
import pino from "pino";
import { describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance, LightMyRequestResponse } from "fastify";
import type { Pool } from "pg";
import type { AccountDeletionBody, AccountDeletionPreviewDto } from "@knotebook/shared";
import type { AdminTestHook } from "../src/auth/admin-test-hook.js";
import type { Db } from "../src/db/index.js";
import { groupMembers, groupRoles, groups, noteReferences, noteTags, notes, spaceItems, tags, users, folders } from "../src/db/schema.js";
import type { GroupTestHook } from "../src/groups/test-hook.js";
import { addLibraryLinkInTx } from "../src/space-items/tx/library.js";
import { setNoteTagsByNamesInTx } from "../src/tags/tx/note-tags.js";
import { createTrashPurger } from "../src/trash/purge.js";
import { buildTestApp } from "./helpers.js";
import { cookieOf, seedGroup, seedNote, seedRedirect, sleep, spyCollabHooks, waitForBlockedOrSettled, waitForLockWaiters } from "./group-helpers.js";
import { inject, markTrashed } from "./trash-helpers.js";

type Res = LightMyRequestResponse;
interface Person { id: string; handle: string; email: string }

async function person(db: Db, handle: string, over: { isAdmin?: boolean; disabled?: boolean } = {}): Promise<Person> {
  const [u] = await db
    .insert(users)
    .values({ email: `${handle}@example.com`, handle, displayName: handle[0]!.toUpperCase() + handle.slice(1), isAdmin: over.isAdmin ?? false, ...(over.disabled ? { disabledAt: new Date() } : {}) })
    .returning();
  return { id: u!.id, handle: u!.handle, email: u!.email };
}

/** Everything the account owns, all kept unless listed in `drop`. */
async function bodyFor(db: Db, userId: string, drop: readonly string[] = []): Promise<AccountDeletionBody> {
  const split = (all: string[]) => ({ keep: all.filter(id => !drop.includes(id)), delete: all.filter(id => drop.includes(id)) });
  return {
    notes: split((await db.select({ id: notes.id }).from(notes).where(eq(notes.ownerId, userId))).map(r => r.id)),
    folders: split((await db.select({ id: folders.id }).from(folders).where(and(eq(folders.kind, "personal"), eq(folders.ownerId, userId)))).map(r => r.id)),
    library: split((await db.select({ id: spaceItems.id }).from(spaceItems).where(eq(spaceItems.ownerId, userId))).map(r => r.id)),
  };
}

const bodyOfPreview = (p: AccountDeletionPreviewDto): AccountDeletionBody => ({
  notes: { keep: p.notes.map(n => n.id), delete: [] },
  folders: { keep: p.folders.map(f => f.id), delete: [] },
  library: { keep: p.library.map(i => i.id), delete: [] },
});

const del = async (app: FastifyInstance, adminId: string, targetId: string, body: AccountDeletionBody): Promise<Res> =>
  app.inject({ method: "DELETE", url: `/api/admin/users/${targetId}`, cookies: await cookieOf(adminId), payload: body as unknown as Record<string, unknown> });

const SNAPSHOT_TABLES = [
  "users", "handles", "notes", "folders", "space_items", "uploads", "tags", "note_tags", "note_shares", "note_favorites", "note_redirects", "note_references",
  "note_comments", "note_ai_edits", "note_reference_events", "note_versions", "groups", "group_members", "notifications", "user_avatars", "api_tokens", "sessions",
  "note_placements", "group_roles", "ai_conversations",
] as const;

/** The requests themselves stamp `last_active_at`, so that column is left out. */
async function snapshot(db: Db, without: readonly string[] = []): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const t of SNAPSHOT_TABLES.filter(t => !without.includes(t))) {
    const r = await db.execute<{ rows: unknown }>(sql`select coalesce(jsonb_agg(to_jsonb(x) - 'last_active_at' order by (to_jsonb(x) - 'last_active_at')::text), '[]'::jsonb) as rows from ${sql.identifier(t)} x`);
    out[t] = r.rows[0]!.rows;
  }
  return out;
}

const codeOf = (r: Res): string | undefined => (r.statusCode >= 400 ? (r.json() as { error?: { code?: string } }).error?.code : undefined);
function refused(r: Res | undefined, status: number, code: string): void {
  expect(r?.statusCode, r?.body).toBe(status);
  expect(codeOf(r!)).toBe(code);
}

/** One-shot hooks: the point registered by `hold` stops the first request that reaches it; later ones pass. */
class Seams {
  private readonly handlers = new Map<string, () => Promise<void>>();
  on(point: string, fn: () => Promise<void>): void {
    this.handlers.set(point, fn);
  }
  hold(point: string): { entered: Promise<void>; open: () => void } {
    let open!: () => void;
    let enter!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    const entered = new Promise<void>(r => { enter = r; });
    this.on(point, async () => {
      enter();
      await gate;
    });
    return { entered, open };
  }
  async fire(point: string): Promise<void> {
    const fn = this.handlers.get(point);
    if (!fn) return;
    this.handlers.delete(point);
    await fn();
  }
  readonly group: GroupTestHook = point => this.fire(point);
  readonly admin: AdminTestHook = point => this.fire(point);
}

/** Fails at once if the request answers without reaching the hook. */
async function entered(seam: Promise<void>, req: Promise<unknown>): Promise<void> {
  await Promise.race([seam, req.then(r => { throw new Error(`finished before reaching the hook: ${JSON.stringify((r as Res | undefined)?.body ?? r)}`); })]);
}

const waitsOrSettles = (pool: Pool, other: Promise<unknown>): Promise<string> => waitForBlockedOrSettled(pool, other).catch(() => "timeout");

/** The type of a lock that another backend waits for and `holderPid` holds; "settled" if `other` finished first, "timeout" after 5 s. */
async function blockedBy(pool: Pool, holderPid: number, other: Promise<unknown>): Promise<string> {
  let settled = false;
  void other.then(() => { settled = true; }, () => { settled = true; });
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await sleep(20)) {
    if (settled) return "settled";
    const { rows } = await pool.query<{ locktype: string }>("select locktype from pg_locks where not granted and $1 = any(pg_blocking_pids(pid)) limit 1", [holderPid]);
    if (rows[0]) return rows[0].locktype;
  }
  return "timeout";
}

/** "blocked" once backend `pid` waits on any lock, "settled" if `other` finished first, "timeout" after 5 s. */
async function waiting(pool: Pool, pid: number, other: Promise<unknown>): Promise<string> {
  let settled = false;
  void other.then(() => { settled = true; }, () => { settled = true; });
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await sleep(20)) {
    if (settled) return "settled";
    const { rows } = await pool.query<{ n: number }>("select cardinality(pg_blocking_pids($1))::int as n", [pid]);
    if (rows[0]!.n > 0) return "blocked";
  }
  return "timeout";
}

const backendPid = async (db: Pick<Db, "execute">): Promise<number> => Number((await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]!.pid);

async function scene() {
  const seams = new Seams();
  const built = await buildTestApp({
    collabHooks: spyCollabHooks(),
    groupTestHook: seams.group,
    adminTestHook: seams.admin,
    noteCreateHooks: { beforeInsert: () => seams.fire("note-insert") },
    storageLockTimeoutMs: 20_000,
  });
  const { db } = built;
  return { ...built, pool: db.$client, seams, alice: await person(db, "alice", { isAdmin: true }), bob: await person(db, "bob", { disabled: true }), carol: await person(db, "carol") };
}

const userExists = async (db: Db, id: string): Promise<boolean> => (await db.select({ id: users.id }).from(users).where(eq(users.id, id))).length === 1;
const ownerOf = async (db: Db, noteId: string): Promise<string | null | undefined> => (await db.select({ o: notes.ownerId }).from(notes).where(eq(notes.id, noteId)))[0]?.o;
const membersOf = async (db: Db, groupId: string) =>
  db.select({ userId: groupMembers.userId, builtin: groupRoles.builtin }).from(groupMembers).innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId)).where(eq(groupMembers.groupId, groupId)).orderBy(asc(groupMembers.userId));

describe("#73 account deletion races: the admin's own library and tags", () => {
  it("a link with a kept link's URL saved to the admin's library meanwhile: the deletion waits for her library lock, then merges into the new link (never 23505 or 500)", async () => {
    const s = await scene();
    const url = "https://example.com/shared";
    const [bobLink] = await s.db.insert(spaceItems).values({ ownerId: s.bob.id, kind: "link", url }).returning({ id: spaceItems.id });
    const bobNote = await seedNote(s.db, { ownerId: s.bob.id });
    await s.db.insert(noteReferences).values({ noteId: bobNote.id, targetItemId: bobLink!.id });
    const body = await bodyFor(s.db, s.bob.id);

    // Her save stays uncommitted until released, so it holds her library lock with its new row not yet visible.
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let pid!: (n: number) => void;
    const held = new Promise<number>(r => { pid = r; });
    const saving = s.db.transaction(async tx => {
      const out = await addLibraryLinkInTx(tx, { space: { kind: "user", id: s.alice.id }, userId: s.alice.id, url, title: null, lockTimeoutMs: 20_000 });
      pid(await backendPid(tx));
      await gate;
      return out;
    });
    let deleting: Promise<Res> | undefined;
    let waitedOn = "not reached";
    try {
      const holder = await Promise.race([held, saving.then(() => { throw new Error("the save ended before it was held"); })]);
      deleting = del(s.app, s.alice.id, s.bob.id, body);
      waitedOn = await blockedBy(s.pool, holder, deleting);
    } finally {
      release();
    }
    const saved = await saving;
    const res = await deleting!;

    // An advisory lock: her library lock, taken before the deletion reads her links. Without it the deletion waits on her new row's unique-index entry instead and then fails with 23505.
    expect(waitedOn).toBe("advisory");
    expect(saved.created).toBe(true);
    expect(res.statusCode, res.body).toBe(204);
    const hers = await s.db.select({ id: spaceItems.id }).from(spaceItems).where(and(eq(spaceItems.ownerId, s.alice.id), eq(spaceItems.url, url)));
    expect(hers).toEqual([{ id: saved.itemId }]);
    expect(await s.db.select().from(spaceItems).where(eq(spaceItems.id, bobLink!.id))).toEqual([]);
    expect(await s.db.select({ t: noteReferences.targetItemId }).from(noteReferences).where(eq(noteReferences.noteId, bobNote.id))).toEqual([{ t: saved.itemId }]);
    expect(await ownerOf(s.db, bobNote.id)).toBe(s.alice.id);
  });

  it("the admin tagging her note with two names while kept notes carry the same tags over in the opposite order deadlocks; when the database cancels the deletion it answers 409 server_busy, nothing written, her tags saved", async () => {
    const s = await scene();
    await s.db.insert(tags).values([{ ownerId: s.alice.id, name: "Xray", color: "blue" }, { ownerId: s.alice.id, name: "Yak", color: "red" }]);
    const own = await seedNote(s.db, { ownerId: s.alice.id });
    const [first, second] = [(await seedNote(s.db, { ownerId: s.bob.id })).id, (await seedNote(s.db, { ownerId: s.bob.id })).id].sort();
    const [bobYak, bobXray] = await s.db.insert(tags).values([{ ownerId: s.bob.id, name: "Yak", color: "red" }, { ownerId: s.bob.id, name: "Xray", color: "blue" }]).returning({ id: tags.id });
    // Kept notes go in id order, so the deletion takes her "Yak" (first note) before her "Xray" (second); she takes them in name order.
    await s.db.insert(noteTags).values([{ noteId: first!, tagId: bobYak!.id }, { noteId: second!, tagId: bobXray!.id }]);
    const expired = "/n/someone/old-address";
    await seedRedirect(s.db, expired, own.id, { expired: true });
    const body = await bodyFor(s.db, s.bob.id);
    const before = await snapshot(s.db, ["note_tags"]);

    // Each kept note's redirect step first deletes the expired redirects: holding that row stops the deletion after the first note, with her "Yak" locked.
    const pause = await s.pool.connect();
    let deleting: Promise<Res> | undefined;
    let tagging: Promise<Awaited<ReturnType<typeof setNoteTagsByNamesInTx>>> | undefined;
    let deletionWaited = "not reached";
    let taggerWaited = "not reached";
    try {
      await pause.query("begin");
      await pause.query("select 1 from note_redirects where old_path = $1 for update", [expired]);
      const pausePid = (await pause.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      deleting = del(s.app, s.alice.id, s.bob.id, body);
      deletionWaited = await blockedBy(s.pool, pausePid, deleting);

      let pid!: (n: number) => void;
      const tagger = new Promise<number>(r => { pid = r; });
      tagging = s.db.transaction(async tx => {
        // Only the deletion then runs deadlock detection in time, so it is always the one aborted.
        await tx.execute(sql`set local deadlock_timeout = '30s'`);
        pid(await backendPid(tx));
        return setNoteTagsByNamesInTx(tx, { noteId: own.id, expected: { ownerId: s.alice.id, groupId: null }, names: ["Xray", "Yak"], createdBy: s.alice.id });
      });
      const taggerPid = await Promise.race([tagger, tagging.then(() => { throw new Error("tagging ended before it started waiting"); })]);
      taggerWaited = await waiting(s.pool, taggerPid, tagging);
    } finally {
      await pause.query("rollback");
      pause.release();
    }
    const res = await deleting!;
    const tagged = await tagging!;

    expect(deletionWaited).toMatch(/^(transactionid|tuple)$/);
    expect(taggerWaited).toBe("blocked");
    refused(res, 409, "server_busy");
    expect(tagged.kind).toBe("ok");
    expect(await snapshot(s.db, ["note_tags"])).toEqual(before);
    const tagNames = async (noteId: string) =>
      (await s.db.select({ name: tags.name, owner: tags.ownerId }).from(noteTags).innerJoin(tags, eq(tags.id, noteTags.tagId)).where(eq(noteTags.noteId, noteId)).orderBy(asc(tags.nameKey))).map(t => [t.name, t.owner]);
    expect(await tagNames(own.id)).toEqual([["Xray", s.alice.id], ["Yak", s.alice.id]]);
    expect(await tagNames(first!)).toEqual([["Yak", s.bob.id]]);
    expect(await tagNames(second!)).toEqual([["Xray", s.bob.id]]);
  });
});

describe("#73 account deletion races: the account row", () => {
  it("re-enabling during the deletion waits for it and then finds no account: 204 then 404 user_not_found", async () => {
    const s = await scene();
    const n = await seedNote(s.db, { ownerId: s.bob.id });
    const h = s.seams.hold("user-delete-locked");
    const deleting = del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    let enabling: Promise<Res> | undefined;
    let waited = "not reached";
    try {
      await entered(h.entered, deleting);
      enabling = inject(s.app, "POST", `/api/admin/users/${s.bob.id}/enable`, s.alice.id);
      waited = await waitsOrSettles(s.pool, enabling);
    } finally {
      h.open();
    }
    const [d, e] = [await deleting, await enabling!];
    expect(waited).toBe("blocked");
    expect(d.statusCode, d.body).toBe(204);
    refused(e, 404, "user_not_found");
    expect(await userExists(s.db, s.bob.id)).toBe(false);
    expect(await ownerOf(s.db, n.id)).toBe(s.alice.id);
  });

  it("re-enabling that gets the account row first wins: the deletion then sees an enabled account, 409 user_not_disabled, nothing written", async () => {
    const s = await scene();
    await seedNote(s.db, { ownerId: s.bob.id });
    const body = await bodyFor(s.db, s.bob.id);
    const before = await snapshot(s.db, ["users"]);
    // Both queue on the account row behind the test's lock, in the order sent.
    const row = await s.pool.connect();
    let enabling: Promise<Res> | undefined;
    let deleting: Promise<Res> | undefined;
    let queued = false;
    try {
      await row.query("begin");
      await row.query("select 1 from users where id = $1 for no key update", [s.bob.id]);
      enabling = inject(s.app, "POST", `/api/admin/users/${s.bob.id}/enable`, s.alice.id);
      await waitForLockWaiters(s.pool, 1);
      deleting = del(s.app, s.alice.id, s.bob.id, body);
      await waitForLockWaiters(s.pool, 2);
      queued = true;
    } finally {
      await row.query("rollback");
      row.release();
    }
    const [e, d] = [await enabling!, await deleting!];
    expect(queued).toBe(true);
    expect(e.statusCode, e.body).toBe(204);
    refused(d, 409, "user_not_disabled");
    expect(await snapshot(s.db, ["users"])).toEqual(before);
    expect((await s.db.select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, s.bob.id)))[0]!.disabledAt).toBeNull();
  });

  it("another admin demoting the deleting admin meanwhile waits for the deletion: both succeed in that order, no deadlock", async () => {
    const s = await scene();
    const dave = await person(s.db, "dave", { isAdmin: true });
    const n = await seedNote(s.db, { ownerId: s.bob.id });
    const h = s.seams.hold("user-delete-locked");
    const deleting = del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    let demoting: Promise<Res> | undefined;
    let waited = "not reached";
    try {
      await entered(h.entered, deleting);
      demoting = inject(s.app, "POST", `/api/admin/users/${s.alice.id}/demote`, dave.id);
      waited = await waitsOrSettles(s.pool, demoting);
    } finally {
      h.open();
    }
    const [d, m] = [await deleting, await demoting!];
    expect(waited).toBe("blocked");
    expect(d.statusCode, d.body).toBe(204);
    expect(m.statusCode, m.body).toBe(204);
    expect(await ownerOf(s.db, n.id)).toBe(s.alice.id);
    expect((await s.db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, s.alice.id)))[0]!.isAdmin).toBe(false);
  });

  it("a demotion of the deleting admin that locks first wins: the deletion waits, then answers 403 forbidden and writes nothing", async () => {
    const s = await scene();
    const dave = await person(s.db, "dave", { isAdmin: true });
    await seedNote(s.db, { ownerId: s.bob.id });
    const body = await bodyFor(s.db, s.bob.id);
    const before = await snapshot(s.db, ["users"]);
    const h = s.seams.hold("demote-locked");
    const demoting = inject(s.app, "POST", `/api/admin/users/${s.alice.id}/demote`, dave.id);
    let deleting: Promise<Res> | undefined;
    let waited = "not reached";
    try {
      await entered(h.entered, demoting);
      deleting = del(s.app, s.alice.id, s.bob.id, body);
      waited = await waitsOrSettles(s.pool, deleting);
    } finally {
      h.open();
    }
    const [m, d] = [await demoting, await deleting!];
    expect(waited).toBe("blocked");
    expect(m.statusCode, m.body).toBe(204);
    refused(d, 403, "forbidden");
    expect(await snapshot(s.db, ["users"])).toEqual(before);
    expect(await userExists(s.db, s.bob.id)).toBe(true);
  });

  for (const who of ["the same admin in a second tab", "another admin"] as const) {
    it(`${who} deleting the same account at the same time waits for the first deletion, then gets 404 user_not_found; the first one's result stands`, async () => {
      const s = await scene();
      const second = who === "another admin" ? (await person(s.db, "dave", { isAdmin: true })).id : s.alice.id;
      const n = await seedNote(s.db, { ownerId: s.bob.id });
      const body = await bodyFor(s.db, s.bob.id);
      const h = s.seams.hold("user-delete-locked");
      const first = del(s.app, s.alice.id, s.bob.id, body);
      let again: Promise<Res> | undefined;
      let waited = "not reached";
      try {
        await entered(h.entered, first);
        again = del(s.app, second, s.bob.id, body);
        waited = await waitsOrSettles(s.pool, again);
      } finally {
        h.open();
      }
      const [a, b] = [await first, await again!];
      expect(waited).toBe("blocked");
      expect(a.statusCode, a.body).toBe(204);
      refused(b, 404, "user_not_found");
      expect(await ownerOf(s.db, n.id)).toBe(s.alice.id);
      expect(await s.db.select({ owner: folders.ownerId }).from(folders)).toEqual([{ owner: s.alice.id }]);
    });
  }

  /** The account is enabled when its create request passes authentication, then held right before the insert while an admin disables it. */
  async function createStartedBeforeDisable(s: Awaited<ReturnType<typeof scene>>, title: string) {
    await s.db.update(users).set({ disabledAt: null }).where(eq(users.id, s.bob.id));
    const hold = s.seams.hold("note-insert");
    const creating = inject(s.app, "POST", "/api/notes", s.bob.id, { title });
    try {
      await entered(hold.entered, creating);
      expect((await inject(s.app, "POST", `/api/admin/users/${s.bob.id}/disable`, s.alice.id)).statusCode).toBe(204);
    } catch (err) {
      hold.open();
      await creating;
      throw err;
    }
    return { creating, open: hold.open };
  }

  it("a note the account creates during the deletion, from a request begun before it was disabled: the deletion is 409 deletion_preview_stale and keeps everything", async () => {
    const s = await scene();
    const kept = await seedNote(s.db, { ownerId: s.bob.id });
    const late = await createStartedBeforeDisable(s, "Late");
    const created: { res?: Res } = {};
    let d: Res | undefined;
    try {
      s.seams.on("user-delete-before-final", async () => {
        late.open();
        created.res = await Promise.race([late.creating, sleep(5_000).then(() => { throw new Error("the create did not finish while the deletion was held"); })]);
      });
      d = await del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    } finally {
      late.open();
    }
    expect(created.res?.statusCode, created.res?.body).toBe(201);
    refused(d, 409, "deletion_preview_stale");
    expect(await userExists(s.db, s.bob.id)).toBe(true);
    expect(await ownerOf(s.db, kept.id)).toBe(s.bob.id);
    expect(await ownerOf(s.db, (created.res!.json() as { id: string }).id)).toBe(s.bob.id);
  });

  it("the same create let through after the deletion committed fails with a 4xx and leaves no note without an owner", async () => {
    const s = await scene();
    const kept = await seedNote(s.db, { ownerId: s.bob.id });
    const late = await createStartedBeforeDisable(s, "Later");
    let d: Res | undefined;
    try {
      d = await del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    } finally {
      late.open();
    }
    const c = await late.creating;
    expect(d?.statusCode, d?.body).toBe(204);
    expect(c.statusCode, c.body).toBeGreaterThanOrEqual(400);
    expect(c.statusCode, c.body).toBeLessThan(500);
    expect(await ownerOf(s.db, kept.id)).toBe(s.alice.id);
    expect(await s.db.select({ id: notes.id }).from(notes).where(eq(notes.title, "Later"))).toEqual([]);
  });
});

describe("#73 account deletion races: the account's groups", () => {
  it("the other group admin demoting themselves meanwhile waits for the deletion and is then refused as the last admin; a write to a group note goes through while the deletion holds the group", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.bob.id, role: "admin" }, { userId: s.carol.id, role: "admin" }]);
    const gn = await seedNote(s.db, { groupId: g.id });
    const h = s.seams.hold("user-delete-locked");
    const deleting = del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    let tagging: Promise<Res> | undefined;
    let demoting: Promise<Res> | undefined;
    let tagWaited = "not reached";
    let demoteWaited = "not reached";
    try {
      await entered(h.entered, deleting);
      tagging = inject(s.app, "POST", `/api/notes/${gn.id}/tags`, s.carol.id, { name: "Plan" });
      tagWaited = await waitsOrSettles(s.pool, tagging);
      demoting = inject(s.app, "PATCH", `/api/groups/${g.id}/members/${s.carol.id}`, s.carol.id, { roleId: g.memberRoleId });
      demoteWaited = await waitsOrSettles(s.pool, demoting);
    } finally {
      h.open();
    }
    const [d, t, m] = [await deleting, await tagging!, await demoting!];
    expect(tagWaited).toBe("settled");
    expect(t.statusCode, t.body).toBe(200);
    expect(demoteWaited).toBe("blocked");
    expect(d.statusCode, d.body).toBe(204);
    refused(m, 409, "last_admin");
    expect(await membersOf(s.db, g.id)).toEqual([{ userId: s.carol.id, builtin: "admin" }]);
  });

  it("a demotion of the group's other admin that locks the group first: the deletion waits, then finds the account the only admin, 409 sole_group_admin, nothing written", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.bob.id, role: "admin" }, { userId: s.carol.id, role: "admin" }]);
    await seedNote(s.db, { ownerId: s.bob.id });
    const body = await bodyFor(s.db, s.bob.id);
    const h = s.seams.hold("group-members-checked");
    const demoting = inject(s.app, "PATCH", `/api/groups/${g.id}/members/${s.carol.id}`, s.carol.id, { roleId: g.memberRoleId });
    let deleting: Promise<Res> | undefined;
    let waited = "not reached";
    let before: Record<string, unknown> = {};
    try {
      await entered(h.entered, demoting);
      before = await snapshot(s.db, ["group_members"]);
      deleting = del(s.app, s.alice.id, s.bob.id, body);
      waited = await waitsOrSettles(s.pool, deleting);
    } finally {
      h.open();
    }
    const [m, d] = [await demoting, await deleting!];
    expect(waited).toBe("blocked");
    expect(m.statusCode, m.body).toBe(200);
    refused(d, 409, "sole_group_admin");
    expect(await snapshot(s.db, ["group_members"])).toEqual(before);
    expect(await membersOf(s.db, g.id)).toEqual([{ userId: s.bob.id, builtin: "admin" }, { userId: s.carol.id, builtin: "member" }].sort((x, y) => (x.userId < y.userId ? -1 : 1)));
  });

  it("a group handed over to the account meanwhile: the transfer waits for the deletion and is then refused (409 not_admin); the group and its notes are untouched", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Handover", [{ userId: s.carol.id, role: "admin" }, { userId: s.bob.id, role: "admin" }]);
    const gn = await seedNote(s.db, { groupId: g.id });
    const n = await seedNote(s.db, { ownerId: s.bob.id });
    const h = s.seams.hold("user-delete-locked");
    const deleting = del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    let transferring: Promise<Res> | undefined;
    let waited = "not reached";
    try {
      await entered(h.entered, deleting);
      transferring = inject(s.app, "DELETE", `/api/groups/${g.id}`, s.carol.id, { mode: "transfer", transferTo: s.bob.id });
      waited = await waitsOrSettles(s.pool, transferring);
    } finally {
      h.open();
    }
    const [d, t] = [await deleting, await transferring!];
    expect(waited).toBe("blocked");
    expect(d.statusCode, d.body).toBe(204);
    refused(t, 409, "not_admin");
    expect(await s.db.select({ id: groups.id }).from(groups).where(eq(groups.id, g.id))).toHaveLength(1);
    expect(await s.db.select({ groupId: notes.groupId, ownerId: notes.ownerId }).from(notes).where(eq(notes.id, gn.id))).toEqual([{ groupId: g.id, ownerId: null }]);
    expect(await ownerOf(s.db, n.id)).toBe(s.alice.id);
  });

  it("a group handed over to the account that locks the group first: the deletion waits, then sees notes the preview didn't list, 409 deletion_preview_stale; nothing is purged unseen", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Handover", [{ userId: s.carol.id, role: "admin" }, { userId: s.bob.id, role: "admin" }]);
    const gn = await seedNote(s.db, { groupId: g.id });
    const n = await seedNote(s.db, { ownerId: s.bob.id });
    const body = await bodyFor(s.db, s.bob.id);
    const h = s.seams.hold("group-delete-locked");
    const transferring = inject(s.app, "DELETE", `/api/groups/${g.id}`, s.carol.id, { mode: "transfer", transferTo: s.bob.id });
    let deleting: Promise<Res> | undefined;
    let waited = "not reached";
    try {
      await entered(h.entered, transferring);
      deleting = del(s.app, s.alice.id, s.bob.id, body);
      waited = await waitsOrSettles(s.pool, deleting);
    } finally {
      h.open();
    }
    const [t, d] = [await transferring, await deleting!];
    expect(waited).toBe("blocked");
    expect(t.statusCode, t.body).toBe(204);
    refused(d, 409, "deletion_preview_stale");
    expect(await userExists(s.db, s.bob.id)).toBe(true);
    expect(await ownerOf(s.db, gn.id)).toBe(s.bob.id);
    expect(await ownerOf(s.db, n.id)).toBe(s.bob.id);
  });

  it("a membership added after the deletion read the account's groups: the deletion answers 409 deletion_preview_stale and writes nothing; tried again, it goes through and the group keeps its admin", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Later", [{ userId: s.carol.id, role: "admin" }]);
    const n = await seedNote(s.db, { ownerId: s.bob.id });
    const body = await bodyFor(s.db, s.bob.id);
    const h = s.seams.hold("user-delete-locked");
    const deleting = del(s.app, s.alice.id, s.bob.id, body);
    let adding: Promise<Res> | undefined;
    let waited = "not reached";
    let before: Record<string, unknown> = {};
    try {
      await entered(h.entered, deleting);
      adding = inject(s.app, "PUT", `/api/groups/${g.id}/members`, s.carol.id, { email: s.bob.email });
      waited = await waitsOrSettles(s.pool, adding);
      before = await snapshot(s.db);
    } finally {
      h.open();
    }
    const [d, a] = [await deleting, await adding!];
    expect(waited).toBe("settled");
    expect(a.statusCode, a.body).toBe(200);
    refused(d, 409, "deletion_preview_stale");
    expect(await snapshot(s.db)).toEqual(before);
    const again = await del(s.app, s.alice.id, s.bob.id, body);
    expect(again.statusCode, again.body).toBe(204);
    expect(await membersOf(s.db, g.id)).toEqual([{ userId: s.carol.id, builtin: "admin" }]);
    expect(await ownerOf(s.db, n.id)).toBe(s.alice.id);
  });

  it("the account made admin of a group after the membership read while that group's only other admin leaves: the deletion answers 409 deletion_preview_stale and the group keeps the account as its admin", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Later", [{ userId: s.carol.id, role: "admin" }]);
    await seedNote(s.db, { ownerId: s.bob.id });
    const h = s.seams.hold("user-delete-locked");
    const deleting = del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    let adding: Promise<Res> | undefined;
    let leaving: Promise<Res> | undefined;
    let addWaited = "not reached";
    let leaveWaited = "not reached";
    try {
      await entered(h.entered, deleting);
      adding = inject(s.app, "PUT", `/api/groups/${g.id}/members`, s.carol.id, { email: s.bob.email, roleId: g.adminRoleId });
      addWaited = await waitsOrSettles(s.pool, adding);
      leaving = inject(s.app, "DELETE", `/api/groups/${g.id}/members/${s.carol.id}`, s.carol.id);
      leaveWaited = await waitsOrSettles(s.pool, leaving);
    } finally {
      h.open();
    }
    const [d, a, l] = [await deleting, await adding!, await leaving!];
    expect([addWaited, leaveWaited]).toEqual(["settled", "settled"]);
    expect(a.statusCode, a.body).toBe(200);
    expect(l.statusCode, l.body).toBe(204);
    refused(d, 409, "deletion_preview_stale");
    expect(await userExists(s.db, s.bob.id)).toBe(true);
    expect(await membersOf(s.db, g.id)).toEqual([{ userId: s.bob.id, builtin: "admin" }]);
  });

  it("a membership still uncommitted when the deletion re-reads the account's groups: the deletion waits for it, then answers 409 deletion_preview_stale", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Later", [{ userId: s.carol.id, role: "admin" }]);
    await seedNote(s.db, { ownerId: s.bob.id });
    const h = s.seams.hold("user-delete-before-final");
    const deleting = del(s.app, s.alice.id, s.bob.id, await bodyFor(s.db, s.bob.id));
    const insert = await s.pool.connect();
    let waitedOn = "not reached";
    try {
      await entered(h.entered, deleting);
      await insert.query("begin");
      await insert.query("insert into group_members (group_id, user_id, role_id) values ($1, $2, $3)", [g.id, s.bob.id, g.adminRoleId]);
      const insertPid = (await insert.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      h.open();
      waitedOn = await blockedBy(s.pool, insertPid, deleting);
      await insert.query("commit");
    } finally {
      h.open();
      // A no-op after the commit; after a failure it lets the deletion go on.
      await insert.query("rollback");
      insert.release();
    }
    const d = await deleting;
    // A row lock on the account's row, taken before the re-read. Without it the re-read misses the insert, the DELETE waits on it instead and its cascade removes it: 204.
    expect(waitedOn).toMatch(/^(transactionid|tuple)$/);
    refused(d, 409, "deletion_preview_stale");
    expect(await membersOf(s.db, g.id)).toEqual([{ userId: s.bob.id, builtin: "admin" }, { userId: s.carol.id, builtin: "admin" }].sort((x, y) => (x.userId < y.userId ? -1 : 1)));
  });
});

describe("#73 account deletion races: the trash's automatic emptying", () => {
  const silent = pino({ level: "silent" }) as unknown as FastifyBaseLogger;

  it("an expired trashed note purged between the preview and the deletion: 409 deletion_preview_stale and nothing written; a fresh preview then goes through", async () => {
    const s = await scene();
    const live = await seedNote(s.db, { ownerId: s.bob.id });
    const old = await seedNote(s.db, { ownerId: s.bob.id });
    await markTrashed(s.pool, old.id, s.bob.id, "8 days");
    const preview = await inject(s.app, "GET", `/api/admin/users/${s.bob.id}/deletion`, s.alice.id);
    expect(preview.statusCode, preview.body).toBe(200);
    expect((preview.json() as AccountDeletionPreviewDto).notes.map(x => x.id).sort()).toEqual([live.id, old.id].sort());

    expect(await createTrashPurger({ db: s.db, log: silent, uploadsDir: s.uploadsDir }).runOnce()).toBe(1);
    const before = await snapshot(s.db);
    refused(await del(s.app, s.alice.id, s.bob.id, bodyOfPreview(preview.json() as AccountDeletionPreviewDto)), 409, "deletion_preview_stale");
    expect(await snapshot(s.db)).toEqual(before);

    const again = await inject(s.app, "GET", `/api/admin/users/${s.bob.id}/deletion`, s.alice.id);
    const res = await del(s.app, s.alice.id, s.bob.id, bodyOfPreview(again.json() as AccountDeletionPreviewDto));
    expect(res.statusCode, res.body).toBe(204);
    expect(await ownerOf(s.db, live.id)).toBe(s.alice.id);
  });

  it("the purge holding an expired note while the deletion locks the account's notes: the deletion waits, then misses that note, 409 deletion_preview_stale, nothing written", async () => {
    const s = await scene();
    const live = await seedNote(s.db, { ownerId: s.bob.id });
    const old = await seedNote(s.db, { ownerId: s.bob.id });
    await markTrashed(s.pool, old.id, s.bob.id, "8 days");
    const body = await bodyFor(s.db, s.bob.id);
    const purger = createTrashPurger({ db: s.db, log: silent, uploadsDir: s.uploadsDir, groupTestHook: s.seams.group });
    const h = s.seams.hold("trash-purge-locked");
    const purging = purger.runOnce();
    let deleting: Promise<Res> | undefined;
    let waited = "not reached";
    try {
      await entered(h.entered, purging);
      deleting = del(s.app, s.alice.id, s.bob.id, body);
      waited = await waitsOrSettles(s.pool, deleting);
    } finally {
      h.open();
    }
    const [purged, d] = [await purging, await deleting!];
    expect(waited).toBe("blocked");
    expect(purged).toBe(1);
    refused(d, 409, "deletion_preview_stale");
    expect(await userExists(s.db, s.bob.id)).toBe(true);
    expect(await ownerOf(s.db, live.id)).toBe(s.bob.id);
    expect(await ownerOf(s.db, old.id)).toBeUndefined();
    expect(await s.db.select({ id: folders.id }).from(folders)).toEqual([]);
  });
});
